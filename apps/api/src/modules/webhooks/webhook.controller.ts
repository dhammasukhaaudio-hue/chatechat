import crypto from 'crypto';
import { Request, Response, Router } from 'express';
import { WebhookService } from './webhook.service';
import { prisma } from '@chatechat/database';
import { telegramPollingService } from './telegram-polling.service';
import { AuthTokenPayload, isSystemAdmin, requireAuth, resolveAuthorizedOrgId } from '../auth/jwt.service';
import { chatRepository, extractTelegramChatId } from '../chat/chat-repository.service';
import { inferMessageTypeFromMime, MediaService } from '../media/media.service';
import { encryptSecret } from '../common/crypto.service';

export const webhookRouter = Router();

/**
 * 1. FACEBOOK MESSENGER WEBHOOK (Public platform endpoint with HMAC signature check)
 */
webhookRouter.get('/messenger', async (req: Request, res: Response) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe') {
    const channel = await prisma.channelConnection
      .findFirst({
        where: {
          channelType: 'MESSENGER',
          isActive: true,
        },
      })
      .catch(() => null);

    const expectedToken =
      (channel?.credentials as any)?.verifyToken ||
      process.env.FB_VERIFY_TOKEN ||
      'chatechat_verify_token';

    if (token === expectedToken) {
      console.log('✅ Facebook Webhook Verified Successfully');
      return res.status(200).send(challenge);
    }
  }

  return res.status(403).send('Verification failed');
});

webhookRouter.post('/messenger', async (req: Request, res: Response) => {
  res.status(200).send('EVENT_RECEIVED');

  try {
    const rawBody = (req as any).rawBody || JSON.stringify(req.body);
    const recipientId = req.body?.entry?.[0]?.messaging?.[0]?.recipient?.id;
    if (!recipientId) return;

    await WebhookService.processInboundWebhook(
      'MESSENGER',
      recipientId,
      req.headers,
      rawBody,
      req.body,
      (req as any).socketEmitter
    );
  } catch (error: any) {
    console.error('❌ Error processing Messenger webhook:', error.message);
  }
});

/**
 * 2. DIRECT TELEGRAM BOT CONNECTION & AGENT MANAGEMENT ROUTES (JWT PROTECTED)
 * Placed BEFORE dynamic POST /telegram/:channelId webhook route!
 */
webhookRouter.post('/connect/telegram', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const {
    organizationId: reqOrg,
    assignAllAgents,
    forwardWebhookUrl,
    disableAutoReply,
    mode,
  } = req.body || {};
  const organizationId = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!organizationId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  await telegramPollingService.waitUntilReady();
  const providedToken = typeof req.body?.botToken === 'string'
    ? req.body.botToken
    : typeof req.body?.token === 'string'
    ? req.body.token
    : '';
  const botToken = providedToken.trim() || telegramPollingService.getSavedToken(organizationId) || '';
  if (!botToken) {
    return res.status(400).json({ success: false, error: 'Telegram Bot Token ထည့်သွင်းရန် လိုအပ်ပါသည်' });
  }

  const cleanToken = botToken.trim().replace(/^["']|["']$/g, '').trim();
  const rawMode = String(mode || '').toUpperCase().trim();
  const normalizedMode: 'POLLING' | 'WEBHOOK_RELAY' | undefined =
    rawMode === 'WEBHOOK_RELAY'
      ? 'WEBHOOK_RELAY'
      : rawMode === 'POLLING' || rawMode === 'STANDALONE'
      ? 'POLLING'
      : undefined;

  try {
    const pollResult = await telegramPollingService.start(
      cleanToken,
      organizationId,
      (req as any).io || req.app.get('io'),
      {
        forwardWebhookUrl,
        disableAutoReply,
        mode: normalizedMode,
      }
    );

    if (!pollResult.success) {
      return res.status(400).json({
        success: false,
        error: pollResult.error || 'Telegram Bot Token မှားယွင်းနေပါသည်။ Token မှန်ကန်ကြောင်း ပြန်စစ်ပါ',
      });
    }

    const status = telegramPollingService.getStatus(organizationId);
    const botDisplayUsername = status.botUsername || `@${cleanToken.split(':')[0]}`;

    console.log(`🎉 [TELEGRAM LIVE] Successfully activated ${status.mode} for ${botDisplayUsername}`);

    return res.json({
      success: true,
      botUsername: botDisplayUsername.replace('@', ''),
      botName: status.botName || 'Telegram Bot',
      botId: status.botId,
      isPolling: status.isRunning,
      mode: status.mode,
      webhookUrl: status.webhookUrl,
      forwardWebhookUrl: status.forwardWebhookUrl,
      disableAutoReply: status.disableAutoReply,
      assignAllAgents: !!assignAllAgents,
      message:
        status.mode === 'WEBHOOK_RELAY'
          ? `Telegram Bot (${botDisplayUsername}) အား Webhook Relay စနစ်ဖြင့် အောင်မြင်စွာ ချိတ်ဆက်ပြီးပါပြီ! (Forwarding: ${status.forwardWebhookUrl || 'ChateChat Gateway'})`
          : `Telegram Bot (${botDisplayUsername}) အား ChateChat နှင့် ၂၄ နာရီ တိုက်ရိုက် စာပို့လက်ခံနိုင်ရန် အောင်မြင်စွာ ချိတ်ဆက်ပြီးပါပြီခင်ဗျာ!`,
    });
  } catch (err: any) {
    console.error('❌ Telegram connection error:', err);
    return res.status(500).json({
      success: false,
      error: err.message || 'Failed to connect Telegram Bot',
    });
  }
});

webhookRouter.get('/telegram/status', requireAuth, (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const organizationId = resolveAuthorizedOrgId(authUser, req.query.organizationId as string | undefined);
  if (!organizationId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }
  return res.json({ success: true, ...telegramPollingService.getStatus(organizationId) });
});

webhookRouter.get('/telegram/chats', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const organizationId = resolveAuthorizedOrgId(authUser, req.query.organizationId as string | undefined);
  if (!organizationId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    const dbChats = await chatRepository.getLegacyChatsMap(organizationId, 50, 30);
    return res.json({ success: true, chats: dbChats });
  } catch {
    return res.json({ success: true, chats: telegramPollingService.getSavedChats(organizationId) });
  }
});

