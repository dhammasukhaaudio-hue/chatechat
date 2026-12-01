import { Request, Response, Router } from 'express';
import { prisma } from '@chatechat/database';
import { OutboundService } from './outbound.service';
import { SubscriptionQuotaService } from '../subscriptions/quota.service';
import { SOCKET_EVENTS } from '@chatechat/shared-types';
import { AuthTokenPayload, isSystemAdmin, requireAuth, resolveAuthorizedOrgId } from '../auth/jwt.service';
import { chatRepository } from './chat-repository.service';
import { extractTelegramNumericMessageId, telegramPollingService } from '../webhooks/telegram-polling.service';
import { RoutingService } from './routing.service';
import { AnalyticsService } from './analytics.service';

export const chatRouter = Router();

chatRouter.use(requireAuth);

async function assertConvOrgAccess(convId: string, authUser: AuthTokenPayload): Promise<{ allowed: boolean; conv?: any }> {
  const conv = await prisma.conversation
    .findUnique({ where: { id: convId }, select: { id: true, organizationId: true } })
    .catch(() => null);
  if (!conv) return { allowed: true, conv: null };
  if (!isSystemAdmin(authUser) && conv.organizationId.toLowerCase() !== authUser.organizationId.toLowerCase()) {
    return { allowed: false, conv };
  }
  return { allowed: true, conv };
}

/**
 * 1. GET /api/v1/chat/conversations (Cursor Paginated)
 */
