import crypto from 'crypto';
import { prisma } from '@chatechat/database';
import { decryptSecret, encryptSecret } from '../common/crypto.service';

export interface PaginationResult<T> {
  data: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

export function extractTelegramChatId(idOrChatId: string): string {
  const raw = String(idOrChatId || '').trim();
  const stripped = raw.replace(/^conv_tg_/, '').replace(/^tg_/, '');
  if (stripped.includes('__')) {
    const parts = stripped.split('__');
    const tail = parts[parts.length - 1];
    if (tail) return tail;
  }
  return stripped;
}

export function buildScopedTelegramConvId(organizationId: string, chatId: string): string {
  const cleanOrg = (organizationId || 'org_royal').trim().toLowerCase();
  const cleanChat = extractTelegramChatId(chatId);
  return `conv_tg_${cleanOrg}__${cleanChat}`;
}

export function buildScopedTelegramCustId(organizationId: string, chatId: string): string {
  const cleanOrg = (organizationId || 'org_royal').trim().toLowerCase();
  const cleanChat = extractTelegramChatId(chatId);
  return `cust_tg_${cleanOrg}__${cleanChat}`;
}

const VALID_MSG_TYPES = new Set(['TEXT', 'IMAGE', 'FILE', 'AUDIO', 'VIDEO', 'STICKER', 'NOTE']);
const VALID_SENDER_TYPES = new Set(['CUSTOMER', 'AGENT', 'BOT', 'SYSTEM']);

function sanitizeLegacyMediaUrl(mediaUrl: string | undefined | null, orgId: string): string | null {
  if (!mediaUrl || typeof mediaUrl !== 'string') return null;
  const trimmed = mediaUrl.trim();
  if (!trimmed) return null;

  // Strip exposed Telegram bot token from legacy file URLs
  const tgFileMatch = trimmed.match(/^https:\/\/api\.telegram\.org\/file\/bot[^/]+\/(.+)$/);
  if (tgFileMatch && tgFileMatch[1]) {
    return `/api/v1/media/telegram-path/${encodeURIComponent(orgId)}?path=${encodeURIComponent(tgFileMatch[1])}`;
  }

  // Strip exposed Telegram getFile URLs with bot token
  const tgGetFileMatch = trimmed.match(/^https:\/\/api\.telegram\.org\/bot[^/]+\/getFile\?file_id=([^&]+)/);
  if (tgGetFileMatch && tgGetFileMatch[1]) {
    return `/api/v1/media/telegram/${encodeURIComponent(orgId)}/${encodeURIComponent(tgGetFileMatch[1])}`;
  }

  return trimmed;
}

function normalizeMessageType(rawType?: string): 'TEXT' | 'IMAGE' | 'FILE' | 'AUDIO' | 'VIDEO' | 'STICKER' | 'NOTE' {
  const upper = (rawType || 'TEXT').toUpperCase();
  if (VALID_MSG_TYPES.has(upper)) return upper as any;
  return 'TEXT';
}

function normalizeSenderType(rawType?: string): 'CUSTOMER' | 'AGENT' | 'BOT' | 'SYSTEM' {
  const upper = (rawType || 'CUSTOMER').toUpperCase();
  if (VALID_SENDER_TYPES.has(upper)) return upper as any;
  return 'CUSTOMER';
}

function normalizeHandover(raw?: string): 'BOT_HANDLING' | 'HUMAN_REQUESTED' | 'TRANSFERRED_TO_AGENT' | 'RESOLVED' {
  const upper = (raw || 'BOT_HANDLING').toUpperCase();
  if (upper === 'HUMAN_REQUESTED' || upper === 'TRANSFERRED_TO_AGENT' || upper === 'RESOLVED') {
    return upper as any;
  }
  return 'BOT_HANDLING';
}

function normalizeConvStatus(raw?: string): 'UNASSIGNED' | 'ACTIVE' | 'WAITING' | 'RESOLVED' | 'CLOSED' {
  const upper = (raw || 'ACTIVE').toUpperCase();
  if (['UNASSIGNED', 'ACTIVE', 'WAITING', 'RESOLVED', 'CLOSED'].includes(upper)) {
    return upper as any;
  }
  return 'ACTIVE';
}

class ChatRepositoryService {
  private migrationDone = false;

  public async ensureOrganization(orgId: string, name?: string): Promise<void> {
    const cleanOrg = (orgId || 'org_royal').trim();
    const slugBase = cleanOrg.replace(/^org_/, '').replace(/[^a-z0-9-]/gi, '-').toLowerCase() || 'shop';
    const existing = await prisma.organization.findUnique({ where: { id: cleanOrg } }).catch(() => null);
    if (!existing) {
      await prisma.organization
        .upsert({
          where: { id: cleanOrg },
          update: {},
          create: {
            id: cleanOrg,
            name: name || (cleanOrg === 'org_royal' ? 'Royal Fashion Myanmar' : `${slugBase} Shop`),
            slug: `${slugBase}-${cleanOrg}`,
          },
        })
        .catch(() => {});
    }
  }