webhookRouter.post(['/telegram/disconnect', '/telegram/pause', '/telegram/stop'], requireAuth, (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const reqOrg = (req.body?.organizationId || req.query.organizationId as string) || undefined;
  const organizationId = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!organizationId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }
  telegramPollingService.stop(organizationId);
  return res.json({ success: true, message: 'Telegram Bot polling disconnected and paused' });
});

webhookRouter.post('/telegram/send-message', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { chatId, convId, text, agentName, clientMessageId, organizationId: reqOrg } = req.body || {};
  const authorizedOrg = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!authorizedOrg) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }
  const target = convId || chatId;
  if (!target || !text) {
    return res.status(400).json({ success: false, error: 'chatId and text are required' });
  }

  const result = await telegramPollingService.sendMessage(
    target.toString(),
    text,
    agentName || authUser.name,
    undefined,
    clientMessageId,
    authorizedOrg
  );
  return res.json(result);
});

webhookRouter.post('/telegram/send-media', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { chatId, convId, mediaId, caption, agentName, clientMessageId, organizationId: reqOrg } = req.body || {};
  const authorizedOrg = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!authorizedOrg) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }
  const target = convId || chatId;
  if (!target || !mediaId) {
    return res.status(400).json({ success: false, error: 'chatId and mediaId are required' });
  }

  try {
    const asset = await MediaService.getById(String(mediaId));
    if (!asset) {
      return res.status(404).json({ success: false, error: 'Media asset not found' });
    }
    if (!isSystemAdmin(authUser) && asset.organizationId !== authorizedOrg) {
      return res.status(403).json({ success: false, error: 'Forbidden media access' });
    }
    const buffer = await MediaService.downloadAssetBytes(asset);
    if (!buffer) {
      return res.status(404).json({ success: false, error: 'Media content unavailable' });
    }

    const result = await telegramPollingService.sendMediaMessage(
      target.toString(),
      {
        mediaId: asset.id,
        messageType: inferMessageTypeFromMime(asset.mimeType),
        filename: asset.filename,
        mimeType: asset.mimeType,
        buffer,
        caption,
      },
      agentName || authUser.name,
      clientMessageId,
      authorizedOrg
    );
    return res.status(result.success ? 200 : 500).json(result);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to dispatch media' });
  }
});

