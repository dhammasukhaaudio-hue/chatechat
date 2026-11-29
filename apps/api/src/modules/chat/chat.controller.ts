import { Request, Response, Router } from 'express';
import { prisma } from '@chatechat/database';
import { OutboundService } from './outbound.service';
import { SubscriptionQuotaService } from '../subscriptions/quota.service';
import { SOCKET_EVENTS } from '@chatechat/shared-types';
import { AuthTokenPayload, isSystemAdmin, requireAuth, resolveAuthorizedOrgId } from '../auth/jwt.service';
import { chatRepository } from './chat-repository.service';
import { telegramPollingService } from '../webhooks/telegram-polling.service';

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