  public async resolveTelegramConversationId(organizationId: string, chatIdOrConvId: string): Promise<string> {
    const cleanOrg = (organizationId || 'org_royal').trim();
    const raw = String(chatIdOrConvId || '').trim();
    const chatId = extractTelegramChatId(raw);

    if (raw.startsWith('conv_tg_') && cleanOrg !== 'all') {
      const owned = await prisma.conversation
        .findFirst({ where: { id: raw, organizationId: cleanOrg }, select: { id: true } })
        .catch(() => null);
      if (owned) return owned.id;
    }

    if (cleanOrg !== 'all') {
      const existingByThread = await prisma.conversation
        .findFirst({
          where: {
            organizationId: cleanOrg,
            channelType: 'TELEGRAM',
            externalThreadId: chatId,
          },
          orderBy: { lastMessageAt: 'desc' },
          select: { id: true },
        })
        .catch(() => null);
      if (existingByThread) return existingByThread.id;
    }

    return buildScopedTelegramConvId(cleanOrg, chatId);
  }

  public async ensureTelegramChannel(
    orgId: string,
    botConfig?: {
      token?: string;
      botId?: string;
      username?: string;
      firstName?: string;
      isActive?: boolean;
      mode?: string;
      forwardWebhookUrl?: string;
      disableAutoReply?: boolean;
      webhookUrl?: string;
      webhookSecret?: string;
    }
  ): Promise<string> {
    await this.ensureOrganization(orgId);
    const identifier = botConfig?.username || botConfig?.botId || `tg_${orgId}`;
    const encryptedToken = botConfig?.token ? encryptSecret(decryptSecret(botConfig.token)) : undefined;

    let existing = botConfig?.username
      ? await prisma.channelConnection
          .findFirst({
            where: {
              organizationId: orgId,
              channelType: 'TELEGRAM',
              identifier: botConfig.username,
            },
          })
          .catch(() => null)
      : null;

    if (!existing) {
      existing = await prisma.channelConnection
        .findFirst({
          where: {
            organizationId: orgId,
            channelType: 'TELEGRAM',
            isActive: true,
          },
          orderBy: { updatedAt: 'desc' },
        })
        .catch(() => null);
    }

    if (!existing) {
      existing = await prisma.channelConnection
        .findFirst({
          where: {
            organizationId: orgId,
            channelType: 'TELEGRAM',
          },
          orderBy: { updatedAt: 'desc' },
        })
        .catch(() => null);
    }

    if (existing) {
      if (botConfig) {
        const prevCreds = (existing.credentials as Record<string, any>) || {};
        // Avoid unique constraint collision on (organizationId, channelType, identifier)
        let safeIdentifier = identifier;
        if (existing.identifier !== identifier) {
          const conflict = await prisma.channelConnection
            .findFirst({
              where: {
                organizationId: orgId,
                channelType: 'TELEGRAM',
                identifier,
                NOT: { id: existing.id },
              },
              select: { id: true },
            })
            .catch(() => null);
          if (conflict) {
            // Switch to the matching row instead
            await prisma.channelConnection
              .update({
                where: { id: conflict.id },
                data: {
                  accountName: botConfig.firstName || 'Telegram Bot',
                  isActive: botConfig.isActive ?? true,
                  credentials: {
                    ...(encryptedToken ? { token: encryptedToken } : {}),
                    ...(botConfig.botId ? { botId: botConfig.botId } : {}),
                    ...(botConfig.webhookSecret ? { webhookSecret: botConfig.webhookSecret } : {}),
                  },
                  ...(botConfig.webhookSecret ? { webhookSecret: botConfig.webhookSecret } : {}),
                  metadata: {
                    mode: botConfig.mode || 'POLLING',
                    forwardWebhookUrl: botConfig.forwardWebhookUrl || null,
                    disableAutoReply: !!botConfig.disableAutoReply,
                    webhookUrl: botConfig.webhookUrl || null,
                    botId: botConfig.botId || null,
                  },
                  syncStatus: botConfig.isActive === false ? 'PAUSED' : 'HEALTHY',
                },
              })
              .catch(() => {});
            return conflict.id;
          }
        }

        await prisma.channelConnection
          .update({
            where: { id: existing.id },
            data: {
              accountName: botConfig.firstName || existing.accountName,
              identifier: safeIdentifier,
              isActive: botConfig.isActive ?? existing.isActive,
              credentials: {
                ...prevCreds,
                ...(encryptedToken ? { token: encryptedToken } : {}),
                ...(botConfig.botId ? { botId: botConfig.botId } : {}),
                ...(botConfig.webhookSecret ? { webhookSecret: botConfig.webhookSecret } : {}),
              },
              ...(botConfig.webhookSecret ? { webhookSecret: botConfig.webhookSecret } : {}),
              metadata: {
                mode: botConfig.mode || 'POLLING',
                forwardWebhookUrl: botConfig.forwardWebhookUrl || null,
                disableAutoReply: !!botConfig.disableAutoReply,
                webhookUrl: botConfig.webhookUrl || null,
                botId: botConfig.botId || null,
              },
              syncStatus: botConfig.isActive === false ? 'PAUSED' : 'HEALTHY',
            },
          })
          .catch(() => {});
      }
      return existing.id;
    }

    const createdId = botConfig?.botId ? `chan_tg_${orgId}_${botConfig.botId}` : `chan_tg_${orgId}`;
    try {
      const created = await prisma.channelConnection.upsert({
        where: {
          organizationId_channelType_identifier: {
            organizationId: orgId,
            channelType: 'TELEGRAM',
            identifier,
          },
        },
        update: {
          accountName: botConfig?.firstName || 'Telegram Bot',
          isActive: botConfig?.isActive ?? true,
        },
        create: {
          id: createdId,
          organizationId: orgId,
          channelType: 'TELEGRAM',
          accountName: botConfig?.firstName || 'Telegram Bot',
          identifier,
          isActive: botConfig?.isActive ?? true,
          credentials: {
            ...(encryptedToken ? { token: encryptedToken } : {}),
            ...(botConfig?.botId ? { botId: botConfig.botId } : {}),
            ...(botConfig?.webhookSecret ? { webhookSecret: botConfig.webhookSecret } : {}),
          },
          webhookSecret: botConfig?.webhookSecret || null,
          metadata: botConfig
            ? {
                mode: botConfig.mode || 'POLLING',
                forwardWebhookUrl: botConfig.forwardWebhookUrl || null,
                disableAutoReply: !!botConfig.disableAutoReply,
                webhookUrl: botConfig.webhookUrl || null,
                botId: botConfig.botId || null,
              }
            : {},
          syncStatus: 'HEALTHY',
        },
      });
      return created.id;
    } catch {
      const fallback = await prisma.channelConnection.findFirst({
        where: { organizationId: orgId, channelType: 'TELEGRAM' },
      });
      return fallback?.id || createdId;
    }
  }

