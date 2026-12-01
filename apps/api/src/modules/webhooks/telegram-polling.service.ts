import fs from 'fs';
import path from 'path';
import https from 'node:https';
import crypto from 'crypto';
import { Server as SocketIOServer } from 'socket.io';
import { prisma } from '@chatechat/database';
import { PersistentStore } from '../common/persistent-store.service';
import { decryptSecret, encryptSecret } from '../common/crypto.service';
import {
  buildScopedTelegramCustId,
  chatRepository,
  extractTelegramChatId,
} from '../chat/chat-repository.service';
import { MediaService, inferMessageTypeFromMime } from '../media/media.service';
import { PushService } from '../push/push.service';
import { GeminiService } from '../ai/gemini.service';
import { RoutingService } from '../chat/routing.service';

export function extractTelegramNumericMessageId(
  externalMessageId?: string | null,
  fallbackMsgId?: string
): number | null {
  const ext = String(externalMessageId || '').trim();
  if (ext) {
    const scopedMatch = ext.match(/:(\d+)$/);
    if (scopedMatch) return Number(scopedMatch[1]);
    if (/^\d+$/.test(ext)) return Number(ext);
  }
  const msgId = String(fallbackMsgId || '').trim();
  if (msgId) {
    const idMatch = msgId.match(/^(?:msg_agent|msg_tg|msg_media)_(?:.*_)?(\d+)$/);
    if (idMatch) return Number(idMatch[1]);
  }
  return null;
}

export async function telegramFetch(url: string, options: any = {}): Promise<any> {
  const fetchOptions = { ...options };
  if (fetchOptions.body && typeof fetchOptions.body !== 'string' && !(fetchOptions.body instanceof FormData)) {
    fetchOptions.body = JSON.stringify(fetchOptions.body);
  }
  if (!fetchOptions.headers) {
    fetchOptions.headers = {};
  }
  if (fetchOptions.body && !fetchOptions.headers['Content-Type']) {
    fetchOptions.headers['Content-Type'] = 'application/json';
  }

  try {
    const res = await fetch(url, fetchOptions);
    const data = await res.json();
    return data;
  } catch (err: any) {
    console.warn(`⚠️ [TELEGRAM FETCH FALLBACK] Global fetch failed (${err.message}). Trying node:https IPv4...`);
    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(url);
      const reqOptions: https.RequestOptions = {
        hostname: parsedUrl.hostname,
        port: 443,
        path: parsedUrl.pathname + parsedUrl.search,
        method: fetchOptions.method || 'GET',
        headers: fetchOptions.headers || {},
        family: 4, // Force IPv4 to prevent IPv6 unreachable errors on cloud containers
        timeout: 25000,
      };

      const req = https.request(reqOptions, (res) => {
        let rawData = '';
        res.on('data', (chunk) => { rawData += chunk; });
        res.on('end', () => {
          try {
            resolve(JSON.parse(rawData));
          } catch (pe) {
            reject(new Error(`Failed to parse Telegram response: ${rawData}`));
          }
        });
      });

      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Telegram request timed out (25s)'));
      });

      req.on('error', (e) => reject(e));

      if (fetchOptions.body) {
        req.write(fetchOptions.body);
      }
      req.end();
    });
  }
}

export interface TelegramBotConfig {
  token: string;
  botId: string;
  username: string;
  firstName: string;
  organizationId: string;
  isActive: boolean;
  lastOffset: number;
  forwardWebhookUrl?: string;
  disableAutoReply?: boolean;
  mode?: 'POLLING' | 'WEBHOOK_RELAY';
  webhookUrl?: string;
  webhookSecret?: string;
  agentIdleTimeoutMinutes?: number;
  assignAllAgents?: boolean;
}

const DATA_DIR = path.resolve(__dirname, '../../../data');
const CONFIG_FILE = path.join(DATA_DIR, 'telegram-bot.json');
const CHATS_FILE = path.join(DATA_DIR, 'telegram-chats.json');

class TelegramPollingService {
  private config: TelegramBotConfig | null = null;
  private configs: Record<string, TelegramBotConfig> = {};
  private isRunning: boolean = false;
  private io: SocketIOServer | null = null;
  private pollAbortController: AbortController | null = null;
  private pollingLoops = new Map<string, { isRunning: boolean; abortController: AbortController | null; errorCount: number }>();
  private pollingErrorCount: number = 0;
  private lastMessageTimestamp: string | null = null;
  private idleCheckerTimer: NodeJS.Timeout | null = null;
  private sentClientMessageIds = new Map<string, number>();
  private processedUpdateKeys = new Map<string, number>();
  private lastAutoReplyPerChat = new Map<string, number>();
  private dbReadyPromise: Promise<void>;
  private configsRestoredFromDb = false;
  private chatsRestoredFromDb = false;

  private isUpdateProcessed(key: string): boolean {
    const now = Date.now();
    if (this.processedUpdateKeys.size > 2000) {
      const cutoff = now - 300000; // 5 mins TTL
      for (const [k, v] of this.processedUpdateKeys) {
        if (v < cutoff) this.processedUpdateKeys.delete(k);
      }
    }
    const lastTime = this.processedUpdateKeys.get(key);
    if (lastTime && now - lastTime < 180000) { // 3 mins dedupe window
      return true;
    }
    this.processedUpdateKeys.set(key, now);
    return false;
  }

  constructor() {
    this.loadLocalConfig();
    this.dbReadyPromise = (async () => {
      await this.restoreConfigsFromDb();
      const legacyChats = await this.restoreChatsFromDb();
      await chatRepository.migrateLegacyTelegramData(this.configs, legacyChats);
    })().catch(() => {});
    this.startIdleHandbackChecker();
  }

  private mergeCustomerData(existingCust: any = {}, incomingCust: any = {}) {
    return {
      ...existingCust,
      ...incomingCust,
      name: incomingCust.name || existingCust.name,
      phone: incomingCust.phone || existingCust.phone || '',
      address: incomingCust.address || existingCust.address || '',
      city: incomingCust.city || existingCust.city || '',
      notes: incomingCust.notes || existingCust.notes || '',
      tags: (existingCust.tags && existingCust.tags.length > 0) ? existingCust.tags : (incomingCust.tags || ['Telegram Customer']),
      totalOrders: Math.max(existingCust.totalOrders || 0, incomingCust.totalOrders || 0),
      totalSpentMmk: Math.max(existingCust.totalSpentMmk || 0, incomingCust.totalSpentMmk || 0),
      identities: (incomingCust.identities && incomingCust.identities.length > 0) ? incomingCust.identities : (existingCust.identities || []),
    };
  }