webhookRouter.post('/telegram/takeover', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  try {
    const { chatId, convId, agentName, organizationId: reqOrg } = req.body || {};
    const authorizedOrg = resolveAuthorizedOrgId(authUser, reqOrg);
    if (!authorizedOrg) return res.status(403).json({ success: false, error: 'Forbidden organization access' });
    const target = convId || chatId;
    if (!target) return res.status(400).json({ error: 'chatId is required' });
    await telegramPollingService.setHandoverStatus(
      target.toString(),
      'TRANSFERRED_TO_AGENT',
      agentName || authUser.name,
      false,
      authorizedOrg
    );
    return res.status(200).json({ success: true, handoverStatus: 'TRANSFERRED_TO_AGENT' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

webhookRouter.post('/telegram/resolve', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  try {
    const { chatId, convId, markResolved, isAutoHandback, organizationId: reqOrg } = req.body || {};
    const authorizedOrg = resolveAuthorizedOrgId(authUser, reqOrg);
    if (!authorizedOrg) return res.status(403).json({ success: false, error: 'Forbidden organization access' });

    const target = convId || chatId;
    if (!target) return res.status(400).json({ error: 'chatId or convId is required' });

    if (isAutoHandback === true || markResolved === false) {
      const cleanChatId = extractTelegramChatId((chatId || convId).toString());
      await telegramPollingService.setHandoverStatus(cleanChatId, 'BOT_HANDLING', undefined, true, authorizedOrg);
      return res.status(200).json({ success: true, handoverStatus: 'BOT_HANDLING' });
    }

    const result = await telegramPollingService.resolveConversation(target.toString(), authorizedOrg);
    return res.status(200).json({ handoverStatus: 'BOT_HANDLING', ...result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

webhookRouter.post('/telegram/reopen', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  try {
    const { chatId, convId, organizationId: reqOrg } = req.body || {};
    const authorizedOrg = resolveAuthorizedOrgId(authUser, reqOrg);
    if (!authorizedOrg) return res.status(403).json({ success: false, error: 'Forbidden organization access' });
    const target = convId || chatId;
    if (!target) return res.status(400).json({ error: 'chatId or convId is required' });
    const result = await telegramPollingService.reopenConversation(target.toString(), authorizedOrg);
    return res.status(200).json(result);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

webhookRouter.post('/telegram/delete-chat', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  try {
    const { chatId, convId, organizationId: reqOrg } = req.body || {};
    const authorizedOrg = resolveAuthorizedOrgId(authUser, reqOrg);
    if (!authorizedOrg) return res.status(403).json({ success: false, error: 'Forbidden organization access' });
    const target = convId || chatId;
    if (!target) return res.status(400).json({ error: 'chatId or convId is required' });
    const result = await telegramPollingService.deleteConversation(target.toString(), authorizedOrg);
    return res.status(200).json(result);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

webhookRouter.post('/telegram/update-customer', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  try {
    const { chatId, convId, customer, organizationId: reqOrg } = req.body || {};
    const authorizedOrg = resolveAuthorizedOrgId(authUser, reqOrg);
    if (!authorizedOrg) return res.status(403).json({ success: false, error: 'Forbidden organization access' });
    const target = convId || chatId;
    if (!target) return res.status(400).json({ error: 'convId or chatId is required' });
    const result = await telegramPollingService.updateCustomerInfo(target.toString(), customer || {}, authorizedOrg);
    return res.status(200).json(result);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

webhookRouter.post('/telegram/clear-chats', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  try {
    const { organizationId: reqOrg } = req.body || {};
    const authorizedOrg = resolveAuthorizedOrgId(authUser, reqOrg);
    if (!authorizedOrg) return res.status(403).json({ success: false, error: 'Forbidden organization access' });
    await telegramPollingService.clearChats(authorizedOrg);
    return res.status(200).json({ success: true, message: 'All chat history cleared successfully' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

webhookRouter.post('/telegram/mark-read', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  try {
    const { convId, chatId, organizationId: reqOrg } = req.body || {};
    const authorizedOrg = resolveAuthorizedOrgId(authUser, reqOrg);
    if (!authorizedOrg) return res.status(403).json({ success: false, error: 'Forbidden organization access' });
    const target = convId || chatId;
    if (!target) return res.status(400).json({ error: 'convId or chatId is required' });
    await telegramPollingService.markAsRead(target.toString(), authorizedOrg);
    return res.status(200).json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

webhookRouter.post('/simulate-inbound', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const {
    channelType = 'TELEGRAM',
    customerName = 'ကိုကျော်စွာ (Telegram Customer)',
    text = 'မင်္ဂလာပါ Telegram မှ စာတိုစမ်းသပ်ချက် ပို့လိုက်ပါသည်',
    organizationId: reqOrg,
  } = req.body || {};
  const organizationId = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!organizationId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  const convId = `conv_inbound_${Date.now()}`;
  const custId = `cust_inbound_${Date.now()}`;
  const nowIso = new Date().toISOString();

  if ((req as any).socketEmitter) {
    (req as any).socketEmitter('chat:incoming_message', `org:${organizationId.toLowerCase()}`, {
      conversation: {
        id: convId,
        organizationId,
        customerId: custId,
        channelConnectionId: `chan_${channelType.toLowerCase()}_active`,
        status: 'ACTIVE',
        handoverStatus: 'HUMAN_REQUESTED',
        channelType,
        externalThreadId: `chat_${Date.now().toString().slice(-6)}`,
        unreadCount: 1,
        lastMessageSnippet: text,
        lastMessageAt: nowIso,
        customer: {
          id: custId,
          name: customerName,
          phone: '09791234567',
          tags: ['Simulated Inbound', `${channelType} Lead`],
          totalOrders: 1,
          totalSpentMmk: 25000,
        },
      },
      message: {
        id: `msg_${Date.now()}`,
        conversationId: convId,
        senderType: 'CUSTOMER',
        senderName: customerName,
        type: 'TEXT',
        content: text,
        isInternal: false,
        createdAt: nowIso,
      },
    });
  }

  return res.json({ success: true, message: 'Simulated inbound message dispatched via Socket.IO' });
});

/**
 * External bot ingestion endpoints (for bots running their own relay/gateway)
 */
webhookRouter.post('/telegram/bot-reply', async (req: Request, res: Response) => {
  const { chatId, text, botName = 'AI Bot', organizationId, botId, botToken } = req.body || {};
  if (!chatId || !text) {
    return res.status(400).json({ success: false, error: 'chatId and text are required' });
  }
  const result = await telegramPollingService.recordBotReply(chatId.toString(), text, botName, organizationId, {
    botId,
    botToken,
  });
  return res.json(result);
});

webhookRouter.post('/inbound/telegram', async (req: Request, res: Response) => {
  try {
    const { organizationId, update, botId, botToken } = req.body || {};
    const payload = update || req.body;
    const chatId =
      payload?.message?.chat?.id?.toString() ||
      payload?.edited_message?.chat?.id?.toString() ||
      payload?.callback_query?.message?.chat?.id?.toString() ||
      '';
    const resolved = await telegramPollingService.resolveOrgForExternalCallback(chatId, {
      organizationId,
      botId,
      botToken,
    });
    await telegramPollingService.processTelegramUpdate(payload, resolved.orgId, resolved.botCfg || undefined);
    return res.status(200).json({ success: true, organizationId: resolved.orgId, message: 'Telegram update ingested into ChateChat successfully' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

webhookRouter.post(['/telegram-proxy/bot:token/sendMessage', '/telegram/proxy/sendMessage'], async (req: Request, res: Response) => {
  try {
    const chat_id = req.body?.chat_id || req.body?.chatId;
    const text = req.body?.text;
    const reply_markup = req.body?.reply_markup;
    const botName = req.body?.bot_name || req.body?.botName || 'AI Bot';
    const token = (req.params?.token || req.body?.botToken || req.body?.token || '').toString().trim();

    if (!chat_id || !text) {
      return res.status(400).json({ ok: false, error: 'chat_id and text are required' });
    }

    await telegramPollingService.waitUntilReady();
    const matchedCfg = token ? telegramPollingService.getBotConfigByToken(token) : null;
    const resolvedOrg = req.body?.organizationId || matchedCfg?.organizationId;

    const result = await telegramPollingService.sendMessage(
      chat_id.toString(),
      text,
      botName,
      reply_markup,
      undefined,
      resolvedOrg
    );
    return res.status(result.success ? 200 : 500).json({ ok: result.success, result });
  } catch (err: any) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * 2b. MULTI-CHANNEL CONNECTION MANAGEMENT (MESSENGER / VIBER / TIKTOK / TELEGRAM STATUS)
 * Placed BEFORE dynamic POST /telegram/:channelId route!
 */
webhookRouter.get('/channels/status', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const orgId = resolveAuthorizedOrgId(authUser, req.query.organizationId as string | undefined);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    const dbChannels = await prisma.channelConnection
      .findMany({
        where: { organizationId: orgId },
        select: {
          id: true,
          channelType: true,
          accountName: true,
          identifier: true,
          isActive: true,
          syncStatus: true,
          metadata: true,
          updatedAt: true,
        },
      })
      .catch(() => []);

    const tgStatus = telegramPollingService.getStatus(orgId);
    const byType: Record<string, any> = {};
    for (const ch of dbChannels as any[]) {
      byType[ch.channelType] = ch;
    }

    if (tgStatus.isActive) {
      byType.TELEGRAM = {
        channelType: 'TELEGRAM',
        accountName: tgStatus.botUsername || byType.TELEGRAM?.accountName || 'Telegram Bot',
        identifier: tgStatus.botId || byType.TELEGRAM?.identifier || '-',
        isActive: true,
        isRunning: tgStatus.isRunning,
        syncStatus: 'HEALTHY',
        mode: tgStatus.mode,
        webhookUrl: tgStatus.webhookUrl,
        forwardWebhookUrl: tgStatus.forwardWebhookUrl,
        disableAutoReply: tgStatus.disableAutoReply,
      };
    }

    return res.json({ success: true, organizationId: orgId, channels: byType });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

webhookRouter.post('/connect/channel', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const {
    organizationId: reqOrg,
    channelType,
    accountName,
    identifier,
    accessToken,
    secret,
    verifyToken,
    senderName,
  } = req.body || {};

  const orgId = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  const upperType = String(channelType || '').toUpperCase();
  if (!['MESSENGER', 'VIBER', 'TIKTOK'].includes(upperType)) {
    return res.status(400).json({ success: false, error: 'Unsupported channelType (use MESSENGER, VIBER, or TIKTOK)' });
  }
  if (!accountName || !identifier || !accessToken) {
    return res.status(400).json({ success: false, error: 'accountName, identifier, and accessToken are required' });
  }

  try {
    await chatRepository.ensureOrganization(orgId);
    const cleanId = String(identifier).trim();
    const cleanToken = String(accessToken).trim();
    const cleanSecret = secret ? String(secret).trim() : '';
    const cleanVerify = verifyToken ? String(verifyToken).trim() : `chatechat_verify_${orgId}`;

    const credentials: Record<string, any> =
      upperType === 'MESSENGER'
        ? {
            pageId: cleanId,
            pageAccessToken: encryptSecret(cleanToken),
            ...(cleanSecret ? { appSecret: encryptSecret(cleanSecret) } : {}),
            verifyToken: encryptSecret(cleanVerify),
          }
        : upperType === 'VIBER'
        ? {
            authToken: encryptSecret(cleanToken),
            senderName: (senderName || accountName).toString().trim(),
          }
        : {
            businessId: cleanId,
            accessToken: encryptSecret(cleanToken),
            ...(cleanSecret ? { clientSecret: encryptSecret(cleanSecret) } : {}),
          };

    const existing = await prisma.channelConnection.findFirst({
      where: { organizationId: orgId, channelType: upperType as any },
    });

    const record = existing
      ? await prisma.channelConnection.update({
          where: { id: existing.id },
          data: {
            accountName: String(accountName).trim(),
            identifier: cleanId,
            isActive: true,
            credentials,
            syncStatus: 'HEALTHY',
            lastError: null,
          },
        })
      : await prisma.channelConnection.create({
          data: {
            id: `chan_${upperType.toLowerCase()}_${orgId}`,
            organizationId: orgId,
            channelType: upperType as any,
            accountName: String(accountName).trim(),
            identifier: cleanId,
            isActive: true,
            credentials,
            syncStatus: 'HEALTHY',
          },
        });

    const baseUrl = process.env.APP_BASE_URL || 'https://chatechat.onrender.com';
    const webhookUrl =
      upperType === 'MESSENGER'
        ? `${baseUrl}/api/v1/webhooks/messenger`
        : `${baseUrl}/api/v1/webhooks/${upperType.toLowerCase()}/${encodeURIComponent(record.id)}`;

    return res.json({
      success: true,
      channel: {
        id: record.id,
        channelType: record.channelType,
        accountName: record.accountName,
        identifier: record.identifier,
        isActive: record.isActive,
        webhookUrl,
        verifyToken: upperType === 'MESSENGER' ? cleanVerify : undefined,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to connect channel' });
  }
});

webhookRouter.post('/disconnect/channel', requireAuth, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { organizationId: reqOrg, channelType } = req.body || {};
  const orgId = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  const upperType = String(channelType || '').toUpperCase();
  if (!['TELEGRAM', 'MESSENGER', 'VIBER', 'TIKTOK'].includes(upperType)) {
    return res.status(400).json({ success: false, error: 'Invalid channelType' });
  }

  try {
    if (upperType === 'TELEGRAM') {
      telegramPollingService.stop(orgId);
    }
    await prisma.channelConnection.updateMany({
      where: { organizationId: orgId, channelType: upperType as any },
      data: { isActive: false, syncStatus: 'DISCONNECTED' },
    });
    return res.json({ success: true, channelType: upperType, isActive: false });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * 3. TELEGRAM BOT WEBHOOK (Public callback from Telegram servers)
 */
webhookRouter.post('/telegram/:channelId', async (req: Request, res: Response) => {
  const { channelId } = req.params;

  await telegramPollingService.waitUntilReady();
  let botCfg = telegramPollingService.getBotConfigByBotId(channelId);
  let dbChannel: { webhookSecret: string | null; organizationId: string } | null = null;

  try {
    dbChannel = await prisma.channelConnection
      .findFirst({
        where: {
          channelType: 'TELEGRAM',
          OR: [{ id: channelId }, { identifier: channelId }],
        },
        select: { webhookSecret: true, organizationId: true },
      })
      .catch(() => null);

    if (!dbChannel && !botCfg) {
      const tgChannels = await prisma.channelConnection
        .findMany({
          where: { channelType: 'TELEGRAM', isActive: true },
          select: { webhookSecret: true, organizationId: true, metadata: true, credentials: true },
        })
        .catch(() => []);
      const matched = (tgChannels as any[]).find(
        (c) => c?.metadata?.botId === channelId || c?.credentials?.botId === channelId
      );
      if (matched) {
        dbChannel = { webhookSecret: matched.webhookSecret || null, organizationId: matched.organizationId };
      }
    }

    if (!botCfg && dbChannel?.organizationId) {
      botCfg = telegramPollingService.getBotConfigForOrg(dbChannel.organizationId);
    }

    const expectedSecret = botCfg?.webhookSecret || dbChannel?.webhookSecret || null;
    if (expectedSecret) {
      const provided = (req.headers['x-telegram-bot-api-secret-token'] || '').toString();
      const a = Buffer.from(provided, 'utf8');
      const b = Buffer.from(expectedSecret, 'utf8');
      if (!provided || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.status(403).json({ ok: false, error: 'Invalid Telegram webhook secret token' });
      }
    }
  } catch {}

  res.status(200).json({ ok: true });

  try {
    const resolvedOrgId = botCfg?.organizationId || dbChannel?.organizationId;
    await telegramPollingService.processTelegramUpdate(req.body, resolvedOrgId, botCfg || undefined);
  } catch (error: any) {
    console.error(`❌ Error processing Telegram webhook for ${channelId}:`, error.message);
  }
});

/**
 * 4. VIBER BOT / BUSINESS WEBHOOK
 */
webhookRouter.post('/viber/:channelId', async (req: Request, res: Response) => {
  const { channelId } = req.params;

  if (req.body?.event === 'webhook') {
    console.log(`✅ Viber Webhook handshake verified for channel ${channelId}`);
    return res.status(200).json({ status: 0, status_message: 'ok' });
  }

  res.status(200).json({ status: 0 });

  try {
    const rawBody = (req as any).rawBody || JSON.stringify(req.body);
    await WebhookService.processInboundWebhook(
      'VIBER',
      channelId,
      req.headers,
      rawBody,
      req.body,
      (req as any).socketEmitter
    );
  } catch (error: any) {
    console.error(`❌ Error processing Viber webhook for ${channelId}:`, error.message);
  }
});

/**
 * 5. TIKTOK DIRECT MESSAGE WEBHOOK
 */
webhookRouter.post('/tiktok/:channelId', async (req: Request, res: Response) => {
  res.status(200).json({ code: 0, message: 'success' });

  const { channelId } = req.params;
  try {
    const rawBody = (req as any).rawBody || JSON.stringify(req.body);
    await WebhookService.processInboundWebhook(
      'TIKTOK',
      channelId,
      req.headers,
      rawBody,
      req.body,
      (req as any).socketEmitter
    );
  } catch (error: any) {
    console.error(`❌ Error processing TikTok webhook for ${channelId}:`, error.message);
  }
});