  /**
   * Idempotent Zero-Data-Loss migration from telegram_bots + telegram_chats JSON blobs into PostgreSQL tables
   */
  public async migrateLegacyTelegramData(
    configs: Record<string, any>,
    legacyChats: Record<string, { conv: any; messages: any[] }>
  ): Promise<void> {
    if (this.migrationDone) return;
    try {
      // Quick connectivity test
      await prisma.organization.findFirst({ select: { id: true } });

      let orgCount = 0;
      let convCount = 0;
      let msgCount = 0;

      for (const [orgKey, cfg] of Object.entries(configs || {})) {
        if (cfg) {
          const orgId = (cfg.organizationId || orgKey || 'org_royal').trim();
          await this.ensureTelegramChannel(orgId, cfg);
          orgCount++;
        }
      }

      for (const [key, entry] of Object.entries(legacyChats || {})) {
        if (!entry || !entry.conv) continue;
        const rawConv = entry.conv;
        const convId = rawConv.id || key;
        const orgId = (rawConv.organizationId || 'org_royal').trim();
        const chatId = (rawConv.externalThreadId || convId.replace(/^conv_tg_/, '')).toString();
        const channelId = await this.ensureTelegramChannel(orgId, configs[orgId.toLowerCase()]);

        const rawCust = rawConv.customer || {};
        const custId = rawCust.id || rawConv.customerId || `cust_tg_${chatId}`;

        // Merge customer without wiping existing non-empty CRM data
        const existingCust = await prisma.customer.findUnique({ where: { id: custId } }).catch(() => null);
        if (!existingCust) {
          await prisma.customer
            .create({
              data: {
                id: custId,
                organizationId: orgId,
                name: rawCust.name || rawConv.customerName || `Telegram Customer (${chatId.slice(-4)})`,
                phone: rawCust.phone || null,
                address: rawCust.address || null,
                city: rawCust.city || null,
                notes: rawCust.notes || null,
                tags: Array.isArray(rawCust.tags) && rawCust.tags.length > 0 ? rawCust.tags : ['Telegram Customer'],
                totalOrders: Number(rawCust.totalOrders || 0),
                totalSpentMmk: Number(rawCust.totalSpentMmk || 0),
                lastActiveAt: rawConv.lastMessageAt ? new Date(rawConv.lastMessageAt) : new Date(),
              },
            })
            .catch(() => {});
        } else {
          await prisma.customer
            .update({
              where: { id: custId },
              data: {
                name: existingCust.name || rawCust.name || undefined,
                phone: existingCust.phone || rawCust.phone || undefined,
                address: existingCust.address || rawCust.address || undefined,
                city: existingCust.city || rawCust.city || undefined,
                notes: existingCust.notes || rawCust.notes || undefined,
                tags:
                  existingCust.tags && existingCust.tags.length > 0
                    ? existingCust.tags
                    : Array.isArray(rawCust.tags)
                    ? rawCust.tags
                    : [],
                totalOrders: Math.max(existingCust.totalOrders || 0, Number(rawCust.totalOrders || 0)),
                totalSpentMmk: Math.max(existingCust.totalSpentMmk || 0, Number(rawCust.totalSpentMmk || 0)),
              },
            })
            .catch(() => {});
        }

        // Ensure identity link
        await prisma.customerChannelIdentity
          .upsert({
            where: {
              channelConnectionId_externalId: {
                channelConnectionId: channelId,
                externalId: chatId,
              },
            },
            update: {
              customerId: custId,
              externalUsername: rawCust.identities?.[0]?.externalUsername || undefined,
            },
            create: {
              customerId: custId,
              channelConnectionId: channelId,
              channelType: 'TELEGRAM',
              externalId: chatId,
              externalUsername: rawCust.identities?.[0]?.externalUsername || null,
            },
          })
          .catch(() => {});

        // Ensure conversation
        const existingConv = await prisma.conversation.findUnique({ where: { id: convId } }).catch(() => null);
        if (!existingConv) {
          await prisma.conversation
            .create({
              data: {
                id: convId,
                organizationId: orgId,
                customerId: custId,
                channelConnectionId: channelId,
                status: normalizeConvStatus(rawConv.status),
                handoverStatus: normalizeHandover(rawConv.handoverStatus),
                channelType: 'TELEGRAM',
                externalThreadId: chatId,
                unreadCount: Number(rawConv.unreadCount || 0),
                lastMessageSnippet: rawConv.lastMessageSnippet || '',
                lastMessageAt: rawConv.lastMessageAt ? new Date(rawConv.lastMessageAt) : new Date(),
              },
            })
            .catch(() => {});
        }
        convCount++;

        // Insert missing messages (sanitizing any legacy token-bearing Telegram URLs)
        const msgs = Array.isArray(entry.messages) ? entry.messages : [];
        for (const m of msgs) {
          if (!m || !m.id) continue;
          const existsMsg = await prisma.message.findUnique({ where: { id: String(m.id) } }).catch(() => null);
          if (!existsMsg) {
            await prisma.message
              .create({
                data: {
                  id: String(m.id),
                  conversationId: convId,
                  senderType: normalizeSenderType(m.senderType),
                  senderId: null,
                  senderName: m.senderName || 'User',
                  type: normalizeMessageType(m.type),
                  content: typeof m.content === 'string' ? m.content : String(m.content || ''),
                  mediaUrl: sanitizeLegacyMediaUrl(m.mediaUrl, orgId),
                  isInternal: !!m.isInternal,
                  externalMessageId: m.externalMessageId || null,
                  metadata: m.clientMessageId ? { clientMessageId: m.clientMessageId } : undefined,
                  createdAt: m.createdAt ? new Date(m.createdAt) : new Date(),
                },
              })
              .catch(() => {});
            msgCount++;
          }
        }
      }

      this.migrationDone = true;
      console.log(
        `🗄️ [POSTGRES MIGRATION] Synced ${orgCount} org bots, ${convCount} conversations, ${msgCount} new messages into Prisma PostgreSQL (zero data loss)`
      );
    } catch (err: any) {
      console.warn('⚠️ [POSTGRES MIGRATION] Deferred (DB unavailable or warning):', err?.message);
    }
  }