  private async restoreChatsFromDb(): Promise<Record<string, any>> {
    let merged: Record<string, any> = {};
    try {
      const dbChats = await PersistentStore.get<Record<string, any>>('telegram_chats');
      let localChats: Record<string, any> = {};
      if (fs.existsSync(CHATS_FILE)) {
        try { localChats = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8')); } catch {}
      }

      if (dbChats && Object.keys(dbChats).length > 0) {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        // Merge Supabase chats with local chats to preserve all history & customer CRM fields across updates
        merged = { ...dbChats };
        for (const [k, v] of Object.entries(localChats)) {
          if (!merged[k]) {
            merged[k] = v;
          } else {
            const existingMsgs = merged[k].messages || [];
            const newMsgs = v.messages || [];
            const msgMap = new Map();
            for (const m of existingMsgs) msgMap.set(m.id, m);
            for (const m of newMsgs) msgMap.set(m.id, m);
            const mergedCustomer = this.mergeCustomerData(merged[k].conv?.customer, v.conv?.customer);
            merged[k] = {
              conv: { ...merged[k].conv, ...v.conv, customer: mergedCustomer },
              messages: Array.from(msgMap.values()).sort(
                (a: any, b: any) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
              )
            };
          }
        }
        fs.writeFileSync(CHATS_FILE, JSON.stringify(merged, null, 2), 'utf-8');
        console.log(`🌐 [PERSISTENCE] Restored & merged ${Object.keys(merged).length} Telegram chats from Supabase persistent store`);
      } else {
        merged = localChats;
      }
    } catch (e: any) {
      console.warn('⚠️ [PERSISTENCE] Telegram chats restore warning:', e?.message);
    } finally {
      this.chatsRestoredFromDb = true;
    }
    return merged;
  }

  /**
   * 3-Minute Agent Inactivity Auto-Handback background checker
   */
  public startIdleHandbackChecker() {
    if (this.idleCheckerTimer) return;
    this.idleCheckerTimer = setInterval(async () => {
      try {
        const now = Date.now();
        const timeoutMs = (this.config?.agentIdleTimeoutMinutes || 3) * 60 * 1000;

        try {
          const activeConvs = await prisma.conversation.findMany({
            where: { channelType: 'TELEGRAM', handoverStatus: 'TRANSFERRED_TO_AGENT' },
            select: { id: true, externalThreadId: true, organizationId: true },
          });
          if (Array.isArray(activeConvs)) {
            for (const conv of activeConvs) {
              const lastAgentMsg = await prisma.message
                .findFirst({
                  where: { conversationId: conv.id, senderType: 'AGENT' },
                  orderBy: { createdAt: 'desc' },
                  select: { createdAt: true },
                })
                .catch(() => null);
              if (lastAgentMsg?.createdAt && now - new Date(lastAgentMsg.createdAt).getTime() >= timeoutMs) {
                const chatId = extractTelegramChatId(conv.externalThreadId || conv.id);
                console.log(`⏰ [AUTO-HANDBACK BACKGROUND] Conversation ${conv.id} idle for > ${timeoutMs / 60000} mins. Returning to BOT_HANDLING.`);
                await this.setHandoverStatus(chatId, 'BOT_HANDLING', undefined, true, conv.organizationId);
              }
            }
            return;
          }
        } catch {}

        if (!fs.existsSync(CHATS_FILE)) return;
        const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));

        for (const [convId, data] of Object.entries<any>(history)) {
          const conv = data?.conv;
          if (conv && conv.handoverStatus === 'TRANSFERRED_TO_AGENT') {
            const lastTime = conv.lastAgentMessageAt ? new Date(conv.lastAgentMessageAt).getTime() : 0;
            if (lastTime > 0 && (now - lastTime) >= timeoutMs) {
              const chatId = extractTelegramChatId(conv.externalThreadId || convId);
              console.log(`⏰ [AUTO-HANDBACK BACKGROUND] Conversation ${convId} (Chat ${chatId}) idle for > ${timeoutMs / 60000} mins. Returning to BOT_HANDLING.`);
              await this.setHandoverStatus(chatId, 'BOT_HANDLING', undefined, true, conv.organizationId);
            }
          }
        }
      } catch {
        // silent catch
      }
    }, 20000);
  }

  private normalizeConfigTokens(rawCfg: any): TelegramBotConfig {
    return {
      ...rawCfg,
      token: rawCfg?.token ? decryptSecret(String(rawCfg.token)) : '',
    };
  }

  private serializeConfigsEncrypted(): Record<string, TelegramBotConfig> {
    const out: Record<string, TelegramBotConfig> = {};
    for (const [orgKey, cfg] of Object.entries(this.configs)) {
      if (!cfg) continue;
      out[orgKey] = {
        ...cfg,
        token: cfg.token ? encryptSecret(decryptSecret(cfg.token)) : '',
      };
    }
    return out;
  }

  private loadLocalConfig() {
    try {
      if (fs.existsSync(CONFIG_FILE)) {
        const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed.token) {
          const org = (parsed.organizationId || 'org_royal').toLowerCase();
          const norm = this.normalizeConfigTokens(parsed);
          this.configs[org] = norm;
          this.config = norm;
        } else if (typeof parsed === 'object') {
          for (const [k, v] of Object.entries(parsed)) {
            if (v && typeof v === 'object') {
              this.configs[k.toLowerCase().trim()] = this.normalizeConfigTokens(v);
            }
          }
          this.config = Object.values(this.configs)[0] || null;
        }
      }
    } catch (e) {
      console.warn('⚠️ Could not load telegram-bot.json:', e);
    }
  }

  private async restoreConfigsFromDb() {
    try {
      const dbConfigs = await PersistentStore.get<Record<string, TelegramBotConfig>>('telegram_bots');
      if (dbConfigs && typeof dbConfigs === 'object') {
        let changed = false;
        for (const [org, cfg] of Object.entries(dbConfigs)) {
          if (cfg && cfg.token) {
            const normKey = org.toLowerCase().trim();
            const decryptedCfg = this.normalizeConfigTokens(cfg);
            this.configs[normKey] = {
              ...this.configs[normKey],
              ...decryptedCfg,
              lastOffset: Math.max(this.configs[normKey]?.lastOffset || 0, decryptedCfg.lastOffset || 0),
            };
            changed = true;
          }
        }
        if (changed) {
          if (!this.config) {
            this.config = Object.values(this.configs)[0] || null;
          } else {
            const currKey = (this.config.organizationId || 'org_royal').toLowerCase().trim();
            if (this.configs[currKey]) this.config = this.configs[currKey];
          }
          this.saveConfig(false);
          console.log(`🌐 [PERSISTENCE] Restored ${Object.keys(this.configs).length} Telegram bots from Supabase persistent store`);
        }
      }
    } catch (e: any) {
      console.warn('⚠️ [PERSISTENCE] Telegram bots restore warning:', e?.message);
    } finally {
      this.configsRestoredFromDb = true;
    }
  }

  private saveConfig(syncDb = true, forceSync = false) {
    const encryptedConfigs = (() => {
      if (this.config) {
        const orgKey = (this.config.organizationId || 'org_royal').toLowerCase().trim();
        this.configs[orgKey] = { ...this.config };
      }
      return this.serializeConfigsEncrypted();
    })();

    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(encryptedConfigs, null, 2), 'utf-8');
    } catch (e) {
      console.error('❌ Failed to save telegram config:', e);
    }
    if (syncDb && (this.configsRestoredFromDb || forceSync)) {
      PersistentStore.set('telegram_bots', encryptedConfigs).catch(() => {});
    }
  }

  public async waitUntilReady(): Promise<void> {
    await this.dbReadyPromise;
  }

  public getBotConfigForOrg(organizationId?: string): TelegramBotConfig | null {
    if (organizationId) {
      const orgKey = organizationId.toLowerCase().trim();
      if (this.configs[orgKey]) return this.configs[orgKey];
      if (this.config?.organizationId?.toLowerCase().trim() === orgKey) return this.config;
      return null;
    }
    return this.config || Object.values(this.configs)[0] || null;
  }

  public getBotConfigByBotId(botIdOrUsername: string): TelegramBotConfig | null {
    const clean = String(botIdOrUsername || '').replace(/^chan_tg_/, '').replace(/^@/, '').trim();
    if (!clean) return null;
    const lower = clean.toLowerCase();
    for (const cfg of Object.values(this.configs)) {
      if (!cfg) continue;
      if (cfg.botId === clean || cfg.username?.toLowerCase() === lower) {
        return cfg;
      }
    }
    if (this.config && (this.config.botId === clean || this.config.username?.toLowerCase() === lower)) {
      return this.config;
    }
    return null;
  }

  public getBotConfigByToken(rawToken: string): TelegramBotConfig | null {
    const clean = String(rawToken || '').trim().replace(/^bot/i, '');
    if (!clean) return null;
    const prefixBotId = clean.split(':')[0];
    for (const cfg of Object.values(this.configs)) {
      if (!cfg) continue;
      if (cfg.token === clean || (prefixBotId && cfg.botId === prefixBotId)) {
        return cfg;
      }
    }
    if (this.config && (this.config.token === clean || (prefixBotId && this.config.botId === prefixBotId))) {
      return this.config;
    }
    return null;
  }

  public async resolveOrgForExternalCallback(
    chatId: string,
    opts?: { organizationId?: string; botId?: string; botToken?: string }
  ): Promise<{ orgId: string; botCfg: TelegramBotConfig | null }> {
    await this.dbReadyPromise;
    const cleanChat = extractTelegramChatId(chatId);

    if (opts?.organizationId) {
      return {
        orgId: opts.organizationId.trim(),
        botCfg: this.getBotConfigForOrg(opts.organizationId),
      };
    }

    if (opts?.botToken) {
      const byToken = this.getBotConfigByToken(opts.botToken);
      if (byToken) {
        return { orgId: byToken.organizationId, botCfg: byToken };
      }
    }

    if (opts?.botId) {
      const byId = this.getBotConfigByBotId(opts.botId);
      if (byId) {
        return { orgId: byId.organizationId, botCfg: byId };
      }
    }

    const activeConfigs = Object.values(this.configs).filter((c) => c && c.token && c.isActive !== false);
    if (activeConfigs.length > 0 && cleanChat) {
      const activeOrgIds = activeConfigs.map((c) => c.organizationId);
      const matchingConv = await prisma.conversation
        .findFirst({
          where: {
            channelType: 'TELEGRAM',
            externalThreadId: cleanChat,
            organizationId: { in: activeOrgIds },
          },
          orderBy: { lastMessageAt: 'desc' },
          select: { organizationId: true },
        })
        .catch(() => null);
      if (matchingConv?.organizationId) {
        return {
          orgId: matchingConv.organizationId,
          botCfg: this.getBotConfigForOrg(matchingConv.organizationId),
        };
      }
    }

    if (activeConfigs.length === 1) {
      return {
        orgId: activeConfigs[0].organizationId,
        botCfg: activeConfigs[0],
      };
    }

    if (cleanChat) {
      const latestConv = await prisma.conversation
        .findFirst({
          where: { channelType: 'TELEGRAM', externalThreadId: cleanChat },
          orderBy: { lastMessageAt: 'desc' },
          select: { organizationId: true },
        })
        .catch(() => null);
      if (latestConv?.organizationId) {
        return {
          orgId: latestConv.organizationId,
          botCfg: this.getBotConfigForOrg(latestConv.organizationId),
        };
      }
    }

    const fallbackOrg = this.config?.organizationId || activeConfigs[0]?.organizationId || 'org_royal';
    return { orgId: fallbackOrg, botCfg: this.getBotConfigForOrg(fallbackOrg) };
  }

  public getStatus(organizationId?: string) {
    const queryOrg = (organizationId || 'org_royal').toLowerCase().trim();
    const targetConfig = queryOrg === 'all'
      ? (this.config || Object.values(this.configs)[0] || null)
      : (this.configs[queryOrg] || (this.config?.organizationId?.toLowerCase() === queryOrg ? this.config : null));

    const isThisOrg = queryOrg === 'all' || (targetConfig && targetConfig.organizationId?.toLowerCase() === queryOrg);
    const isBotActive = isThisOrg && !!targetConfig?.isActive;
    const orgLoopRunning = queryOrg === 'all'
      ? (this.isRunning || Array.from(this.pollingLoops.values()).some((l) => l.isRunning))
      : !!this.pollingLoops.get(queryOrg)?.isRunning;

    return {
      isRunning: (orgLoopRunning || this.isRunning) && isBotActive,
      botUsername: isThisOrg && targetConfig?.username ? `@${targetConfig.username}` : null,
      botName: isThisOrg ? (targetConfig?.firstName || null) : null,
      botId: isThisOrg ? (targetConfig?.botId || null) : null,
      isActive: isBotActive,
      lastMessageTimestamp: isThisOrg ? this.lastMessageTimestamp : null,
      lastOffset: isThisOrg ? (targetConfig?.lastOffset || 0) : 0,
      organizationId: targetConfig?.organizationId || queryOrg,
      forwardWebhookUrl: isThisOrg ? (targetConfig?.forwardWebhookUrl || null) : null,
      disableAutoReply: isThisOrg ? !!targetConfig?.disableAutoReply : false,
      mode: isThisOrg ? (targetConfig?.mode || 'POLLING') : 'POLLING',
      webhookUrl: isThisOrg ? (targetConfig?.webhookUrl || `https://chatechat.onrender.com/api/v1/webhooks/telegram/${targetConfig?.botId || 'bot'}`) : null,
    };
  }

  public getSavedToken(organizationId?: string): string | null {
    if (organizationId) {
      const orgKey = organizationId.toLowerCase().trim();
      if (this.configs[orgKey]?.token) return this.configs[orgKey].token;
    }
    return this.config?.token || null;
  }

  /**
   * Start polling or Webhook Relay for a specific Telegram Bot Token
   */
  public async start(
    token: string,
    organizationId = 'org_royal',
    io?: SocketIOServer,
    options?: {
      forwardWebhookUrl?: string;
      disableAutoReply?: boolean;
      mode?: 'POLLING' | 'WEBHOOK_RELAY' | 'STANDALONE';
      assignAllAgents?: boolean;
    }
  ): Promise<{ success: boolean; botUsername?: string; botId?: string; error?: string; webhookUrl?: string; mode?: string }> {
    if (io) this.io = io;
    await this.dbReadyPromise;
    const cleanToken = token.trim().replace(/^["']|["']$/g, '').trim();
    const orgKey = (organizationId || 'org_royal').toLowerCase().trim();

    try {
      // 1. Validate token with getMe
      console.log(`🤖 [TELEGRAM] Verifying Bot Token for ${orgKey} with Telegram API...`);
      const meData = await telegramFetch(`https://api.telegram.org/bot${cleanToken}/getMe`);

      if (!meData || !meData.ok || !meData.result) {
        return {
          success: false,
          error: meData?.description || 'Telegram Bot Token မှားယွင်းနေပါသည်။ Token မှန်ကန်ကြောင်း ပြန်စစ်ပါ',
        };
      }

      const bot = meData.result;
      console.log(`✅ [TELEGRAM] Bot Verified: @${bot.username} (${bot.first_name}) for ${orgKey}`);

      const rawMode = String(options?.mode || '').toUpperCase().trim();
      const trimmedForwardUrl = options?.forwardWebhookUrl?.trim() || '';
      const effectiveMode: 'POLLING' | 'WEBHOOK_RELAY' =
        rawMode === 'WEBHOOK_RELAY' || (rawMode !== 'POLLING' && rawMode !== 'STANDALONE' && !!trimmedForwardUrl)
          ? 'WEBHOOK_RELAY'
          : 'POLLING';

      if (effectiveMode === 'WEBHOOK_RELAY' && trimmedForwardUrl) {
        if (!/^https?:\/\/.+/i.test(trimmedForwardUrl)) {
          return {
            success: false,
            error: 'Forward Webhook URL သည် http:// သို့မဟုတ် https:// ဖြင့် စတင်ရပါမည်',
          };
        }
        if (trimmedForwardUrl.includes('chatechat.onrender.com/api/v1/webhooks/telegram/')) {
          return {
            success: false,
            error: 'ChateChat Webhook URL ကိုပဲ ပြန်ညွှန်း၍ မရပါ (သင့် Python/AI Server URL ကိုသာ ထည့်သွင်းပါ)',
          };
        }
      }

      const webhookUrl = `https://chatechat.onrender.com/api/v1/webhooks/telegram/${bot.id}`;

      // Stop only any previously running polling loop for THIS organization
      this.stopLoopForOrg(orgKey);

      const webhookSecret = this.configs[orgKey]?.webhookSecret || crypto.randomBytes(24).toString('hex');

      const newBotConfig: TelegramBotConfig = {
        token: cleanToken,
        botId: bot.id.toString(),
        username: bot.username || `bot_${bot.id}`,
        firstName: bot.first_name || 'Telegram Bot',
        organizationId,
        isActive: true,
        lastOffset: this.configs[orgKey]?.lastOffset || 0,
        forwardWebhookUrl: effectiveMode === 'POLLING' ? undefined : (trimmedForwardUrl || undefined),
        disableAutoReply: effectiveMode === 'POLLING' ? false : (options?.disableAutoReply ?? true),
        mode: effectiveMode,
        webhookUrl,
        webhookSecret,
        assignAllAgents: options?.assignAllAgents ?? true,
      };

      this.config = newBotConfig;
      this.configs[orgKey] = { ...newBotConfig };
      this.configsRestoredFromDb = true;
      this.saveConfig(true, true);

      if (effectiveMode === 'WEBHOOK_RELAY') {
        // Register ChateChat Webhook on Telegram with secret_token via POST JSON
        console.log(`🌐 [TELEGRAM RELAY] Registering Telegram Webhook to ChateChat: ${webhookUrl}`);
        const setHookData = await telegramFetch(`https://api.telegram.org/bot${cleanToken}/setWebhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            url: webhookUrl,
            secret_token: webhookSecret,
            allowed_updates: ['message', 'edited_message', 'callback_query'],
            drop_pending_updates: false,
          },
        });
        console.log(`📡 [TELEGRAM RELAY] Webhook set result:`, setHookData);

        if (!setHookData?.ok) {
          throw new Error(`Failed to set Telegram Webhook: ${setHookData?.description || 'Unknown error'}`);
        }
      } else {
        // Mode is POLLING: Delete any existing webhook so Telegram allows getUpdates long polling
        try {
          console.log(`🔄 [TELEGRAM] Deleting any existing webhook to enable 24/7 Long Polling for ${orgKey}...`);
          const delData = await telegramFetch(`https://api.telegram.org/bot${cleanToken}/deleteWebhook?drop_pending_updates=false`);
          console.log(`📡 [TELEGRAM] Webhook status reset:`, delData?.ok ? 'Ready for Long Polling' : delData?.description);
        } catch (delErr) {
          console.warn('⚠️ [TELEGRAM] deleteWebhook call warning:', delErr);
        }

        // Start dedicated per-org polling loop
        this.isRunning = true;
        this.startPollingLoopForOrg(orgKey);
      }

      if (prisma && typeof prisma.channelConnection?.upsert === 'function') {
        const orgId = organizationId || 'org_royal';
        const identifier = bot.username || bot.id.toString();
        await chatRepository.ensureOrganization(orgId).catch(() => {});
        const encryptedToken = encryptSecret(cleanToken);
        const metadataPayload = {
          mode: effectiveMode,
          forwardWebhookUrl: newBotConfig.forwardWebhookUrl || null,
          disableAutoReply: !!newBotConfig.disableAutoReply,
          webhookUrl,
          botId: bot.id.toString(),
        };

        await prisma.channelConnection
          .updateMany({
            where: {
              organizationId: orgId,
              channelType: 'TELEGRAM',
              NOT: { identifier },
            },
            data: { isActive: false, syncStatus: 'DISCONNECTED' },
          })
          .catch(() => {});

        prisma.channelConnection.upsert({
          where: {
            organizationId_channelType_identifier: {
              organizationId: orgId,
              channelType: 'TELEGRAM',
              identifier,
            }
          },
          update: {
            accountName: bot.first_name || 'Telegram Bot',
            isActive: true,
            credentials: { token: encryptedToken, botId: bot.id.toString(), webhookSecret },
            webhookSecret,
            metadata: metadataPayload,
            syncStatus: 'HEALTHY',
          },
          create: {
            organizationId: orgId,
            channelType: 'TELEGRAM',
            accountName: bot.first_name || 'Telegram Bot',
            identifier,
            isActive: true,
            credentials: { token: encryptedToken, botId: bot.id.toString(), webhookSecret },
            webhookSecret,
            metadata: metadataPayload,
            syncStatus: 'HEALTHY',
          }
        }).catch((e: any) => console.warn('⚠️ [PERSISTENCE] Prisma channel_connection sync warning:', e?.message));
      }

      return {
        success: true,
        botUsername: `@${bot.username}`,
        botId: bot.id.toString(),
        webhookUrl,
        mode: effectiveMode,
      };
    } catch (err: any) {
      console.error('❌ [TELEGRAM] Failed to start connection:', err.message);
      return {
        success: false,
        error: err.message || 'Telegram Bot ချိတ်ဆက်မှု မအောင်မြင်ပါ',
      };
    }
  }

  private stopLoopForOrg(orgKey: string) {
    const loop = this.pollingLoops.get(orgKey);
    if (loop) {
      loop.isRunning = false;
      if (loop.abortController) {
        try { loop.abortController.abort(); } catch {}
        loop.abortController = null;
      }
    }
  }

  /**
   * Stop polling or webhook relay
   */
  public stop(organizationId?: string) {
    if (organizationId) {
      const orgKey = organizationId.toLowerCase().trim();
      this.stopLoopForOrg(orgKey);
      const targetCfg = this.configs[orgKey];
      if (targetCfg) {
        targetCfg.isActive = false;
        if (targetCfg.mode === 'WEBHOOK_RELAY' && targetCfg.token) {
          telegramFetch(`https://api.telegram.org/bot${targetCfg.token}/deleteWebhook?drop_pending_updates=false`).catch(() => {});
        }
      }
      if (this.config && (this.config.organizationId || 'org_royal').toLowerCase().trim() === orgKey) {
        this.config.isActive = false;
      }
      if (prisma && typeof prisma.channelConnection?.updateMany === 'function') {
        prisma.channelConnection.updateMany({
          where: { organizationId, channelType: 'TELEGRAM' },
          data: { isActive: false, syncStatus: 'DISCONNECTED' },
        }).catch(() => {});
      }
      this.isRunning = Array.from(this.pollingLoops.values()).some((l) => l.isRunning);
    } else {
      this.isRunning = false;
      for (const orgKey of this.pollingLoops.keys()) {
        this.stopLoopForOrg(orgKey);
      }
      if (this.pollAbortController) {
        try {
          this.pollAbortController.abort();
        } catch {}
        this.pollAbortController = null;
      }
      if (this.config) {
        this.config.isActive = false;
        const orgKey = (this.config.organizationId || 'org_royal').toLowerCase().trim();
        if (this.configs[orgKey]) {
          this.configs[orgKey].isActive = false;
        }
      }
    }
    if (this.configsRestoredFromDb) {
      this.saveConfig(true, true);
    } else {
      this.dbReadyPromise.then(() => this.saveConfig(true, false)).catch(() => {});
    }
    console.log(`🛑 [TELEGRAM] Polling stopped${organizationId ? ` for ${organizationId}` : ''}`);
  }

  /**
   * Continuous Long Polling Loop per Organization (getUpdates)
   */
  private async startPollingLoopForOrg(orgKey: string) {
    const loopState = { isRunning: true, abortController: null as AbortController | null, errorCount: 0 };
    this.pollingLoops.set(orgKey, loopState);

    const initialCfg = this.configs[orgKey];
    console.log(`🚀 [TELEGRAM] 24/7 Live Long Polling Started for @${initialCfg?.username} (${orgKey})`);

    while (loopState.isRunning && this.configs[orgKey]?.token && this.configs[orgKey]?.isActive) {
      const cfg = this.configs[orgKey];
      try {
        const offset = cfg.lastOffset || 0;
        loopState.abortController = new AbortController();

        const url = `https://api.telegram.org/bot${cfg.token}/getUpdates?offset=${offset}&timeout=25&allowed_updates=["message","edited_message"]`;
        const res = await fetch(url, { signal: loopState.abortController.signal });

        if (!res.ok) {
          throw new Error(`HTTP Error ${res.status}: ${res.statusText}`);
        }

        const data = await res.json() as any;

        if (data && data.ok && Array.isArray(data.result)) {
          loopState.errorCount = 0;
          for (const update of data.result) {
            cfg.lastOffset = update.update_id + 1;
            this.configs[orgKey] = cfg;
            if (this.config && (this.config.organizationId || '').toLowerCase().trim() === orgKey) {
              this.config.lastOffset = cfg.lastOffset;
            }
            this.saveConfig(false);

            await this.processTelegramUpdate(update, cfg.organizationId, cfg);
          }
          if (data.result.length > 0) {
            this.saveConfig(true);
          }
        } else if (data && !data.ok) {
          console.warn(`⚠️ [TELEGRAM API Warning (${orgKey})]: ${data.description}`);
          if (data.description?.includes('webhook is active')) {
            await fetch(`https://api.telegram.org/bot${cfg.token}/deleteWebhook`);
          }
          await new Promise((r) => setTimeout(r, 3000));
        }
      } catch (err: any) {
        if (!loopState.isRunning) break;
        if (err.name === 'AbortError') continue;

        loopState.errorCount++;
        const backoffMs = Math.min(1000 * Math.pow(1.5, loopState.errorCount), 10000);
        console.warn(`⚠️ [TELEGRAM Polling Error (${orgKey})]: ${err.message}. Retrying in ${Math.round(backoffMs / 1000)}s...`);
        await new Promise((r) => setTimeout(r, backoffMs));
      }
    }
  }

  /**
   * Process a single incoming Telegram Update and dispatch via Socket.IO
   */
  public async processTelegramUpdate(update: any, explicitOrgId?: string, explicitBotConfig?: TelegramBotConfig) {
    if (!update) return;

    const msg = update.message || update.edited_message;
    const callback = update.callback_query;
    if (!msg && !callback) return;

    const chat = msg?.chat || callback?.message?.chat;
    if (!chat) return;

    const chatId = chat.id.toString();

    // Resolve target bot config & organization FIRST before looking up any conversation
    const activeCfg =
      explicitBotConfig ||
      (explicitOrgId ? this.getBotConfigForOrg(explicitOrgId) : null) ||
      this.config ||
      Object.values(this.configs)[0] ||
      null;
    const orgId = (explicitOrgId || activeCfg?.organizationId || 'org_royal').trim();
    const botKey = activeCfg?.botId || orgId.toLowerCase().replace(/[^a-z0-9_]/g, '');

    // Deduplication check scoped by bot/org: drop duplicate update_id or message_id arriving within 3 minutes
    if (update.update_id && this.isUpdateProcessed(`upd_${botKey}_${update.update_id}`)) {
      console.log(`🛡️ [TELEGRAM DEDUPE] Dropping duplicate update_id: ${update.update_id} (${botKey})`);
      return;
    }
    if (msg?.message_id && this.isUpdateProcessed(`msg_${botKey}_${chatId}_${msg.message_id}`)) {
      console.log(`🛡️ [TELEGRAM DEDUPE] Dropping duplicate message_id: ${msg.message_id} in chat ${chatId} (${botKey})`);
      return;
    }

    const convId = await chatRepository.resolveTelegramConversationId(orgId, chatId);
    const savedConv = await this.getSavedConversationAsync(convId);
    let isAgentActive = savedConv?.handoverStatus === 'TRANSFERRED_TO_AGENT';

    // 3-Minute Agent Inactivity Auto-Handback check
    const timeoutMs = (activeCfg?.agentIdleTimeoutMinutes || 3) * 60 * 1000;
    if (isAgentActive && savedConv?.lastAgentMessageAt) {
      const lastAgentTime = new Date(savedConv.lastAgentMessageAt).getTime();
      const elapsed = Date.now() - lastAgentTime;
      if (elapsed >= timeoutMs) {
        console.log(`⏰ [AUTO-HANDBACK ON INBOUND] Agent idle for ${(elapsed / 60000).toFixed(1)} mins on ${convId}. Returning to BOT_HANDLING.`);
        await this.setHandoverStatus(chatId, 'BOT_HANDLING', undefined, true, orgId);
        isAgentActive = false;
      }
    }

    // 1. FORWARD RAW UPDATE TO EXTERNAL BOT IF RELAY IS CONFIGURED
    if (activeCfg?.forwardWebhookUrl) {
      if (isAgentActive) {
        console.log(`⏸️ [TELEGRAM RELAY SILENCED] Human Agent is active on ${convId}. Skipping external AI forward.`);
      } else {
        this.forwardUpdateToExternalBot(update, activeCfg.forwardWebhookUrl, orgId, activeCfg);
      }
    }

    const fromUser = msg?.from || callback?.from;
    const senderFirst = fromUser?.first_name || '';
    const senderLast = fromUser?.last_name || '';
    const senderName = [senderFirst, senderLast].filter(Boolean).join(' ') || fromUser?.username || `Telegram Customer (${chatId.slice(-4)})`;
    const username = fromUser?.username ? `@${fromUser.username}` : '';

    let text = msg?.text || msg?.caption || '';
    let msgType = 'TEXT';
    let mediaUrl: string | undefined;
    let extractedPhone = '';

    if (callback) {
      text = text || `🔘 [Button]: ${callback.data || 'Clicked'}`;
    } else if (msg?.photo && Array.isArray(msg.photo) && msg.photo.length > 0) {
      msgType = 'IMAGE';
      text = text || '📷 [Customer ပေးပို့သော ဓာတ်ပုံ / Image]';
      const largest = msg.photo[msg.photo.length - 1];
      mediaUrl = `/api/v1/media/telegram/${encodeURIComponent(orgId)}/${encodeURIComponent(largest.file_id)}`;
      if (activeCfg?.token) {
        MediaService.cacheTelegramFile(orgId, largest.file_id, activeCfg.token, convId, 'image/jpeg').catch(() => {});
      }
    } else if (msg?.voice || msg?.audio) {
      msgType = 'AUDIO';
      const voiceObj = msg.voice || msg.audio;
      text = text || '🎤 [အသံဖိုင် / Voice Message]';
      mediaUrl = `/api/v1/media/telegram/${encodeURIComponent(orgId)}/${encodeURIComponent(voiceObj.file_id)}`;
      if (activeCfg?.token) {
        MediaService.cacheTelegramFile(
          orgId,
          voiceObj.file_id,
          activeCfg.token,
          convId,
          voiceObj.mime_type || 'audio/ogg',
          voiceObj.file_name || 'voice.ogg'
        ).catch(() => {});
      }
    } else if (msg?.video) {
      msgType = 'VIDEO';
      text = text || '🎬 [ဗီဒီယို / Video]';
      mediaUrl = `/api/v1/media/telegram/${encodeURIComponent(orgId)}/${encodeURIComponent(msg.video.file_id)}`;
      if (activeCfg?.token) {
        MediaService.cacheTelegramFile(
          orgId,
          msg.video.file_id,
          activeCfg.token,
          convId,
          msg.video.mime_type || 'video/mp4',
          msg.video.file_name || 'video.mp4'
        ).catch(() => {});
      }
    } else if (msg?.document) {
      msgType = 'FILE';
      text = text || `📎 [${msg.document.file_name || 'ဖိုင် / Document'}]`;
      mediaUrl = `/api/v1/media/telegram/${encodeURIComponent(orgId)}/${encodeURIComponent(msg.document.file_id)}`;
      if (activeCfg?.token) {
        MediaService.cacheTelegramFile(
          orgId,
          msg.document.file_id,
          activeCfg.token,
          convId,
          msg.document.mime_type || 'application/octet-stream',
          msg.document.file_name || 'document'
        ).catch(() => {});
      }
    } else if (msg?.contact) {
      extractedPhone = (msg.contact.phone_number || '').replace(/\s+/g, '');
      text = `📱 [ဖုန်းနံပါတ် မျှဝေသည်]: ${msg.contact.phone_number}`;
    } else if (msg?.sticker) {
      msgType = 'STICKER';
      text = msg.sticker.emoji ? `[Sticker: ${msg.sticker.emoji}]` : '[Sticker]';
    } else if (!text) {
      text = '[Media Message]';
    }

    const nowIso = new Date().toISOString();
    this.lastMessageTimestamp = nowIso;
    const custId = savedConv?.customerId || buildScopedTelegramCustId(orgId, chatId);
    const botScope = activeCfg?.botId || orgId.toLowerCase().replace(/[^a-z0-9]/g, '');
    const externalMessageId = msg?.message_id ? `${botScope}:${chatId}:${msg.message_id}` : undefined;
    const messageId = msg?.message_id ? `msg_tg_${botScope}_${chatId}_${msg.message_id}` : `msg_tg_${botScope}_${Date.now()}`;

    console.log(`📨 [TELEGRAM LIVE INBOUND] From: ${senderName} (${chatId}) - "${text}" [org=${orgId}, conv=${convId}]`);

    const currentHandover = savedConv?.handoverStatus || 'BOT_HANDLING';

    const conversation = {
      id: convId,
      organizationId: orgId,
      customerId: custId,
      channelConnectionId: `chan_tg_${orgId}_${activeCfg?.botId || 'active'}`,
      status: 'ACTIVE',
      handoverStatus: currentHandover,
      channelType: 'TELEGRAM',
      externalThreadId: chatId,
      unreadCount: 1,
      lastMessageSnippet: text,
      lastMessageAt: nowIso,
      customer: {
        id: custId,
        name: `${senderName}${username ? ` (${username})` : ''}`,
        phone: extractedPhone || '',
        tags: ['Telegram Real Customer', 'Live Chat'],
        totalOrders: 0,
        totalSpentMmk: 0,
        identities: [
          {
            id: `id_${botScope}_${chatId}`,
            channelType: 'TELEGRAM',
            externalId: chatId,
            externalUsername: username,
          },
        ],
      },
    };

    const message = {
      id: messageId,
      conversationId: convId,
      senderType: 'CUSTOMER',
      senderName: senderName,
      type: msgType,
      content: text,
      mediaUrl,
      externalMessageId,
      isInternal: false,
      createdAt: nowIso,
    };

    // Persist directly to PostgreSQL (and JSON fallback only if DB is offline)
    const persisted = await this.persistTelegramMessage(convId, conversation, message, activeCfg, {
      unreadIncrement: 1,
      username,
      phone: extractedPhone,
    });
    const emitConv = persisted?.conversation ? { ...persisted.conversation, organizationId: orgId } : conversation;
    const emitMsg = persisted?.message || message;

    // Emit live event once to all connected agents in this organization
    if (this.io) {
      const normalizedOrg = (orgId || 'org_royal').toLowerCase().trim();
      console.log(`⚡ [SOCKET.IO] Emitting chat:incoming_message for conv: ${emitConv.id} (org:${normalizedOrg})`);
      if (normalizedOrg && normalizedOrg !== 'all') {
        this.io.to(`org:${normalizedOrg}`).emit('chat:incoming_message', { conversation: emitConv, message: emitMsg });
      } else {
        this.io.emit('chat:incoming_message', { conversation: emitConv, message: emitMsg });
      }
    }

    // Dispatch Push Notification (FCM) for backgrounded / killed mobile devices
    PushService.notifyOrganization(orgId, {
      messageId: emitMsg.id,
      conversationId: emitConv.id,
      title: `${senderName} (Telegram)`,
      body: text,
    }).catch(() => {});

    // Auto-Assign only if org has >= 5 seats AND enabled in routing settings
    if (!savedConv) {
      RoutingService.autoAssignIfEligible(orgId, emitConv.id, undefined, this.io).catch(() => {});
    }

    // =========================================================================
    // Automated Bot Responder & Per-Org Gemini AI Live Pipeline
    // =========================================================================
    const isAutoReplyDisabled = !!activeCfg?.disableAutoReply;
    const isChateChatBot = (activeCfg?.username || '').toLowerCase() === 'chatechatbot';

    if (!isAutoReplyDisabled && !callback && isChateChatBot) {
      const lowerText = text.trim().toLowerCase();
      const isStartCmd = lowerText.startsWith('/start');
      const isGreeting = lowerText === 'hi' || lowerText === 'hello' || lowerText === 'hey' || lowerText.includes('မင်္ဂလာပါ');
      const isApkQuery =
        lowerText.includes('apk') ||
        lowerText.includes('app') ||
        lowerText.includes('download') ||
        lowerText.includes('လင့်') ||
        lowerText.includes('လင့်') ||
        lowerText.includes('ဒေါင်း');

      if (isStartCmd || isGreeting || isApkQuery) {
        const lastAutoTime = this.lastAutoReplyPerChat.get(`${botKey}:${chatId}`) || 0;
        if (Date.now() - lastAutoTime < 15000) {
          console.log(`🛡️ [TELEGRAM DEDUPE] Auto-reply already sent to chat ${chatId} within 15s. Skipping duplicate.`);
          return;
        }
        this.lastAutoReplyPerChat.set(`${botKey}:${chatId}`, Date.now());
        const apkUrl = process.env.APK_DOWNLOAD_URL || 'https://tinyurl.com/chatechat-app';
        const webUrl = 'https://chatechat.onrender.com';

        const replyText = `မင်္ဂလာပါခင်ဗျာ 🙏 <b>ChateChat (ချိတ်ချက်)</b> မှ ကြိုဆိုပါသည်။

📲 <b>Android App (APK):</b>
${apkUrl}

🌐 <b>Web Dashboard:</b>
${webUrl}

စတင်အသုံးပြုရန် အောက်ပါခလုတ်ကို နှိပ်၍လည်း တိုက်ရိုက်ရယူနိုင်ပါသည်။ 👇`;

        const replyMarkup = {
          inline_keyboard: [
            [
              {
                text: '📲 Download Android APK',
                url: apkUrl,
              },
            ],
            [
              {
                text: '🌐 Open Web App',
                url: webUrl,
              },
            ],
          ],
        };

        console.log(`🤖 [TELEGRAM BOT AUTO-REPLY] Sending APK link & Welcome to Chat ID: ${chatId}`);
        this.sendMessage(chatId, replyText, 'ChateChat Bot', replyMarkup, undefined, orgId).catch((e) =>
          console.warn('⚠️ Telegram auto-reply warning:', e)
        );
      }
    } else if (
      !isAutoReplyDisabled &&
      !activeCfg?.forwardWebhookUrl &&
      !isChateChatBot &&
      !callback &&
      currentHandover === 'BOT_HANDLING'
    ) {
      GeminiService.handleLiveTelegramMessage({
        organizationId: orgId,
        conversationId: emitConv.id,
        messageContent: text,
        messageType: msgType,
        mediaUrl,
        sendReply: async (replyText) => {
          await this.sendMessage(chatId, replyText, 'ChateChat AI Bot', undefined, undefined, orgId);
        },
        triggerHandover: async () => {
          await this.setHandoverStatus(chatId, 'HUMAN_REQUESTED' as any, undefined, undefined, orgId);
        },
      }).catch((e) => console.warn('⚠️ Live AI handler warning:', e?.message));
    }
  }

  /**
   * Relay / Forward raw Telegram Update to external bot server
   */
  private async forwardUpdateToExternalBot(
    update: any,
    forwardUrl: string,
    orgId: string,
    _botCfg?: TelegramBotConfig
  ) {
    try {
      console.log(`🔄 [TELEGRAM RELAY] Forwarding raw update to: ${forwardUrl} (org=${orgId})`);
      const res = await fetch(forwardUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'ChateChat-Relay/1.0',
          'X-ChateChat-Relay': 'true',
          'X-ChateChat-Org-Id': orgId,
        },
        body: JSON.stringify(update),
        signal: AbortSignal.timeout(25000),
      });
      console.log(`✅ [TELEGRAM RELAY SUCCESS] Forwarded to ${forwardUrl} -> Status: ${res.status}`);
      if (res.ok) {
        try {
          const contentType = res.headers.get('content-type') || '';
          if (contentType.includes('application/json')) {
            const data = (await res.json()) as any;
            if (data && (data.text || data.message || data.reply)) {
              const replyText = data.text || data.message || data.reply;
              const targetChat = (data.chat_id || update?.message?.chat?.id || update?.callback_query?.message?.chat?.id)?.toString();
              if (targetChat && replyText) {
                console.log(`🤖 [TELEGRAM RELAY RESPONSE] Auto-dispatching reply from external bot: "${replyText.slice(0, 30)}..."`);
                await this.sendMessage(targetChat, replyText, data.bot_name || 'AI Bot', data.reply_markup, undefined, orgId);
              }
            }
          }
        } catch {}
      }
    } catch (err: any) {
      console.warn(`⚠️ [TELEGRAM RELAY ERROR] Could not forward to ${forwardUrl}:`, err.message);
    }
  }

  /**
   * Persist incoming messages to telegram-chats.json
   */
  private ensureValidConv(cId: string, rawC: any) {
    const rawCust = rawC?.customer;
    const safeCustomer = {
      id: rawCust?.id || rawC?.customerId || `cust_${cId}`,
      name: rawCust?.name || rawC?.customerName || (rawC?.externalThreadId ? `@${rawC.externalThreadId}` : 'Telegram Customer'),
      phone: rawCust?.phone || rawC?.phone || '',
      address: rawCust?.address || '',
      city: rawCust?.city || '',
      totalOrders: rawCust?.totalOrders ?? 0,
      totalSpentMmk: rawCust?.totalSpentMmk ?? 0,
      tags: rawCust?.tags || ['Telegram Customer'],
      identities: rawCust?.identities || [],
    };
    return {
      id: rawC?.id || cId,
      channelType: rawC?.channelType || 'TELEGRAM',
      ...rawC,
      customer: safeCustomer,
    };
  }

  public async clearChats(organizationId?: string) {
    try {
      await chatRepository.clearOrgConversations(organizationId || 'all').catch(() => {});
      if (!fs.existsSync(CHATS_FILE)) return;
      if (!organizationId || organizationId === 'all') {
        fs.writeFileSync(CHATS_FILE, JSON.stringify({}, null, 2), 'utf-8');
        return;
      }
      const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
      const cleanOrg = organizationId.toLowerCase();
      for (const [key, value] of Object.entries(history as Record<string, any>)) {
        const itemOrg = (value?.conv?.organizationId || '').toLowerCase();
        if (itemOrg === cleanOrg || (cleanOrg.includes('yoon') && (key.includes('yoon') || itemOrg.includes('yoon')))) {
          delete history[key];
        }
      }
      fs.writeFileSync(CHATS_FILE, JSON.stringify(history, null, 2), 'utf-8');
    } catch (e) {
      console.warn('⚠️ Could not clear chats:', e);
    }
  }

  private async resolveConvId(targetId: string, organizationId?: string): Promise<string> {
    if (targetId.startsWith('conv_')) return targetId;
    if (organizationId && organizationId !== 'all') {
      return chatRepository.resolveTelegramConversationId(organizationId, targetId);
    }
    return `conv_tg_${extractTelegramChatId(targetId)}`;
  }

  public async markAsRead(targetId: string, organizationId?: string) {
    const convId = await this.resolveConvId(targetId, organizationId);
    await chatRepository.markConversationRead(convId, organizationId).catch(() => {});
    try {
      if (!fs.existsSync(CHATS_FILE)) return;
      const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
      if (history[convId] && history[convId].conv) {
        history[convId].conv.unreadCount = 0;
        fs.writeFileSync(CHATS_FILE, JSON.stringify(history, null, 2), 'utf-8');
      }
    } catch (e) {
      console.warn('⚠️ Could not mark chat as read:', e);
    }
  }

  public async resolveConversation(targetId: string, organizationId?: string) {
    try {
      const convId = await this.resolveConvId(targetId, organizationId);
      await chatRepository.setConversationStatus(convId, 'RESOLVED', 'BOT_HANDLING', organizationId).catch(() => {});

      let orgId = organizationId || this.config?.organizationId || 'org_royal';
      const dbConv = await prisma.conversation
        .findUnique({ where: { id: convId }, select: { organizationId: true } })
        .catch(() => null);
      if (dbConv?.organizationId) orgId = dbConv.organizationId;

      if (fs.existsSync(CHATS_FILE)) {
        const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
        if (history[convId] && history[convId].conv) {
          history[convId].conv.status = 'RESOLVED';
          history[convId].conv.handoverStatus = 'BOT_HANDLING';
          history[convId].conv.unreadCount = 0;
          if (history[convId].conv.organizationId) {
            orgId = history[convId].conv.organizationId;
          }
          fs.writeFileSync(CHATS_FILE, JSON.stringify(history, null, 2), 'utf-8');
        }
      }
      if (this.io) {
        const normalizedOrg = orgId.toLowerCase().trim();
        this.io.to(`org:${normalizedOrg}`).emit('conversation:resolved', { conversationId: convId });
      }
      return { success: true, convId, status: 'RESOLVED' };
    } catch (e) {
      console.warn('⚠️ Could not resolve conversation:', e);
      return { success: false, convId: targetId, status: 'RESOLVED' };
    }
  }

  public async reopenConversation(targetId: string, organizationId?: string) {
    try {
      const convId = await this.resolveConvId(targetId, organizationId);
      await chatRepository.setConversationStatus(convId, 'ACTIVE', undefined, organizationId).catch(() => {});
      if (fs.existsSync(CHATS_FILE)) {
        const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
        if (history[convId] && history[convId].conv) {
          history[convId].conv.status = 'ACTIVE';
          fs.writeFileSync(CHATS_FILE, JSON.stringify(history, null, 2), 'utf-8');
        }
      }
      return { success: true, convId, status: 'ACTIVE' };
    } catch (e) {
      console.warn('⚠️ Could not reopen conversation:', e);
      return { success: false, convId: targetId, status: 'ACTIVE' };
    }
  }

  public async deleteConversation(targetId: string, organizationId?: string) {
    try {
      const convId = await this.resolveConvId(targetId, organizationId);
      await chatRepository.deleteConversation(convId, organizationId).catch(() => {});
      if (fs.existsSync(CHATS_FILE)) {
        const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
        if (history[convId]) {
          delete history[convId];
          fs.writeFileSync(CHATS_FILE, JSON.stringify(history, null, 2), 'utf-8');
        }
      }
      return { success: true, convId };
    } catch (e) {
      console.warn('⚠️ Could not delete conversation:', e);
      return { success: false, convId: targetId };
    }
  }

  public async updateCustomerInfo(
    targetId: string,
    updates: { name?: string; phone?: string; address?: string; city?: string; notes?: string; tags?: string[] },
    organizationId?: string
  ) {
    try {
      const convId = await this.resolveConvId(targetId, organizationId);
      const dbUpdated = await chatRepository
        .updateCustomer(organizationId || 'all', convId, updates)
        .catch(() => null);

      if (fs.existsSync(CHATS_FILE)) {
        const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
        if (history[convId] && history[convId].conv) {
          const existingCust = history[convId].conv.customer || {};
          const nextCust = {
            ...existingCust,
            ...(updates.name !== undefined ? { name: updates.name } : {}),
            ...(updates.phone !== undefined ? { phone: updates.phone } : {}),
            ...(updates.address !== undefined ? { address: updates.address } : {}),
            ...(updates.city !== undefined ? { city: updates.city } : {}),
            ...(updates.notes !== undefined ? { notes: updates.notes } : {}),
            ...(updates.tags !== undefined ? { tags: updates.tags } : {}),
          };
          history[convId].conv.customer = nextCust;
          history[convId].conv = this.ensureValidConv(convId, history[convId].conv);
          fs.writeFileSync(CHATS_FILE, JSON.stringify(history, null, 2), 'utf-8');
          return { success: true, customer: dbUpdated || nextCust };
        }
      }

      if (dbUpdated) {
        return { success: true, customer: dbUpdated };
      }
      return { success: false, error: 'Conversation not found' };
    } catch (e: any) {
      console.warn('⚠️ Could not update customer info:', e?.message);
      return { success: false, error: e?.message };
    }
  }

  private async persistTelegramMessage(
    convId: string,
    conv: any,
    msg: any,
    botConfig?: any,
    extra?: { unreadIncrement?: number; unreadCount?: number; username?: string; phone?: string }
  ): Promise<any | null> {
    const orgId = conv?.organizationId || botConfig?.organizationId || this.config?.organizationId || 'org_royal';
    const chatId = extractTelegramChatId(conv?.externalThreadId || convId);

    try {
      return await chatRepository.saveTelegramMessage({
        organizationId: orgId,
        convId,
        chatId,
        botConfig,
        customerData: conv?.customer
          ? {
              id: conv.customer.id,
              name: conv.customer.name,
              phone: extra?.phone || conv.customer.phone,
              username: extra?.username,
              tags: conv.customer.tags,
            }
          : undefined,
        conversationUpdates: {
          status: conv?.status,
          handoverStatus: conv?.handoverStatus,
          unreadIncrement: extra?.unreadIncrement,
          unreadCount: extra?.unreadCount,
          lastMessageSnippet: conv?.lastMessageSnippet,
          lastMessageAt: conv?.lastMessageAt ? new Date(conv.lastMessageAt) : new Date(),
        },
        message: msg
          ? {
              id: msg.id,
              senderType: msg.senderType,
              senderId: msg.senderId || null,
              senderName: msg.senderName,
              type: msg.type,
              content: msg.content,
              mediaUrl: msg.mediaUrl,
              isInternal: !!msg.isInternal,
              externalMessageId: msg.externalMessageId,
              clientMessageId: msg.clientMessageId,
              createdAt: msg.createdAt ? new Date(msg.createdAt) : new Date(),
            }
          : undefined,
      });
    } catch (dbErr: any) {
      console.warn('⚠️ [POSTGRES WRITE FALLBACK] Using local JSON fallback:', dbErr?.message);
      this.saveMessageToHistory(convId, conv, msg);
      return null;
    }
  }

  private saveMessageToHistory(convId: string, conv: any, msg: any) {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      let history: Record<string, { conv: any; messages: any[] }> = {};
      if (fs.existsSync(CHATS_FILE)) {
        try {
          history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
        } catch {}
      }

      if (!history[convId]) {
        history[convId] = { conv: this.ensureValidConv(convId, conv), messages: [msg] };
      } else {
        const mergedCustomer = this.mergeCustomerData(history[convId].conv?.customer, conv?.customer);
        const mergedConv = { ...history[convId].conv, ...conv, customer: mergedCustomer };
        history[convId].conv = this.ensureValidConv(convId, mergedConv);
        const messages = history[convId].messages || [];
        const existingIdx = messages.findIndex(
          (m) =>
            m.id === msg.id ||
            (msg.clientMessageId && (m.id === msg.clientMessageId || m.clientMessageId === msg.clientMessageId)) ||
            (m.senderType === msg.senderType &&
              m.content?.trim() === msg.content?.trim() &&
              Math.abs(new Date(m.createdAt).getTime() - new Date(msg.createdAt).getTime()) < 15000)
        );
        if (existingIdx >= 0) {
          messages[existingIdx] = { ...messages[existingIdx], ...msg };
        } else {
          messages.push(msg);
        }
        history[convId].messages = messages;
      }

      fs.writeFileSync(CHATS_FILE, JSON.stringify(history, null, 2), 'utf-8');
    } catch (e) {
      console.warn('⚠️ Could not save message to telegram-chats.json:', e);
    }
  }

  public getSavedChats(organizationId?: string) {
    try {
      if (fs.existsSync(CHATS_FILE)) {
        const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
        const dedupeMessages = (msgList: any[]) => {
          if (!Array.isArray(msgList)) return [];
          const clean: any[] = [];
          for (const m of msgList) {
            const isDup = clean.some(
              (prev) =>
                prev.id === m.id ||
                (m.clientMessageId && prev.clientMessageId === m.clientMessageId) ||
                (prev.senderType === m.senderType &&
                  prev.content?.trim() === m.content?.trim() &&
                  Math.abs(new Date(prev.createdAt).getTime() - new Date(m.createdAt).getTime()) < 15000)
            );
            if (!isDup) clean.push(m);
          }
          return clean;
        };

        const reqOrg = (organizationId || '').toLowerCase().trim();
        if (!reqOrg || reqOrg === 'all' || this.config?.organizationId === 'all') {
          for (const k of Object.keys(history)) {
            if (history[k]) {
              history[k].conv = this.ensureValidConv(k, history[k].conv);
              if (history[k].messages) history[k].messages = dedupeMessages(history[k].messages);
            }
          }
          return history;
        }
        // Multi-tenant: filter chats strictly for the requesting organization
        const filtered: Record<string, { conv: any; messages: any[] }> = {};
        for (const [key, value] of Object.entries(history as Record<string, { conv: any; messages: any[] }>)) {
          const convOrg = (value?.conv?.organizationId || 'org_royal').toLowerCase().trim();
          if (convOrg === reqOrg || convOrg === 'all') {
            filtered[key] = {
              ...value,
              conv: this.ensureValidConv(key, value?.conv),
              messages: dedupeMessages(value?.messages || []),
            };
          }
        }
        return filtered;
      }
    } catch {}
    return {};
  }

  public async getSavedConversationAsync(convId: string): Promise<any | null> {
    try {
      const dbConv = await prisma.conversation.findUnique({
        where: { id: convId },
        include: { customer: { include: { identities: true } } },
      });
      if (dbConv) {
        let lastAgentMessageAt: string | undefined;
        if (dbConv.handoverStatus === 'TRANSFERRED_TO_AGENT') {
          const lastAgentMsg = await prisma.message
            .findFirst({
              where: { conversationId: convId, senderType: 'AGENT' },
              orderBy: { createdAt: 'desc' },
              select: { createdAt: true },
            })
            .catch(() => null);
          if (lastAgentMsg?.createdAt) {
            lastAgentMessageAt = new Date(lastAgentMsg.createdAt).toISOString();
          }
        }
        return { ...dbConv, lastAgentMessageAt };
      }
    } catch {}
    return this.getSavedConversation(convId);
  }

  public getSavedConversation(convId: string): any | null {
    try {
      if (fs.existsSync(CHATS_FILE)) {
        const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
        return history[convId]?.conv ? this.ensureValidConv(convId, history[convId].conv) : null;
      }
    } catch {}
    return null;
  }

  public async setHandoverStatus(
    chatIdOrConvId: string,
    status: 'BOT_HANDLING' | 'TRANSFERRED_TO_AGENT' | 'RESOLVED',
    agentName?: string,
    isAutoHandback?: boolean,
    explicitOrgId?: string
  ) {
    const cleanChatId = extractTelegramChatId(chatIdOrConvId);
    const resolved = explicitOrgId
      ? { orgId: explicitOrgId.trim(), botCfg: this.getBotConfigForOrg(explicitOrgId) }
      : await this.resolveOrgForExternalCallback(cleanChatId);
    const orgId = resolved.orgId;
    const convId = chatIdOrConvId.startsWith('conv_')
      ? chatIdOrConvId
      : await chatRepository.resolveTelegramConversationId(orgId, cleanChatId);
    const nowIso = new Date().toISOString();
    const updatePayload: any = { id: convId, organizationId: orgId, externalThreadId: cleanChatId, handoverStatus: status };
    if (agentName) updatePayload.assignedAgentName = agentName;
    if (status === 'TRANSFERRED_TO_AGENT') updatePayload.lastAgentMessageAt = nowIso;

    const sysMsg = {
      id: `sys_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      conversationId: convId,
      senderType: 'SYSTEM',
      senderName: 'ChateChat System',
      type: 'TEXT',
      content: status === 'TRANSFERRED_TO_AGENT'
        ? `👨‍💻 အေးဂျင့် ${agentName || 'မသူဇာ'} မှ တာဝန်ယူလိုက်ပါပြီ (AI Bot ခေတ္တ အသံတိတ်ပါမည်)`
        : isAutoHandback
        ? `🤖 အေးဂျင့် ၃ မိနစ်ခန့် မအားလပ်သဖြင့် AI Bot သို့ အလိုအလျောက် ပြန်လည်လွှဲပြောင်းပေးလိုက်ပါသည်`
        : `🤖 စကားစမြည် ပြီးစီးသဖြင့် AI Bot သို့ ပြန်လည်လွှဲပြောင်းပေးလိုက်ပါပြီ`,
      isInternal: true,
      createdAt: nowIso,
    };
    const persisted = await this.persistTelegramMessage(convId, updatePayload, sysMsg, resolved.botCfg || undefined);
    const finalConvId = persisted?.conversation?.id || convId;

    if (this.io) {
      const normalizedOrg = orgId.toLowerCase().trim();
      this.io.to(`org:${normalizedOrg}`).emit('chat:incoming_message', {
        conversation: { id: finalConvId, organizationId: orgId, handoverStatus: status },
        message: persisted?.message || { ...sysMsg, conversationId: finalConvId },
      });
    }

    return { success: true, handoverStatus: status, conversationId: finalConvId };
  }

  /**
   * Record external AI / Bot outbound replies directly into ChateChat conversation history
   */
  public async recordBotReply(
    chatIdOrConvId: string,
    text: string,
    botName = 'AI Bot',
    organizationId?: string,
    opts?: { botId?: string; botToken?: string }
  ) {
    const cleanChatId = extractTelegramChatId(chatIdOrConvId);
    const resolved = await this.resolveOrgForExternalCallback(cleanChatId, {
      organizationId,
      botId: opts?.botId,
      botToken: opts?.botToken,
    });
    const resolvedOrg = resolved.orgId;
    const convId = chatIdOrConvId.startsWith('conv_')
      ? chatIdOrConvId
      : await chatRepository.resolveTelegramConversationId(resolvedOrg, cleanChatId);
    const nowIso = new Date().toISOString();
    const botMsg = {
      id: `msg_bot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      conversationId: convId,
      senderType: 'BOT',
      senderName: botName,
      type: 'TEXT',
      content: text,
      isInternal: false,
      createdAt: nowIso,
    };
    const persisted = await this.persistTelegramMessage(
      convId,
      { id: convId, organizationId: resolvedOrg, externalThreadId: cleanChatId, lastMessageSnippet: text, lastMessageAt: nowIso },
      botMsg,
      resolved.botCfg || undefined
    );
    const finalConvId = persisted?.conversation?.id || convId;
    const finalMsg = persisted?.message || { ...botMsg, conversationId: finalConvId };

    if (this.io) {
      const orgId = resolvedOrg.toLowerCase().trim();
      const payload = {
        conversation: { id: finalConvId, organizationId: orgId, lastMessageSnippet: text, lastMessageAt: nowIso },
        message: finalMsg,
        conversationId: finalConvId,
      };
      this.io.to(`org:${orgId}`).emit('chat:outgoing_message', payload);
    }

    return { success: true, organizationId: resolvedOrg, conversationId: finalConvId };
  }

  /**
   * Send outbound reply directly to the customer on Telegram!
   */
  public async sendMessage(
    chatIdOrConvId: string,
    text: string,
    agentName: string = 'ChateChat Bot',
    replyMarkup?: any,
    clientMessageId?: string,
    organizationId?: string
  ): Promise<{ success: boolean; externalMessageId?: string; clientMessageId?: string; message?: any; error?: string }> {
    const cleanChatId = extractTelegramChatId(chatIdOrConvId);
    const resolved = organizationId
      ? { orgId: organizationId.trim(), botCfg: this.getBotConfigForOrg(organizationId) || this.config }
      : await this.resolveOrgForExternalCallback(cleanChatId);
    const botCfg = resolved.botCfg || this.config;

    if (!botCfg?.token) {
      return { success: false, error: 'Telegram Bot is not connected or active' };
    }

    const targetOrgRaw = (organizationId || botCfg.organizationId || 'org_royal').trim();
    const convId = chatIdOrConvId.startsWith('conv_')
      ? chatIdOrConvId
      : await chatRepository.resolveTelegramConversationId(targetOrgRaw, cleanChatId);

    if (clientMessageId) {
      const lastSentTime = this.sentClientMessageIds.get(clientMessageId);
      if (lastSentTime && Date.now() - lastSentTime < 30000) {
        console.log(`🛡️ [TELEGRAM DEDUPE] Dropping duplicate send request for clientMessageId: ${clientMessageId}`);
        return { success: true, clientMessageId };
      }
      this.sentClientMessageIds.set(clientMessageId, Date.now());
      if (this.sentClientMessageIds.size > 500) {
        const threshold = Date.now() - 60000;
        for (const [k, v] of this.sentClientMessageIds.entries()) {
          if (v < threshold) this.sentClientMessageIds.delete(k);
        }
      }
    }

    try {
      console.log(`📤 [TELEGRAM OUTBOUND] Sending reply to Chat ID [${cleanChatId}] via @${botCfg.username}: "${text.slice(0, 50)}..."`);
      const bodyPayload: any = {
        chat_id: cleanChatId,
        text,
        parse_mode: 'HTML',
      };
      if (replyMarkup) {
        bodyPayload.reply_markup = replyMarkup;
      }

      let data = (await telegramFetch(`https://api.telegram.org/bot${botCfg.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyPayload,
      })) as any;

      // Handle Telegram Rate Limit (429 Too Many Requests) with automatic retry
      if (!data?.ok && data?.error_code === 429) {
        const retryAfterMs = ((data.parameters?.retry_after || 1) * 1000) + 200;
        console.warn(`⏳ [TELEGRAM RATE LIMIT 429] Waiting ${retryAfterMs}ms before retrying for Chat [${cleanChatId}]...`);
        await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
        data = (await telegramFetch(`https://api.telegram.org/bot${botCfg.token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bodyPayload,
        })) as any;
      }

      // If HTML parse fails, retry with plain text
      if (!data?.ok && (data?.description?.includes('can\'t parse entities') || data?.description?.includes('entity'))) {
        const plainPayload: any = {
          chat_id: cleanChatId,
          text: text.replace(/<[^>]*>?/gm, ''),
        };
        if (replyMarkup) {
          plainPayload.reply_markup = replyMarkup;
        }

        data = (await telegramFetch(`https://api.telegram.org/bot${botCfg.token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: plainPayload,
        })) as any;

        if (!data?.ok && data?.error_code === 429) {
          const retryAfterMs = ((data.parameters?.retry_after || 1) * 1000) + 200;
          await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
          data = (await telegramFetch(`https://api.telegram.org/bot${botCfg.token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: plainPayload,
          })) as any;
        }
      }

      if (data && data.ok) {
        console.log(`✅ [TELEGRAM OUTBOUND SUCCESS] Delivered to Telegram Message ID: ${data.result?.message_id}`);
        const nowIso = new Date().toISOString();
        const isHumanAgent = agentName !== 'ChateChat Bot' && !agentName.toLowerCase().includes('bot');
        const targetOrg = targetOrgRaw.toLowerCase();
        const botScope = botCfg.botId || targetOrg.replace(/[^a-z0-9]/g, '');
        const tgMsgIdStr = data.result?.message_id?.toString();

        const outId = tgMsgIdStr ? `msg_agent_${botScope}_${cleanChatId}_${tgMsgIdStr}` : `msg_agent_${botScope}_${Date.now()}`;
        const externalMessageId = tgMsgIdStr ? `${botScope}:${cleanChatId}:${tgMsgIdStr}` : undefined;
        const agentMsg = {
          id: outId,
          clientMessageId,
          conversationId: convId,
          senderType: isHumanAgent ? 'AGENT' : 'BOT',
          senderName: agentName,
          type: 'TEXT',
          content: text,
          isInternal: false,
          externalMessageId,
          createdAt: nowIso,
        };

        const convUpdates: any = {
          id: convId,
          organizationId: targetOrgRaw,
          externalThreadId: cleanChatId,
          lastMessageSnippet: text,
          lastMessageAt: nowIso,
          unreadCount: 0,
        };
        if (isHumanAgent) {
          convUpdates.handoverStatus = 'TRANSFERRED_TO_AGENT';
          convUpdates.assignedAgentName = agentName;
          convUpdates.lastAgentMessageAt = nowIso;
        }

        const persisted = await this.persistTelegramMessage(convId, convUpdates, agentMsg, botCfg, { unreadCount: 0 });
        const finalConvId = persisted?.conversation?.id || convId;
        const finalMsg = persisted?.message ? { ...persisted.message, clientMessageId } : agentMsg;

        if (this.io) {
          const payload = {
            conversation: { id: finalConvId, organizationId: targetOrg, lastMessageSnippet: text, lastMessageAt: nowIso, handoverStatus: convUpdates.handoverStatus || 'BOT_HANDLING' },
            message: finalMsg,
            conversationId: finalConvId,
            clientMessageId,
          };
          this.io.to(`org:${targetOrg}`).emit('chat:outgoing_message', payload);
          this.io.to(`org:${targetOrg}`).emit('chat:message_delivered', {
            conversationId: finalConvId,
            messageId: finalMsg.id,
            clientMessageId,
            deliveredAt: nowIso,
          });
        }

        return {
          success: true,
          externalMessageId: tgMsgIdStr,
          clientMessageId,
          message: finalMsg,
        };
      }

      return {
        success: false,
        error: data?.description || 'Failed to send message via Telegram',
      };
    } catch (err: any) {
      console.error(`❌ [TELEGRAM OUTBOUND ERROR]:`, err.message);
      return { success: false, error: err.message };
    }
  }

  /**
   * Send outbound Image / Voice / Video / Document directly to Telegram customer
   */
  public async sendMediaMessage(
    chatIdOrConvId: string,
    params: {
      mediaId: string;
      messageType: 'IMAGE' | 'AUDIO' | 'VIDEO' | 'FILE';
      filename: string;
      mimeType: string;
      buffer: Buffer;
      caption?: string;
    },
    agentName: string = 'ChateChat Agent',
    clientMessageId?: string,
    organizationId?: string
  ): Promise<{ success: boolean; externalMessageId?: string; message?: any; error?: string }> {
    const cleanChatId = extractTelegramChatId(chatIdOrConvId);
    const resolved = organizationId
      ? { orgId: organizationId.trim(), botCfg: this.getBotConfigForOrg(organizationId) || this.config }
      : await this.resolveOrgForExternalCallback(cleanChatId);
    const botCfg = resolved.botCfg || this.config;

    if (!botCfg?.token) {
      return { success: false, error: 'Telegram Bot is not connected or active' };
    }

    const targetOrgRaw = (organizationId || botCfg.organizationId || 'org_royal').trim();
    const convId = chatIdOrConvId.startsWith('conv_')
      ? chatIdOrConvId
      : await chatRepository.resolveTelegramConversationId(targetOrgRaw, cleanChatId);

    const endpoint =
      params.messageType === 'IMAGE'
        ? 'sendPhoto'
        : params.messageType === 'AUDIO'
        ? (params.mimeType.includes('ogg') || params.mimeType.includes('opus') || params.mimeType.includes('webm') ? 'sendVoice' : 'sendAudio')
        : params.messageType === 'VIDEO'
        ? 'sendVideo'
        : 'sendDocument';

    const fieldName =
      endpoint === 'sendPhoto'
        ? 'photo'
        : endpoint === 'sendVoice'
        ? 'voice'
        : endpoint === 'sendAudio'
        ? 'audio'
        : endpoint === 'sendVideo'
        ? 'video'
        : 'document';

    try {
      const form = new FormData();
      form.append('chat_id', cleanChatId);
      const blob = new Blob([new Uint8Array(params.buffer)], { type: params.mimeType || 'application/octet-stream' });
      form.append(fieldName, blob as any, params.filename || 'file');
      if (params.caption && params.caption.trim()) {
        form.append('caption', params.caption.trim());
      }

      const res = await fetch(`https://api.telegram.org/bot${botCfg.token}/${endpoint}`, {
        method: 'POST',
        body: form as any,
      });
      const data = (await res.json()) as any;

      if (!data?.ok) {
        return { success: false, error: data?.description || 'Failed to upload media to Telegram' };
      }

      const nowIso = new Date().toISOString();
      const targetOrg = targetOrgRaw.toLowerCase();
      const botScope = botCfg.botId || targetOrg.replace(/[^a-z0-9]/g, '');
      const tgMsgIdStr = data.result?.message_id?.toString();
      const outId = tgMsgIdStr ? `msg_agent_${botScope}_${cleanChatId}_${tgMsgIdStr}` : `msg_agent_${botScope}_${Date.now()}`;
      const externalMessageId = tgMsgIdStr ? `${botScope}:${cleanChatId}:${tgMsgIdStr}` : undefined;
      const mediaUrl = `/api/v1/media/${params.mediaId}`;
      const displayContent =
        params.caption?.trim() ||
        (params.messageType === 'IMAGE'
          ? `📷 ${params.filename}`
          : params.messageType === 'AUDIO'
          ? '🎤 [အသံဖိုင် / Voice Message]'
          : params.messageType === 'VIDEO'
          ? `🎬 ${params.filename}`
          : `📎 ${params.filename}`);

      const agentMsg = {
        id: outId,
        clientMessageId,
        conversationId: convId,
        senderType: 'AGENT' as const,
        senderName: agentName,
        type: params.messageType,
        content: displayContent,
        mediaUrl,
        isInternal: false,
        externalMessageId,
        createdAt: nowIso,
      };

      const persisted = await this.persistTelegramMessage(
        convId,
        {
          id: convId,
          organizationId: targetOrgRaw,
          externalThreadId: cleanChatId,
          handoverStatus: 'TRANSFERRED_TO_AGENT',
          lastMessageSnippet: displayContent,
          lastMessageAt: nowIso,
          unreadCount: 0,
        },
        agentMsg,
        botCfg,
        { unreadCount: 0 }
      );
      const finalConvId = persisted?.conversation?.id || convId;
      const finalMsg = persisted?.message ? { ...persisted.message, clientMessageId } : agentMsg;

      if (this.io) {
          this.io.to(`org:${targetOrg}`).emit('chat:outgoing_message', {
            conversation: {
              id: finalConvId,
              organizationId: targetOrg,
              lastMessageSnippet: displayContent,
              lastMessageAt: nowIso,
              handoverStatus: 'TRANSFERRED_TO_AGENT',
            },
            message: finalMsg,
            conversationId: finalConvId,
            clientMessageId,
          });
          this.io.to(`org:${targetOrg}`).emit('chat:message_delivered', {
            conversationId: finalConvId,
            messageId: finalMsg.id,
            clientMessageId,
            deliveredAt: nowIso,
          });
        }

      return {
        success: true,
        externalMessageId: tgMsgIdStr,
        message: finalMsg,
      };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to send media message' };
    }
  }

  public async editTelegramMessage(params: {
    organizationId: string;
    chatId: string;
    telegramMessageId: number;
    text: string;
    isCaption?: boolean;
  }): Promise<{ ok: boolean; error?: string }> {
    const botCfg = this.getBotConfigForOrg(params.organizationId) || this.config;
    if (!botCfg?.token) {
      return { ok: false, error: 'Telegram bot not configured' };
    }

    const cleanChatId = extractTelegramChatId(params.chatId);
    const method = params.isCaption ? 'editMessageCaption' : 'editMessageText';
    const textField = params.isCaption ? 'caption' : 'text';
    const baseBody: Record<string, any> = {
      chat_id: cleanChatId,
      message_id: params.telegramMessageId,
      [textField]: params.text,
      parse_mode: 'HTML',
    };

    try {
      let data = await telegramFetch(`https://api.telegram.org/bot${botCfg.token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: baseBody,
      });

      if (!data?.ok && (data?.description?.includes("can't parse entities") || data?.description?.includes('entity'))) {
        data = await telegramFetch(`https://api.telegram.org/bot${botCfg.token}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            chat_id: cleanChatId,
            message_id: params.telegramMessageId,
            [textField]: params.text.replace(/<[^>]*>?/gm, ''),
          },
        });
      }

      if (data?.ok || /message is not modified/i.test(data?.description || '')) {
        return { ok: true };
      }
      return { ok: false, error: data?.description || 'Telegram edit failed' };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Telegram edit failed' };
    }
  }

  public async deleteTelegramMessage(params: {
    organizationId: string;
    chatId: string;
    telegramMessageId: number;
  }): Promise<{ ok: boolean; error?: string }> {
    const botCfg = this.getBotConfigForOrg(params.organizationId) || this.config;
    if (!botCfg?.token) {
      return { ok: false, error: 'Telegram bot not configured' };
    }

    try {
      const data = await telegramFetch(`https://api.telegram.org/bot${botCfg.token}/deleteMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          chat_id: extractTelegramChatId(params.chatId),
          message_id: params.telegramMessageId,
        },
      });

      if (data?.ok || /message to delete not found/i.test(data?.description || '')) {
        return { ok: true };
      }
      return { ok: false, error: data?.description || 'Telegram delete failed' };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Telegram delete failed' };
    }
  }

  public async forwardExistingMessage(params: {
    organizationId: string;
    targetConvId: string;
    sourceChatId?: string;
    sourceMessage: {
      id?: string;
      type: string;
      content: string;
      mediaUrl?: string | null;
      externalMessageId?: string | null;
    };
    agentName: string;
  }): Promise<{ success: boolean; message?: any; error?: string }> {
    const botCfg = this.getBotConfigForOrg(params.organizationId) || this.config;
    if (!botCfg?.token) {
      return { success: false, error: 'Telegram Bot is not connected or active' };
    }

    const targetChatId = extractTelegramChatId(params.targetConvId);
    const targetOrgRaw = (params.organizationId || botCfg.organizationId || 'org_royal').trim();
    const targetOrg = targetOrgRaw.toLowerCase();
    const botScope = botCfg.botId || targetOrg.replace(/[^a-z0-9]/g, '');
    const msgType = (params.sourceMessage.type || 'TEXT').toUpperCase();

    if (params.sourceMessage.mediaUrl && msgType !== 'TEXT') {
      const sourceTgMsgId = extractTelegramNumericMessageId(
        params.sourceMessage.externalMessageId,
        params.sourceMessage.id
      );

      if (params.sourceChatId && sourceTgMsgId) {
        try {
          const copyRes = await telegramFetch(`https://api.telegram.org/bot${botCfg.token}/copyMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: {
              chat_id: targetChatId,
              from_chat_id: extractTelegramChatId(params.sourceChatId),
              message_id: sourceTgMsgId,
            },
          });

          if (copyRes?.ok && copyRes?.result?.message_id) {
            const tgMsgIdStr = copyRes.result.message_id.toString();
            const nowIso = new Date().toISOString();
            const outId = `msg_agent_${botScope}_${targetChatId}_${tgMsgIdStr}`;
            const externalMessageId = `${botScope}:${targetChatId}:${tgMsgIdStr}`;
            const displayContent = params.sourceMessage.content || '📎 Forwarded media';
            const agentMsg = {
              id: outId,
              conversationId: params.targetConvId,
              senderType: 'AGENT' as const,
              senderName: params.agentName,
              type: msgType,
              content: displayContent,
              mediaUrl: params.sourceMessage.mediaUrl,
              isInternal: false,
              externalMessageId,
              createdAt: nowIso,
            };

            const persisted = await this.persistTelegramMessage(
              params.targetConvId,
              {
                id: params.targetConvId,
                organizationId: targetOrgRaw,
                externalThreadId: targetChatId,
                lastMessageSnippet: displayContent,
                lastMessageAt: nowIso,
                unreadCount: 0,
                handoverStatus: 'TRANSFERRED_TO_AGENT',
                assignedAgentName: params.agentName,
                lastAgentMessageAt: nowIso,
              },
              agentMsg,
              botCfg,
              { unreadCount: 0 }
            );

            const finalConvId = persisted?.conversation?.id || params.targetConvId;
            const finalMsg = persisted?.message || agentMsg;

            if (this.io) {
              this.io.to(`org:${targetOrg}`).emit('chat:outgoing_message', {
                conversation: {
                  id: finalConvId,
                  organizationId: targetOrg,
                  lastMessageSnippet: displayContent,
                  lastMessageAt: nowIso,
                  handoverStatus: 'TRANSFERRED_TO_AGENT',
                },
                message: finalMsg,
                conversationId: finalConvId,
              });
            }

            return { success: true, message: finalMsg };
          }
        } catch {}
      }

      // Fallback: resolve cached media bytes from MediaService
      let asset: any = null;
      const mediaFileMatch = params.sourceMessage.mediaUrl.match(/\/api\/v1\/media\/file\/([^/?]+)/);
      if (mediaFileMatch?.[1]) {
        asset = await MediaService.getById(decodeURIComponent(mediaFileMatch[1])).catch(() => null);
      } else {
        const tgFileMatch = params.sourceMessage.mediaUrl.match(/\/api\/v1\/media\/telegram\/[^/]+\/([^/?]+)/);
        if (tgFileMatch?.[1]) {
          asset = await MediaService.getByTelegramFileId(decodeURIComponent(tgFileMatch[1])).catch(() => null);
        }
      }

      if (asset) {
        const bytes = await MediaService.downloadAssetBytes(asset).catch(() => null);
        if (bytes) {
          return this.sendMediaMessage(
            params.targetConvId,
            {
              mediaId: asset.id,
              messageType: inferMessageTypeFromMime(asset.mimeType),
              filename: asset.filename,
              mimeType: asset.mimeType,
              buffer: bytes,
              caption: params.sourceMessage.content,
            },
            params.agentName,
            undefined,
            params.organizationId
          );
        }
      }
    }

    const fallbackText = params.sourceMessage.content || '📎 Forwarded media';
    return this.sendMessage(
      params.targetConvId,
      fallbackText,
      params.agentName,
      undefined,
      undefined,
      params.organizationId
    );
  }

  private typingThrottle = new Map<string, number>();

  /**
   * Forward "typing" chat action to Telegram customer (throttled to every 4s)
   */
  public async sendTypingAction(chatId: string, organizationId?: string): Promise<void> {
    const cleanChatId = extractTelegramChatId(chatId);
    const botCfg = this.getBotConfigForOrg(organizationId);
    if (!botCfg?.token || !cleanChatId) return;

    const key = `${botCfg.botId || 'bot'}:${cleanChatId}`;
    const now = Date.now();
    const last = this.typingThrottle.get(key) || 0;
    if (now - last < 4000) return;
    this.typingThrottle.set(key, now);

    if (this.typingThrottle.size > 500) {
      this.typingThrottle.clear();
    }

    await telegramFetch(`https://api.telegram.org/bot${botCfg.token}/sendChatAction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { chat_id: cleanChatId, action: 'typing' },
    }).catch(() => {});
  }

  /**
   * Automatically resume polling for ALL active bots across organizations on startup
   */
  public async autoResume(io: SocketIOServer) {
    this.io = io;
    await this.dbReadyPromise;

    const allConfigs = Object.entries(this.configs);
    let resumedCount = 0;

    for (const [orgKey, cfg] of allConfigs) {
      if (cfg && cfg.token && cfg.isActive !== false) {
        console.log(`🔄 [TELEGRAM] Auto-resuming Telegram Bot @${cfg.username || 'bot'} for ${orgKey} (${cfg.mode || 'POLLING'})...`);
        resumedCount++;
        this.start(
          cfg.token,
          cfg.organizationId || orgKey,
          io,
          {
            forwardWebhookUrl: cfg.forwardWebhookUrl,
            disableAutoReply: cfg.disableAutoReply,
            mode: cfg.mode,
            assignAllAgents: cfg.assignAllAgents,
          }
        ).catch((e) => {
          console.warn(`⚠️ Telegram auto-resume warning for ${orgKey}:`, e.message);
        });
      }
    }

    if (resumedCount === 0) {
      const envToken = process.env.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_FINANCE_BOT_TOKEN;
      if (envToken?.trim() && this.config?.isActive !== false) {
        console.log(`🔄 [TELEGRAM] Auto-resuming env Telegram Bot...`);
        this.start(envToken.trim(), this.config?.organizationId || 'org_royal', io).catch((e) => {
          console.warn('⚠️ Telegram env auto-resume warning:', e.message);
        });
      } else {
        console.log('⏸️ [TELEGRAM] No active Telegram Bots configured to auto-resume.');
      }
    }
  }
}

export const telegramPollingService = new TelegramPollingService();