chatRouter.get('/conversations', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const orgId = resolveAuthorizedOrgId(authUser, req.query.organizationId as string | undefined);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  const filter = (req.query.filter as string) || 'all';
  const agentId = req.query.agentId as string | undefined;
  const search = req.query.search as string | undefined;
  const cursor = req.query.cursor as string | undefined;
  const limit = req.query.limit ? Number(req.query.limit) : 30;

  try {
    const result = await chatRepository.listConversations({
      organizationId: orgId,
      filter,
      agentId,
      search,
      cursor,
      limit,
    });
    return res.json({ success: true, ...result });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 2. GET /api/v1/chat/conversations/:id/messages (Cursor Paginated)
 */
chatRouter.get('/conversations/:id/messages', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;
  const cursor = req.query.cursor as string | undefined;
  const limit = req.query.limit ? Number(req.query.limit) : 40;

  try {
    const result = await chatRepository.listMessages({
      conversationId: id,
      organizationId: isSystemAdmin(authUser) ? undefined : authUser.organizationId,
      cursor,
      limit,
    });

    if (result.forbidden) {
      return res.status(403).json({ success: false, error: 'Forbidden conversation access' });
    }

    if (!cursor) {
      await chatRepository.markConversationRead(id);
    }

    return res.json({ success: true, data: result.data, nextCursor: result.nextCursor, hasMore: result.hasMore });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 3. POST /api/v1/chat/conversations/:id/messages
 */
chatRouter.post('/conversations/:id/messages', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;
  const { content, type, isInternal, mediaUrl, agentId, agentName } = req.body || {};

  const access = await assertConvOrgAccess(id, authUser);
  if (!access.allowed) {
    return res.status(403).json({ success: false, error: 'Forbidden conversation access' });
  }

  try {
    if (isInternal) {
      let validSenderId: string | null = null;
      const candidateId = agentId || authUser.userId;
      if (candidateId) {
        const u = await prisma.user.findUnique({ where: { id: candidateId }, select: { id: true } }).catch(() => null);
        if (u) validSenderId = u.id;
      }

      if (!access.conv) {
        // Gracefully handle legacy conversations not yet backed by Prisma row
        const syntheticNote = {
          id: `note_${Date.now()}`,
          conversationId: id,
          senderType: 'AGENT',
          senderId: validSenderId || authUser.userId,
          senderName: agentName || authUser.name || 'Agent Note',
          type: 'NOTE',
          content,
          mediaUrl: mediaUrl || null,
          isInternal: true,
          createdAt: new Date().toISOString(),
        };
        const socketEmitter = (req as any).socketEmitter;
        if (socketEmitter) {
          socketEmitter(SOCKET_EVENTS.OUTGOING_MESSAGE, `org:${authUser.organizationId.toLowerCase()}`, {
            message: syntheticNote,
            conversationId: id,
          });
        }
        return res.json({ success: true, data: syntheticNote });
      }

      const note = await prisma.message.create({
        data: {
          conversationId: id,
          senderType: 'AGENT',
          senderId: validSenderId,
          senderName: agentName || authUser.name || 'Agent Note',
          type: 'NOTE',
          content,
          mediaUrl: mediaUrl || null,
          isInternal: true,
        },
      });

      const socketEmitter = (req as any).socketEmitter;
      if (socketEmitter && access.conv?.organizationId) {
        socketEmitter(SOCKET_EVENTS.OUTGOING_MESSAGE, `org:${access.conv.organizationId.toLowerCase()}`, {
          message: note,
          conversationId: id,
        });
      }

      return res.json({ success: true, data: note });
    }

    const saved = await OutboundService.dispatchOutboundMessage(
      id,
      { type: 'AGENT', id: agentId || authUser.userId, name: agentName || authUser.name || 'Customer Support' },
      content,
      type || 'TEXT',
      mediaUrl,
      (req as any).socketEmitter
    );

    return res.json({ success: true, data: saved });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 3b. PATCH /api/v1/chat/conversations/:id/messages/:messageId (Edit sent agent/bot/note message)
 */
chatRouter.patch('/conversations/:id/messages/:messageId', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id, messageId } = req.params;
  const cleanContent = typeof req.body?.content === 'string' ? req.body.content.trim() : '';

  if (!cleanContent) {
    return res.status(400).json({ success: false, error: 'ပြင်ဆင်မည့် စာသား ထည့်သွင်းရန် လိုအပ်ပါသည်' });
  }

  const access = await assertConvOrgAccess(id, authUser);
  if (!access.allowed) {
    return res.status(403).json({ success: false, error: 'Forbidden conversation access' });
  }

  try {
    const existing = await prisma.message.findFirst({
      where: { id: messageId, conversationId: id },
      include: { conversation: true },
    });

    if (!existing) {
      return res.status(404).json({ success: false, error: 'မက်ဆေ့ခ်ျ ရှာမတွေ့ပါ' });
    }

    if (existing.senderType === 'CUSTOMER' || existing.senderType === 'SYSTEM') {
      return res.status(400).json({
        success: false,
        error: 'Customer ၏ မက်ဆေ့ခ်ျကို ပြင်ဆင်၍ မရပါ',
      });
    }

    let telegramSynced = false;
    let telegramWarning: string | undefined;

    if (!existing.isInternal && existing.conversation?.channelType === 'TELEGRAM') {
      const tgMsgId = extractTelegramNumericMessageId(existing.externalMessageId, existing.id);
      if (tgMsgId) {
        const tgRes = await telegramPollingService.editTelegramMessage({
          organizationId: existing.conversation.organizationId,
          chatId: existing.conversation.externalThreadId || id,
          telegramMessageId: tgMsgId,
          text: cleanContent,
          isCaption: existing.type !== 'TEXT',
        });
        telegramSynced = tgRes.ok;
        if (!tgRes.ok) {
          telegramWarning = tgRes.error;
        }
      }
    }

    const nowIso = new Date().toISOString();
    const prevMeta =
      existing.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata)
        ? (existing.metadata as Record<string, any>)
        : {};

    const updated = await prisma.message.update({
      where: { id: existing.id },
      data: {
        content: cleanContent,
        metadata: {
          ...prevMeta,
          editedAt: nowIso,
          editedBy: authUser.name || authUser.email,
        },
      },
    });

    const formattedUpdated = {
      ...updated,
      clientMessageId: prevMeta.clientMessageId || undefined,
      editedAt: nowIso,
    };

    const { lastMessageSnippet, lastMessageAt } = await chatRepository.refreshConversationLastMessage(id);
    const socketEmitter = (req as any).socketEmitter;
    const targetOrg = (existing.conversation?.organizationId || authUser.organizationId).toLowerCase().trim();
    if (socketEmitter) {
      socketEmitter(SOCKET_EVENTS.MESSAGE_UPDATED, `org:${targetOrg}`, {
        conversationId: id,
        message: formattedUpdated,
        lastMessageSnippet,
        lastMessageAt,
      });
    }

    return res.json({
      success: true,
      data: formattedUpdated,
      lastMessageSnippet,
      lastMessageAt,
      telegramSynced,
      telegramWarning,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 3c. DELETE /api/v1/chat/conversations/:id/messages/:messageId
 */
chatRouter.delete('/conversations/:id/messages/:messageId', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id, messageId } = req.params;

  const access = await assertConvOrgAccess(id, authUser);
  if (!access.allowed) {
    return res.status(403).json({ success: false, error: 'Forbidden conversation access' });
  }

  try {
    const existing = await prisma.message.findFirst({
      where: { id: messageId, conversationId: id },
      include: { conversation: true },
    });

    if (!existing) {
      return res.status(404).json({ success: false, error: 'မက်ဆေ့ခ်ျ ရှာမတွေ့ပါ' });
    }

    let telegramSynced = false;
    let telegramWarning: string | undefined;

    if (!existing.isInternal && existing.conversation?.channelType === 'TELEGRAM') {
      const tgMsgId = extractTelegramNumericMessageId(existing.externalMessageId, existing.id);
      if (tgMsgId) {
        const tgRes = await telegramPollingService.deleteTelegramMessage({
          organizationId: existing.conversation.organizationId,
          chatId: existing.conversation.externalThreadId || id,
          telegramMessageId: tgMsgId,
        });
        telegramSynced = tgRes.ok;
        if (!tgRes.ok) {
          telegramWarning = tgRes.error;
        }
      }
    }

    await prisma.message.delete({ where: { id: existing.id } });
    const { lastMessageSnippet, lastMessageAt } = await chatRepository.refreshConversationLastMessage(id);

    const socketEmitter = (req as any).socketEmitter;
    const targetOrg = (existing.conversation?.organizationId || authUser.organizationId).toLowerCase().trim();
    if (socketEmitter) {
      socketEmitter(SOCKET_EVENTS.MESSAGE_DELETED, `org:${targetOrg}`, {
        conversationId: id,
        messageId: existing.id,
        lastMessageSnippet,
        lastMessageAt,
      });
    }

    return res.json({
      success: true,
      id: existing.id,
      conversationId: id,
      lastMessageSnippet,
      lastMessageAt,
      telegramSynced,
      telegramWarning,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 3d. POST /api/v1/chat/conversations/:id/messages/:messageId/forward
 */
chatRouter.post('/conversations/:id/messages/:messageId/forward', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id, messageId } = req.params;
  const targetConversationId = typeof req.body?.targetConversationId === 'string' ? req.body.targetConversationId.trim() : '';

  if (!targetConversationId) {
    return res.status(400).json({ success: false, error: 'ဆင့်ပို့မည့် စကားဝိုင်း (targetConversationId) ရွေးချယ်ပါ' });
  }

  const [srcAccess, dstAccess] = await Promise.all([
    assertConvOrgAccess(id, authUser),
    assertConvOrgAccess(targetConversationId, authUser),
  ]);
  if (!srcAccess.allowed || !dstAccess.allowed) {
    return res.status(403).json({ success: false, error: 'Forbidden conversation access' });
  }

  try {
    const [sourceMsg, targetConv] = await Promise.all([
      prisma.message.findFirst({
        where: { id: messageId, conversationId: id },
        include: { conversation: true },
      }),
      prisma.conversation.findUnique({ where: { id: targetConversationId } }),
    ]);

    if (!sourceMsg) {
      return res.status(404).json({ success: false, error: 'ဆင့်ပို့မည့် မက်ဆေ့ခ်ျ ရှာမတွေ့ပါ' });
    }
    if (!targetConv) {
      return res.status(404).json({ success: false, error: 'လက်ခံမည့် စကားဝိုင်း ရှာမတွေ့ပါ' });
    }

    if (sourceMsg.isInternal) {
      return res.status(400).json({
        success: false,
        error: 'အတွင်းမှတ်ချက်ကို ဝယ်သူထံ ဆင့်ပို့၍ မရပါ',
      });
    }

    if (targetConv.channelType === 'TELEGRAM' || targetConv.id.startsWith('conv_tg_')) {
      const fwdRes = await telegramPollingService.forwardExistingMessage({
        organizationId: targetConv.organizationId,
        targetConvId: targetConv.id,
        sourceChatId:
          sourceMsg.conversation?.channelType === 'TELEGRAM'
            ? sourceMsg.conversation.externalThreadId || id
            : undefined,
        sourceMessage: sourceMsg,
        agentName: authUser.name || 'Customer Support',
      });

      if (!fwdRes.success) {
        return res.status(502).json({
          success: false,
          error: fwdRes.error || 'Telegram သို့ ဆင့်ပို့မှု မအောင်မြင်ပါ',
        });
      }

      return res.json({
        success: true,
        data: fwdRes.message,
        targetConversationId: targetConv.id,
      });
    }

    const saved = await OutboundService.dispatchOutboundMessage(
      targetConv.id,
      { type: 'AGENT', id: authUser.userId, name: authUser.name || 'Customer Support' },
      sourceMsg.content,
      sourceMsg.type === 'NOTE' ? 'TEXT' : sourceMsg.type,
      sourceMsg.mediaUrl || undefined,
      (req as any).socketEmitter
    );

    return res.json({
      success: true,
      data: saved,
      targetConversationId: targetConv.id,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 4. POST /api/v1/chat/conversations/:id/assign
 */
chatRouter.post('/conversations/:id/assign', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;
  const { agentId } = req.body || {};

  const access = await assertConvOrgAccess(id, authUser);
  if (!access.allowed) {
    return res.status(403).json({ success: false, error: 'Forbidden conversation access' });
  }

  try {
    const updated = await prisma.conversation.update({
      where: { id },
      data: {
        assignedAgentId: agentId || authUser.userId,
        status: 'ACTIVE',
        handoverStatus: 'TRANSFERRED_TO_AGENT',
      },
      include: {
        assignedAgent: { select: { id: true, name: true } },
      },
    });

    const socketEmitter = (req as any).socketEmitter;
    if (socketEmitter) {
      socketEmitter(SOCKET_EVENTS.CONVERSATION_ASSIGNED, `org:${updated.organizationId.toLowerCase()}`, {
        conversationId: id,
        assignedAgent: updated.assignedAgent,
      });
    }

    return res.json({ success: true, data: updated });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 5. POST /api/v1/chat/conversations/:id/resolve | reopen | mark-read
 */
chatRouter.post('/conversations/:id/resolve', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;
  const access = await assertConvOrgAccess(id, authUser);
  if (!access.allowed) {
    return res.status(403).json({ success: false, error: 'Forbidden conversation access' });
  }

  try {
    const resolved = await prisma.conversation.update({
      where: { id },
      data: {
        status: 'RESOLVED',
        handoverStatus: 'RESOLVED',
        unreadCount: 0,
        closedAt: new Date(),
      },
    });

    const socketEmitter = (req as any).socketEmitter;
    if (socketEmitter) {
      socketEmitter(SOCKET_EVENTS.CONVERSATION_RESOLVED, `org:${resolved.organizationId.toLowerCase()}`, {
        conversationId: id,
      });
    }

    return res.json({ success: true, data: resolved });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

chatRouter.post('/conversations/:id/reopen', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;
  const access = await assertConvOrgAccess(id, authUser);
  if (!access.allowed) {
    return res.status(403).json({ success: false, error: 'Forbidden conversation access' });
  }

  try {
    await chatRepository.setConversationStatus(id, 'ACTIVE');
    return res.json({ success: true, id, status: 'ACTIVE' });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

chatRouter.post('/conversations/:id/mark-read', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;
  const access = await assertConvOrgAccess(id, authUser);
  if (!access.allowed) {
    return res.status(403).json({ success: false, error: 'Forbidden conversation access' });
  }

  await chatRepository.markConversationRead(id);
  return res.json({ success: true, id });
});

/**
 * 5b. Delete a conversation and its messages
 */
chatRouter.post('/conversations/:id/delete', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;
  const access = await assertConvOrgAccess(id, authUser);
  if (!access.allowed) {
    return res.status(403).json({ success: false, error: 'Forbidden conversation access' });
  }
  await chatRepository.deleteConversation(id, isSystemAdmin(authUser) ? undefined : authUser.organizationId);
  return res.json({ success: true, id });
});

chatRouter.delete('/conversations/:id', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;
  const access = await assertConvOrgAccess(id, authUser);
  if (!access.allowed) {
    return res.status(403).json({ success: false, error: 'Forbidden conversation access' });
  }
  await chatRepository.deleteConversation(id, isSystemAdmin(authUser) ? undefined : authUser.organizationId);
  return res.json({ success: true, id });
});

/**
 * 6. Customer CRM CRUD Routes
 */
chatRouter.get('/customers', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const orgId = resolveAuthorizedOrgId(authUser, req.query.organizationId as string | undefined);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    const customers = await chatRepository.listCustomers(orgId, {
      search: req.query.search as string | undefined,
      tag: req.query.tag as string | undefined,
    });
    return res.json({ success: true, data: customers });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

chatRouter.post('/customers', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { organizationId: reqOrg, name, phone, address, city, notes, tags } = req.body || {};
  const orgId = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }
  if (!name || !String(name).trim()) {
    return res.status(400).json({ success: false, error: 'Customer name is required' });
  }

  try {
    const created = await chatRepository.createCustomer(orgId, {
      name: String(name),
      phone,
      address,
      city,
      notes,
      tags,
    });
    return res.status(201).json({ success: true, data: created });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

chatRouter.get('/customers/export', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const orgId = resolveAuthorizedOrgId(authUser, req.query.organizationId as string | undefined);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    const customers = await chatRepository.listCustomersForExport(orgId, req.query.tag as string | undefined);
    const esc = (v: any) => {
      const s = v === null || v === undefined ? '' : String(v);
      return `"${s.replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
    };
    const header = ['Name', 'Phone', 'City', 'Address', 'Tags', 'Orders', 'TotalSpentMMK', 'Channels', 'LastActive'].join(',');
    const rows = (customers as any[]).map((c) =>
      [
        esc(c.name || ''),
        esc(c.phone || ''),
        esc(c.city || ''),
        esc(c.address || ''),
        esc(Array.isArray(c.tags) ? c.tags.join('; ') : ''),
        Number(c.totalOrders || 0),
        Number(c.totalSpentMmk || 0),
        esc(Array.isArray(c.identities) ? c.identities.map((i: any) => i.channelType).join('; ') : ''),
        esc(c.lastActiveAt ? new Date(c.lastActiveAt).toISOString() : ''),
      ].join(',')
    );
    const csv = `\uFEFF${header}\n${rows.join('\n')}`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="chatechat-customers-${orgId}.csv"`);
    return res.status(200).send(csv);
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

chatRouter.post('/customers/bulk-tag', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { organizationId: reqOrg, customerIds, tag, action = 'add' } = req.body || {};
  const orgId = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }
  if (!Array.isArray(customerIds) || !tag || !String(tag).trim()) {
    return res.status(400).json({ success: false, error: 'customerIds and tag are required' });
  }

  try {
    const result = await chatRepository.bulkTagCustomers(
      orgId,
      customerIds.map(String),
      String(tag),
      action === 'remove' ? 'remove' : 'add'
    );
    return res.json({ success: true, ...result });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

chatRouter.patch('/customers/:id', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;
  const { organizationId: reqOrg, name, phone, address, city, notes, tags } = req.body || {};
  const orgId = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    const updated = await chatRepository.updateCustomer(orgId, id, { name, phone, address, city, notes, tags });
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Customer not found' });
    }
    return res.json({ success: true, data: updated });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 7. GET /api/v1/chat/canned-responses
 */
chatRouter.get('/canned-responses', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const orgId = resolveAuthorizedOrgId(authUser, req.query.organizationId as string | undefined);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    let responses = await prisma.cannedResponse.findMany({
      where: { organizationId: orgId },
      orderBy: { shortcut: 'asc' },
    });

    if (responses.length === 0) {
      responses = [
        {
          id: 'cr_1',
          organizationId: orgId,
          createdById: 'system',
          shortcut: '/kpay',
          title: 'KBZPay အကောင့်နံပါတ်',
          content: 'KBZPay: 09987654321 (ဒေါ်စုစုဝင်း) သို့ ငွေလွှဲပြီးပါက ပြေစာ screenshot လေး ပို့ပေးပါခင်ဗျာ။',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: 'cr_2',
          organizationId: orgId,
          createdById: 'system',
          shortcut: '/wave',
          title: 'WavePay အကောင့်နံပါတ်',
          content: 'WavePay: 09987654321 (ဒေါ်စုစုဝင်း) သို့ ငွေလွှဲပေးပို့နိုင်ပါသည်ခင်ဗျာ။',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: 'cr_3',
          organizationId: orgId,
          createdById: 'system',
          shortcut: '/aya',
          title: 'AYAPay အကောင့်နံပါတ်',
          content: 'AYA Pay အကောင့်နံပါတ်: 09987654321 (ဒေါ်စုစုဝင်း) သို့ ငွေလွှဲရှင်းနိုင်ပါသည်ခင်ဗျာ။ 🙏',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: 'cr_4',
          organizationId: orgId,
          createdById: 'system',
          shortcut: '/deli',
          title: 'ရန်ကုန် ပို့ခနှင့် ကြာချိန်',
          content: 'ရန်ကုန်မြို့တွင်း ပို့ခ ၂၅၀၀ ကျပ် ဖြစ်ပြီး ၁ ရက် မှ ၂ ရက် အတွင်း အိမ်အရောက်ပို့ပေးပါသည်ခင်ဗျာ။ (အိမ်ရောက်ငွေချေ Cash On Delivery ရရှိပါသည်)',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: 'cr_5',
          organizationId: orgId,
          createdById: 'system',
          shortcut: '/mandalay',
          title: 'မန္တလေးနှင့် နယ်မြို့များ ပို့ခ',
          content: 'မန္တလေးမြို့တွင်း ပို့ခ ၃၅၀၀ ကျပ် ဖြစ်ပါသည်။ အခြားနယ်မြို့များအတွက် ကားဂိတ်ချောပို့ဖြင့် ဂိတ်အရောက် ပို့ဆောင်ပေးပါသည်ခင်ဗျာ။',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ];
    }

    return res.json({ success: true, data: responses });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 7b. Create / Update / Delete Saved Quick Replies (Canned Responses)
 */
chatRouter.post('/canned-responses', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { organizationId: reqOrg, shortcut, title, content } = req.body || {};
  const orgId = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }
  if (!shortcut || !title || !content) {
    return res.status(400).json({ success: false, error: 'shortcut, title, and content are required' });
  }

  const cleanShortcut = String(shortcut).trim().startsWith('/')
    ? String(shortcut).trim().toLowerCase()
    : `/${String(shortcut).trim().toLowerCase()}`;

  try {
    await chatRepository.ensureOrganization(orgId);
    let creator = await prisma.user.findUnique({ where: { id: authUser.userId }, select: { id: true } }).catch(() => null);
    if (!creator) {
      creator = await prisma.user.findFirst({ where: { organizationId: orgId }, select: { id: true } }).catch(() => null);
    }
    if (!creator) {
      creator = await prisma.user
        .upsert({
          where: { email: authUser.email || `${authUser.userId}@chatechat.local` },
          update: { name: authUser.name || 'Owner' },
          create: {
            id: authUser.userId,
            organizationId: orgId,
            email: authUser.email || `${authUser.userId}@chatechat.local`,
            passwordHash: 'external_jwt_user',
            name: authUser.name || 'Owner',
            role: 'OWNER',
            status: 'ONLINE',
          },
          select: { id: true },
        })
        .catch(() => null);
    }
    if (!creator) {
      return res.status(500).json({ success: false, error: 'Could not resolve user record for canned response' });
    }

    const saved = await prisma.cannedResponse.upsert({
      where: {
        organizationId_shortcut: {
          organizationId: orgId,
          shortcut: cleanShortcut,
        },
      },
      update: {
        title: String(title).trim(),
        content: String(content).trim(),
      },
      create: {
        organizationId: orgId,
        createdById: creator.id,
        shortcut: cleanShortcut,
        title: String(title).trim(),
        content: String(content).trim(),
      },
    });
    return res.status(201).json({ success: true, data: saved });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

chatRouter.put('/canned-responses/:id', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;
  const { organizationId: reqOrg, shortcut, title, content } = req.body || {};
  const orgId = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    const existing = await prisma.cannedResponse.findFirst({
      where: { id, organizationId: orgId },
    });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Canned response not found' });
    }

    const updated = await prisma.cannedResponse.update({
      where: { id },
      data: {
        ...(shortcut
          ? {
              shortcut: String(shortcut).trim().startsWith('/')
                ? String(shortcut).trim().toLowerCase()
                : `/${String(shortcut).trim().toLowerCase()}`,
            }
          : {}),
        ...(title ? { title: String(title).trim() } : {}),
        ...(content ? { content: String(content).trim() } : {}),
      },
    });
    return res.json({ success: true, data: updated });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

chatRouter.delete('/canned-responses/:id', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;
  const orgId = resolveAuthorizedOrgId(authUser, req.query.organizationId as string | undefined);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    const existing = await prisma.cannedResponse.findFirst({
      where: { id, organizationId: orgId },
    });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Canned response not found' });
    }
    await prisma.cannedResponse.delete({ where: { id } });
    return res.json({ success: true, id });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 7c. GET /api/v1/chat/search (Full-text chat & message search)
 */
chatRouter.get('/search', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const orgId = resolveAuthorizedOrgId(authUser, req.query.organizationId as string | undefined);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }
  const q = (req.query.q as string) || '';
  const limit = req.query.limit ? Number(req.query.limit) : 20;

  try {
    const results = await chatRepository.searchChatsAndMessages(orgId, q, limit);
    return res.json({ success: true, data: results });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 7d. Auto-Assignment / Smart Routing Config (5+ Seats Tier Lock)
 */
chatRouter.get('/routing/config', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const orgId = resolveAuthorizedOrgId(authUser, req.query.organizationId as string | undefined);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    const status = await RoutingService.getRoutingStatus(orgId);
    return res.json({ success: true, data: status });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

chatRouter.put('/routing/config', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { organizationId: reqOrg, enabled, strategy, onlyOnlineAgents, maxConcurrentChats } = req.body || {};
  const orgId = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  const role = (authUser.role || '').toUpperCase();
  if (!isSystemAdmin(authUser) && !['OWNER', 'SHOP_OWNER', 'ADMIN', 'SHOP_ASSISTANT'].includes(role)) {
    return res.status(403).json({
      success: false,
      error: 'Auto-Assignment ဆက်တင်ကို ဆိုင်ပိုင်ရှင် (Owner) နှင့် Admin သာ ပြောင်းလဲနိုင်ပါသည်',
    });
  }

  try {
    const updated = await RoutingService.updateRoutingConfig(orgId, {
      enabled,
      strategy,
      onlyOnlineAgents,
      maxConcurrentChats,
    });
    return res.json({ success: true, data: updated });
  } catch (error: any) {
    if (error?.code === 'SEAT_LIMIT_REQUIRED') {
      return res.status(403).json({ success: false, code: error.code, error: error.message });
    }
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 7e. GET /api/v1/chat/analytics (KPIs, Daily Trend, Channel & Agent Performance)
 */
chatRouter.get('/analytics', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const orgId = resolveAuthorizedOrgId(authUser, req.query.organizationId as string | undefined);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  const days = req.query.days ? Number(req.query.days) : 7;
  try {
    const report = await AnalyticsService.getOrganizationAnalytics(orgId, days);
    return res.json({ success: true, data: report });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 8. GET /api/v1/chat/channels/quota (Live DB + Active Telegram Status)
 */
chatRouter.get('/channels/quota', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const orgId = resolveAuthorizedOrgId(authUser, req.query.organizationId as string | undefined);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    const details = await SubscriptionQuotaService.getSubscriptionDetails(orgId);
    const channels = await prisma.channelConnection.findMany({
      where: { organizationId: orgId },
      select: {
        id: true,
        channelType: true,
        accountName: true,
        identifier: true,
        isActive: true,
        syncStatus: true,
      },
    });

    const tgStatus = telegramPollingService.getStatus(orgId);
    const activeDbChannels = channels.filter((c: any) => c.isActive && c.channelType !== 'WEB_WIDGET');
    const hasTgInDb = activeDbChannels.some((c: any) => c.channelType === 'TELEGRAM');
    const effectiveActiveCount = activeDbChannels.length + (tgStatus.isActive && !hasTgInDb ? 1 : 0);

    return res.json({
      success: true,
      data: {
        ...details,
        activeChannelsCount: effectiveActiveCount,
        remainingSlots: Math.max(0, details.maxChannels - effectiveActiveCount),
        channels,
      },
    });
  } catch {
    const tgStatus = telegramPollingService.getStatus(orgId);
    const activeCount = tgStatus.isActive ? 1 : 0;
    return res.json({
      success: true,
      data: {
        maxChannels: 3,
        activeChannelsCount: activeCount,
        remainingSlots: Math.max(0, 3 - activeCount),
        planConfig: {
          tier: 'TIER_3_CHANNELS',
          name: '3 Channels Pro Plan',
          priceMmk: 12000,
          maxChannels: 3,
        },
        channels: [
          {
            channelType: 'TELEGRAM',
            accountName: tgStatus.botUsername || 'Telegram Bot API',
            isActive: tgStatus.isActive,
          },
          { channelType: 'MESSENGER', accountName: 'Facebook Messenger', isActive: false },
          { channelType: 'VIBER', accountName: 'Viber Business & Bot', isActive: false },
          { channelType: 'TIKTOK', accountName: 'TikTok Direct Messages', isActive: false },
        ],
      },
    });
  }
});