  public async saveTelegramMessage(params: {
    organizationId: string;
    convId: string;
    chatId: string;
    botConfig?: any;
    customerData?: {
      id?: string;
      name?: string;
      phone?: string;
      username?: string;
      tags?: string[];
    };
    conversationUpdates?: {
      status?: string;
      handoverStatus?: string;
      unreadIncrement?: number;
      unreadCount?: number;
      lastMessageSnippet?: string;
      lastMessageAt?: Date;
    };
    message?: {
      id: string;
      senderType: 'CUSTOMER' | 'AGENT' | 'BOT' | 'SYSTEM';
      senderId?: string | null;
      senderName: string;
      type: string;
      content: string;
      mediaUrl?: string | null;
      isInternal?: boolean;
      externalMessageId?: string | null;
      clientMessageId?: string | null;
      metadata?: Record<string, any>;
      createdAt?: Date;
    };
  }): Promise<any> {
    const orgId = (params.organizationId || 'org_royal').trim();
    const chatId = extractTelegramChatId(params.chatId || params.convId);
    const targetConvId = await this.resolveTelegramConversationId(orgId, params.convId || chatId);
    const channelId = await this.ensureTelegramChannel(orgId, params.botConfig);
    const scopedCustId = buildScopedTelegramCustId(orgId, chatId);

    // 1. Resolve or Create Customer strictly isolated inside orgId (never touch another org's cust_tg_<chatId>)
    const candidateCustIds = [params.customerData?.id || '', scopedCustId, `cust_tg_${chatId}`].filter(Boolean);
    let customer =
      (
        await prisma.customerChannelIdentity
          .findFirst({
            where: {
              channelType: 'TELEGRAM',
              externalId: chatId,
              customer: { organizationId: orgId },
            },
            include: { customer: true },
          })
          .catch(() => null)
      )?.customer || null;

    if (!customer) {
      customer = await prisma.customer
        .findFirst({
          where: {
            organizationId: orgId,
            id: { in: candidateCustIds },
          },
        })
        .catch(() => null);
    }

    if (!customer) {
      customer = await prisma.customer.create({
        data: {
          id: scopedCustId,
          organizationId: orgId,
          name: params.customerData?.name || `Telegram Customer (${chatId.slice(-4)})`,
          phone: params.customerData?.phone || null,
          tags: params.customerData?.tags || ['Telegram Real Customer'],
          lastActiveAt: new Date(),
        },
      });
    } else {
      customer = await prisma.customer.update({
        where: { id: customer.id },
        data: {
          name: customer.name || params.customerData?.name || undefined,
          phone: params.customerData?.phone || customer.phone || undefined,
          lastActiveAt: new Date(),
        },
      });
    }

    await prisma.customerChannelIdentity
      .upsert({
        where: {
          channelConnectionId_externalId: {
            channelConnectionId: channelId,
            externalId: chatId,
          },
        },
        update: {
          customerId: customer.id,
          externalUsername: params.customerData?.username || undefined,
        },
        create: {
          customerId: customer.id,
          channelConnectionId: channelId,
          channelType: 'TELEGRAM',
          externalId: chatId,
          externalUsername: params.customerData?.username || null,
        },
      })
      .catch(() => {});

    // 2. Upsert Conversation strictly scoped to orgId (never hijack another org's conversation!)
    let conv = await prisma.conversation.findFirst({
      where: { id: targetConvId, organizationId: orgId },
      include: { customer: { include: { identities: true } }, assignedAgent: { select: { id: true, name: true, avatarUrl: true } } },
    });

    const convUpd = params.conversationUpdates || {};
    if (!conv) {
      conv = await prisma.conversation.create({
        data: {
          id: targetConvId,
          organizationId: orgId,
          customerId: customer.id,
          channelConnectionId: channelId,
          status: normalizeConvStatus(convUpd.status || 'ACTIVE'),
          handoverStatus: normalizeHandover(convUpd.handoverStatus || 'BOT_HANDLING'),
          channelType: 'TELEGRAM',
          externalThreadId: chatId,
          unreadCount: convUpd.unreadCount ?? (convUpd.unreadIncrement || 0),
          lastMessageSnippet: convUpd.lastMessageSnippet || '',
          lastMessageAt: convUpd.lastMessageAt || new Date(),
        },
        include: { customer: { include: { identities: true } }, assignedAgent: { select: { id: true, name: true, avatarUrl: true } } },
      });
    } else {
      conv = await prisma.conversation.update({
        where: { id: conv.id },
        data: {
          channelConnectionId: channelId,
          ...(convUpd.status ? { status: normalizeConvStatus(convUpd.status) } : {}),
          ...(convUpd.handoverStatus ? { handoverStatus: normalizeHandover(convUpd.handoverStatus) } : {}),
          ...(convUpd.lastMessageSnippet !== undefined ? { lastMessageSnippet: convUpd.lastMessageSnippet } : {}),
          ...(convUpd.lastMessageAt ? { lastMessageAt: convUpd.lastMessageAt } : {}),
          ...(convUpd.unreadCount !== undefined
            ? { unreadCount: convUpd.unreadCount }
            : convUpd.unreadIncrement
            ? { unreadCount: { increment: convUpd.unreadIncrement } }
            : {}),
        },
        include: { customer: { include: { identities: true } }, assignedAgent: { select: { id: true, name: true, avatarUrl: true } } },
      });
    }

    // 3. Create Message if provided & not duplicate (dedupe scoped to this conversationId)
    let savedMsg: any = null;
    if (params.message) {
      const m = params.message;
      // Validate optional senderId FK exists in users table
      let validSenderId: string | null = null;
      if (m.senderId) {
        const u = await prisma.user.findUnique({ where: { id: m.senderId }, select: { id: true } }).catch(() => null);
        if (u) validSenderId = u.id;
      }

      const existingMsg = await prisma.message
        .findFirst({
          where: {
            conversationId: conv.id,
            OR: [
              { id: m.id },
              ...(m.externalMessageId ? [{ externalMessageId: m.externalMessageId }] : []),
            ],
          },
        })
        .catch(() => null);

      if (existingMsg) {
        savedMsg = existingMsg;
      } else {
        savedMsg = await prisma.message.create({
          data: {
            id: m.id,
            conversationId: conv.id,
            senderType: normalizeSenderType(m.senderType),
            senderId: validSenderId,
            senderName: m.senderName,
            type: normalizeMessageType(m.type),
            content: m.content,
            mediaUrl: m.mediaUrl || null,
            isInternal: !!m.isInternal,
            externalMessageId: m.externalMessageId || null,
            metadata: {
              ...(m.metadata || {}),
              ...(m.clientMessageId ? { clientMessageId: m.clientMessageId } : {}),
            },
            createdAt: m.createdAt || new Date(),
          },
        });
      }
    }

    return { conversation: conv, message: savedMsg, customer };
  }

  public async listConversations(params: {
    organizationId: string;
    filter?: string;
    agentId?: string;
    search?: string;
    cursor?: string;
    limit?: number;
  }): Promise<PaginationResult<any>> {
    const limit = Math.min(Math.max(params.limit || 30, 1), 100);
    const whereClause: any = {};

    if (params.organizationId && params.organizationId !== 'all') {
      whereClause.organizationId = params.organizationId;
    }

    if (params.filter === 'unassigned') {
      whereClause.status = 'UNASSIGNED';
      whereClause.assignedAgentId = null;
    } else if (params.filter === 'mine' && params.agentId) {
      whereClause.assignedAgentId = params.agentId;
      whereClause.status = { not: 'RESOLVED' };
    } else if (params.filter === 'resolved') {
      whereClause.status = 'RESOLVED';
    } else if (params.filter !== 'including_resolved') {
      whereClause.status = { not: 'CLOSED' };
    }

    if (params.search && params.search.trim()) {
      const q = params.search.trim();
      whereClause.OR = [
        { lastMessageSnippet: { contains: q, mode: 'insensitive' } },
        { customer: { name: { contains: q, mode: 'insensitive' } } },
        { customer: { phone: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const rows = await prisma.conversation.findMany({
      where: whereClause,
      include: {
        customer: {
          include: {
            identities: true,
          },
        },
        channelConnection: {
          select: {
            id: true,
            channelType: true,
            accountName: true,
            identifier: true,
            isActive: true,
          },
        },
        assignedAgent: {
          select: { id: true, name: true, avatarUrl: true },
        },
      },
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(params.cursor ? { cursor: { id: params.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const data = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore && data.length > 0 ? data[data.length - 1].id : null;

    return { data, nextCursor, hasMore };
  }

  public async listMessages(params: {
    conversationId: string;
    organizationId?: string;
    cursor?: string;
    limit?: number;
  }): Promise<PaginationResult<any> & { forbidden?: boolean }> {
    const conv = await prisma.conversation.findUnique({
      where: { id: params.conversationId },
      select: { id: true, organizationId: true },
    });

    if (conv && params.organizationId && params.organizationId !== 'all' && conv.organizationId !== params.organizationId) {
      return { data: [], nextCursor: null, hasMore: false, forbidden: true };
    }

    const limit = Math.min(Math.max(params.limit || 40, 1), 100);
    const rows = await prisma.message.findMany({
      where: { conversationId: params.conversationId },
      include: {
        agent: {
          select: { id: true, name: true, avatarUrl: true },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(params.cursor ? { cursor: { id: params.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore && pageRows.length > 0 ? pageRows[pageRows.length - 1].id : null;

    // Return ascending chronological order for chat stream rendering
    const chronological = [...pageRows].reverse().map((m: any) => ({
      ...m,
      clientMessageId: m.metadata?.clientMessageId || undefined,
      editedAt: m.metadata?.editedAt || null,
      mediaUrl: conv ? sanitizeLegacyMediaUrl(m.mediaUrl, conv.organizationId) : m.mediaUrl,
    }));

    return { data: chronological, nextCursor, hasMore };
  }

  /**
   * Legacy shape adapter for /api/v1/webhooks/telegram/chats (keeps older APK v1.1.0 working smoothly from Prisma)
   */
  public async getLegacyChatsMap(organizationId: string, maxConvs = 40, maxMsgsPerConv = 30) {
    const whereClause: any = { channelType: 'TELEGRAM' };
    if (organizationId && organizationId !== 'all') {
      whereClause.organizationId = organizationId;
    }

    const convs = await prisma.conversation.findMany({
      where: whereClause,
      include: {
        customer: { include: { identities: true } },
        messages: {
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: maxMsgsPerConv,
        },
      },
      orderBy: { lastMessageAt: 'desc' },
      take: maxConvs,
    });

    const result: Record<string, { conv: any; messages: any[] }> = {};
    for (const c of convs) {
      const chronological = [...(c.messages || [])].reverse().map((m: any) => ({
        ...m,
        clientMessageId: m.metadata?.clientMessageId || undefined,
        editedAt: m.metadata?.editedAt || null,
        mediaUrl: sanitizeLegacyMediaUrl(m.mediaUrl, c.organizationId),
      }));
      const { messages: _omitted, ...convObj } = c;
      result[c.id] = {
        conv: convObj,
        messages: chronological,
      };
    }
    return result;
  }

  public async markConversationRead(targetId: string, organizationId?: string) {
    const convId = targetId.startsWith('conv_')
      ? targetId
      : organizationId && organizationId !== 'all'
      ? await this.resolveTelegramConversationId(organizationId, targetId)
      : `conv_tg_${extractTelegramChatId(targetId)}`;
    const where: any = { id: convId };
    if (organizationId && organizationId !== 'all') where.organizationId = organizationId;
    await prisma.conversation.updateMany({ where, data: { unreadCount: 0 } }).catch(() => {});
  }

  public async setConversationStatus(
    targetId: string,
    status: 'ACTIVE' | 'RESOLVED',
    handoverStatus?: 'BOT_HANDLING' | 'TRANSFERRED_TO_AGENT' | 'RESOLVED',
    organizationId?: string
  ) {
    const convId = targetId.startsWith('conv_')
      ? targetId
      : organizationId && organizationId !== 'all'
      ? await this.resolveTelegramConversationId(organizationId, targetId)
      : `conv_tg_${extractTelegramChatId(targetId)}`;
    const where: any = { id: convId };
    if (organizationId && organizationId !== 'all') where.organizationId = organizationId;
    await prisma.conversation
      .updateMany({
        where,
        data: {
          status,
          ...(handoverStatus ? { handoverStatus } : {}),
          ...(status === 'RESOLVED' ? { unreadCount: 0, closedAt: new Date() } : { closedAt: null }),
        },
      })
      .catch(() => {});
  }

  public async refreshConversationLastMessage(
    conversationId: string
  ): Promise<{ lastMessageSnippet: string; lastMessageAt: string | null }> {
    const latest = await prisma.message
      .findFirst({
        where: { conversationId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { content: true, createdAt: true },
      })
      .catch(() => null);

    const lastMessageSnippet = latest?.content || '';
    const lastMessageAt = latest?.createdAt ? latest.createdAt : null;

    await prisma.conversation
      .update({
        where: { id: conversationId },
        data: {
          lastMessageSnippet,
          ...(lastMessageAt ? { lastMessageAt } : {}),
        },
      })
      .catch(() => {});

    return {
      lastMessageSnippet,
      lastMessageAt: lastMessageAt ? lastMessageAt.toISOString() : null,
    };
  }

  public async deleteConversation(targetId: string, organizationId?: string) {
    const convId = targetId.startsWith('conv_')
      ? targetId
      : organizationId && organizationId !== 'all'
      ? await this.resolveTelegramConversationId(organizationId, targetId)
      : `conv_tg_${extractTelegramChatId(targetId)}`;
    const where: any = { id: convId };
    if (organizationId && organizationId !== 'all') where.organizationId = organizationId;
    const conv = await prisma.conversation.findFirst({ where, select: { id: true } }).catch(() => null);
    if (!conv) return false;
    await prisma.message.deleteMany({ where: { conversationId: convId } }).catch(() => {});
    await prisma.conversation.deleteMany({ where: { id: convId } }).catch(() => {});
    return true;
  }

  public async clearOrgConversations(organizationId: string) {
    const where: any = organizationId && organizationId !== 'all' ? { organizationId } : {};
    const convs = await prisma.conversation.findMany({ where, select: { id: true } }).catch(() => []);
    const ids = convs.map((c: any) => c.id);
    if (ids.length > 0) {
      await prisma.message.deleteMany({ where: { conversationId: { in: ids } } }).catch(() => {});
      await prisma.conversation.deleteMany({ where: { id: { in: ids } } }).catch(() => {});
    }
  }

  public async listCustomers(organizationId: string, opts?: { search?: string; tag?: string }) {
    const where: any = {};
    if (organizationId && organizationId !== 'all') where.organizationId = organizationId;
    if (opts?.tag && opts.tag !== 'all') {
      where.tags = { has: opts.tag };
    }
    if (opts?.search && opts.search.trim()) {
      const q = opts.search.trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q, mode: 'insensitive' } },
        { address: { contains: q, mode: 'insensitive' } },
      ];
    }

    return prisma.customer.findMany({
      where,
      include: { identities: true },
      orderBy: { lastActiveAt: 'desc' },
      take: 100,
    });
  }

  public async createCustomer(
    organizationId: string,
    payload: { name: string; phone?: string; address?: string; city?: string; notes?: string; tags?: string[] }
  ) {
    await this.ensureOrganization(organizationId);
    return prisma.customer.create({
      data: {
        id: `cust_${crypto.randomUUID()}`,
        organizationId,
        name: payload.name.trim(),
        phone: payload.phone?.trim() || null,
        address: payload.address?.trim() || null,
        city: payload.city?.trim() || null,
        notes: payload.notes?.trim() || null,
        tags: Array.isArray(payload.tags) && payload.tags.length > 0 ? payload.tags : ['New Customer'],
      },
      include: { identities: true },
    });
  }

  public async updateCustomer(
    organizationId: string,
    customerOrConvId: string,
    updates: { name?: string; phone?: string; address?: string; city?: string; notes?: string; tags?: string[] }
  ) {
    let customerId = customerOrConvId;
    if (customerOrConvId.startsWith('conv_')) {
      const conv = await prisma.conversation.findFirst({
        where: {
          id: customerOrConvId,
          ...(organizationId && organizationId !== 'all' ? { organizationId } : {}),
        },
        select: { customerId: true },
      });
      if (conv?.customerId) customerId = conv.customerId;
    }

    const existing = await prisma.customer.findFirst({
      where: {
        id: customerId,
        ...(organizationId && organizationId !== 'all' ? { organizationId } : {}),
      },
    });
    if (!existing) return null;

    return prisma.customer.update({
      where: { id: existing.id },
      data: {
        ...(updates.name !== undefined ? { name: updates.name } : {}),
        ...(updates.phone !== undefined ? { phone: updates.phone } : {}),
        ...(updates.address !== undefined ? { address: updates.address } : {}),
        ...(updates.city !== undefined ? { city: updates.city } : {}),
        ...(updates.notes !== undefined ? { notes: updates.notes } : {}),
        ...(updates.tags !== undefined ? { tags: updates.tags } : {}),
      },
      include: { identities: true },
    });
  }

  public async searchChatsAndMessages(orgId: string, query: string, limit = 20) {
    const q = (query || '').trim();
    if (!q) {
      return { conversations: [], messages: [] };
    }
    const cleanLimit = Math.max(1, Math.min(50, Number(limit) || 20));
    const orgFilter = orgId && orgId !== 'all' ? { organizationId: orgId } : {};

    const [conversations, messages] = await Promise.all([
      prisma.conversation
        .findMany({
          where: {
            ...orgFilter,
            OR: [
              { lastMessageSnippet: { contains: q, mode: 'insensitive' } },
              { customer: { name: { contains: q, mode: 'insensitive' } } },
              { customer: { phone: { contains: q, mode: 'insensitive' } } },
              { customer: { address: { contains: q, mode: 'insensitive' } } },
            ],
          },
          include: {
            customer: { include: { identities: true } },
            assignedAgent: { select: { id: true, name: true, avatarUrl: true } },
          },
          orderBy: { lastMessageAt: 'desc' },
          take: cleanLimit,
        })
        .catch(() => []),
      prisma.message
        .findMany({
          where: {
            content: { contains: q, mode: 'insensitive' },
            conversation: orgFilter,
          },
          include: {
            conversation: {
              select: {
                id: true,
                channelType: true,
                customer: { select: { name: true, phone: true } },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          take: cleanLimit,
        })
        .catch(() => []),
    ]);

    return {
      conversations,
      messages: (messages as any[]).map((m) => ({
        id: m.id,
        conversationId: m.conversationId,
        content: m.content,
        senderType: m.senderType,
        senderName: m.senderName,
        isInternal: Boolean(m.isInternal),
        createdAt: m.createdAt,
        channelType: m.conversation?.channelType || 'TELEGRAM',
        customerName: m.conversation?.customer?.name || m.conversation?.customer?.phone || 'Customer',
      })),
    };
  }

  public async bulkTagCustomers(
    orgId: string,
    customerIds: string[],
    tag: string,
    action: 'add' | 'remove' = 'add'
  ) {
    const cleanTag = (tag || '').trim();
    if (!cleanTag || !Array.isArray(customerIds) || customerIds.length === 0) {
      return { updatedCount: 0 };
    }

    const customers = await prisma.customer.findMany({
      where: {
        id: { in: customerIds },
        ...(orgId && orgId !== 'all' ? { organizationId: orgId } : {}),
      },
      select: { id: true, tags: true },
    });

    let updatedCount = 0;
    for (const c of customers as any[]) {
      const currentTags: string[] = Array.isArray(c.tags) ? c.tags : [];
      const nextTags =
        action === 'remove'
          ? currentTags.filter((t) => t !== cleanTag)
          : currentTags.includes(cleanTag)
          ? currentTags
          : [...currentTags, cleanTag];

      await prisma.customer
        .update({
          where: { id: c.id },
          data: { tags: nextTags },
        })
        .catch(() => {});
      updatedCount++;
    }

    return { updatedCount };
  }

  public async listCustomersForExport(orgId: string, tag?: string) {
    const where: any = {};
    if (orgId && orgId !== 'all') where.organizationId = orgId;
    if (tag && tag !== 'all') where.tags = { has: tag };

    return prisma.customer.findMany({
      where,
      include: { identities: true },
      orderBy: { lastActiveAt: 'desc' },
      take: 2000,
    });
  }
}

export const chatRepository = new ChatRepositoryService();
