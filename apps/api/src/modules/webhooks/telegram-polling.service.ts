import fs from 'fs';
import path from 'path';
import https from 'node:https';
import { Server as SocketIOServer } from 'socket.io';
import { prisma } from '@chatechat/database';
import { PersistentStore } from '../common/persistent-store.service';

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
    this.dbReadyPromise = Promise.all([
      this.restoreConfigsFromDb(),
      this.restoreChatsFromDb(),
    ]).then(() => {}).catch(() => {});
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

  private async restoreChatsFromDb() {
    try {
      const dbChats = await PersistentStore.get<Record<string, any>>('telegram_chats');
      if (dbChats && Object.keys(dbChats).length > 0) {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        let localChats: Record<string, any> = {};
        if (fs.existsSync(CHATS_FILE)) {
          try { localChats = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8')); } catch {}
        }
        // Merge Supabase chats with local chats to preserve all history & customer CRM fields across updates
        const merged: Record<string, any> = { ...dbChats };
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
      }
    } catch (e: any) {
      console.warn('⚠️ [PERSISTENCE] Telegram chats restore warning:', e?.message);
    } finally {
      this.chatsRestoredFromDb = true;
    }
  }

  /**
   * 3-Minute Agent Inactivity Auto-Handback background checker
   */
  public startIdleHandbackChecker() {
    if (this.idleCheckerTimer) return;
    this.idleCheckerTimer = setInterval(() => {
      try {
        if (!fs.existsSync(CHATS_FILE)) return;
        const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
        const now = Date.now();
        const timeoutMs = (this.config?.agentIdleTimeoutMinutes || 3) * 60 * 1000;

        for (const [convId, data] of Object.entries<any>(history)) {
          const conv = data?.conv;
          if (conv && conv.handoverStatus === 'TRANSFERRED_TO_AGENT') {
            const lastTime = conv.lastAgentMessageAt ? new Date(conv.lastAgentMessageAt).getTime() : 0;
            if (lastTime > 0 && (now - lastTime) >= timeoutMs) {
              const chatId = conv.externalThreadId || convId.replace('conv_tg_', '');
              console.log(`⏰ [AUTO-HANDBACK BACKGROUND] Conversation ${convId} (Chat ${chatId}) idle for > ${timeoutMs / 60000} mins. Returning to BOT_HANDLING.`);
              this.setHandoverStatus(chatId, 'BOT_HANDLING', undefined, true);
            }
          }
        }
      } catch (err: any) {
        // silent catch
      }
    }, 20000);
  }

  private loadLocalConfig() {
    try {
      if (fs.existsSync(CONFIG_FILE)) {
        const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed.token) {
          const org = (parsed.organizationId || 'org_royal').toLowerCase();
          this.configs[org] = parsed;
          this.config = parsed;
        } else if (typeof parsed === 'object') {
          this.configs = parsed;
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
            this.configs[normKey] = {
              ...this.configs[normKey],
              ...cfg,
              lastOffset: Math.max(this.configs[normKey]?.lastOffset || 0, cfg.lastOffset || 0),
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
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      if (this.config) {
        const orgKey = (this.config.organizationId || 'org_royal').toLowerCase().trim();
        this.configs[orgKey] = { ...this.config };
      }
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(this.configs, null, 2), 'utf-8');
    } catch (e) {
      console.error('❌ Failed to save telegram config:', e);
    }
    if (syncDb && (this.configsRestoredFromDb || forceSync)) {
      PersistentStore.set('telegram_bots', this.configs).catch(() => {});
    }
  }

  public getBotConfigForOrg(organizationId?: string): TelegramBotConfig | null {
    if (organizationId) {
      const orgKey = organizationId.toLowerCase().trim();
      if (this.configs[orgKey]) return this.configs[orgKey];
      if (this.config?.organizationId?.toLowerCase().trim() === orgKey) return this.config;
    }
    return this.config || Object.values(this.configs)[0] || null;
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
      mode?: 'POLLING' | 'WEBHOOK_RELAY';
      assignAllAgents?: boolean;
    }
  ): Promise<{ success: boolean; botUsername?: string; botId?: string; error?: string; webhookUrl?: string; mode?: string }> {
    if (io) this.io = io;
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

      const effectiveMode = options?.mode || (options?.forwardWebhookUrl ? 'WEBHOOK_RELAY' : 'POLLING');
      const webhookUrl = `https://chatechat.onrender.com/api/v1/webhooks/telegram/${bot.id}`;

      // Stop only any previously running polling loop for THIS organization
      this.stopLoopForOrg(orgKey);

      const newBotConfig: TelegramBotConfig = {
        token: cleanToken,
        botId: bot.id.toString(),
        username: bot.username || `bot_${bot.id}`,
        firstName: bot.first_name || 'Telegram Bot',
        organizationId,
        isActive: true,
        lastOffset: this.configs[orgKey]?.lastOffset || 0,
        forwardWebhookUrl: effectiveMode === 'POLLING' ? undefined : (options?.forwardWebhookUrl?.trim() || undefined),
        disableAutoReply: effectiveMode === 'POLLING' ? false : (options?.disableAutoReply ?? false),
        mode: effectiveMode,
        webhookUrl,
        assignAllAgents: options?.assignAllAgents ?? true,
      };

      this.config = newBotConfig;
      this.configs[orgKey] = { ...newBotConfig };
      this.configsRestoredFromDb = true;
      this.saveConfig(true, true);

      if (effectiveMode === 'WEBHOOK_RELAY') {
        // Register ChateChat Webhook on Telegram!
        console.log(`🌐 [TELEGRAM RELAY] Registering Telegram Webhook to ChateChat: ${webhookUrl}`);
        const setHookData = await telegramFetch(
          `https://api.telegram.org/bot${cleanToken}/setWebhook?url=${encodeURIComponent(webhookUrl)}&allowed_updates=["message","edited_message","callback_query"]`
        );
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
        prisma.channelConnection.upsert({
          where: {
            organizationId_channelType_identifier: {
              organizationId: orgId,
              channelType: 'TELEGRAM',
              identifier: bot.username || bot.id.toString(),
            }
          },
          update: {
            accountName: bot.first_name || 'Telegram Bot',
            isActive: true,
            credentials: { token: cleanToken, botId: bot.id.toString() },
            syncStatus: 'HEALTHY',
          },
          create: {
            organizationId: orgId,
            channelType: 'TELEGRAM',
            accountName: bot.first_name || 'Telegram Bot',
            identifier: bot.username || bot.id.toString(),
            isActive: true,
            credentials: { token: cleanToken, botId: bot.id.toString() },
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
   * Stop polling
   */
  public stop(organizationId?: string) {
    if (organizationId) {
      const orgKey = organizationId.toLowerCase().trim();
      this.stopLoopForOrg(orgKey);
      if (this.configs[orgKey]) {
        this.configs[orgKey].isActive = false;
      }
      if (this.config && (this.config.organizationId || 'org_royal').toLowerCase().trim() === orgKey) {
        this.config.isActive = false;
      }
      if (prisma && typeof prisma.channelConnection?.updateMany === 'function') {
        prisma.channelConnection.updateMany({
          where: { organizationId, channelType: 'TELEGRAM' },
          data: { isActive: false },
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
    this.saveConfig(true, true);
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
    const convId = `conv_tg_${chatId}`;

    // Deduplication check: drop duplicate update_id or message_id arriving within 3 minutes
    if (update.update_id && this.isUpdateProcessed(`upd_${update.update_id}`)) {
      console.log(`🛡️ [TELEGRAM DEDUPE] Dropping duplicate update_id: ${update.update_id}`);
      return;
    }
    if (msg?.message_id && this.isUpdateProcessed(`msg_${chatId}_${msg.message_id}`)) {
      console.log(`🛡️ [TELEGRAM DEDUPE] Dropping duplicate message_id: ${msg.message_id} in chat ${chatId}`);
      return;
    }

    // Check if human agent is currently active on this conversation
    const savedConv = this.getSavedConversation(convId);
    const activeCfg = explicitBotConfig || this.getBotConfigForOrg(explicitOrgId || savedConv?.organizationId);
    let isAgentActive = savedConv?.handoverStatus === 'TRANSFERRED_TO_AGENT';

    // 3-Minute Agent Inactivity Auto-Handback check
    const timeoutMs = (activeCfg?.agentIdleTimeoutMinutes || 3) * 60 * 1000;
    if (isAgentActive && savedConv?.lastAgentMessageAt) {
      const lastAgentTime = new Date(savedConv.lastAgentMessageAt).getTime();
      const elapsed = Date.now() - lastAgentTime;
      if (elapsed >= timeoutMs) {
        console.log(`⏰ [AUTO-HANDBACK ON INBOUND] Agent idle for ${(elapsed / 60000).toFixed(1)} mins on ${convId}. Returning to BOT_HANDLING.`);
        this.setHandoverStatus(chatId, 'BOT_HANDLING', undefined, true);
        isAgentActive = false;
      }
    }

    // 1. FORWARD RAW UPDATE TO EXTERNAL BOT IF RELAY IS CONFIGURED
    // (If a human agent is actively handling this conversation, silence forwarding so AI bot won't interrupt!)
    if (activeCfg?.forwardWebhookUrl) {
      if (isAgentActive) {
        console.log(`⏸️ [TELEGRAM RELAY SILENCED] Human Agent is active on ${convId}. Skipping external AI forward.`);
      } else {
        this.forwardUpdateToExternalBot(update, activeCfg.forwardWebhookUrl);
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

    if (callback) {
      text = text || `🔘 [Button]: ${callback.data || 'Clicked'}`;
    } else if (msg?.photo && Array.isArray(msg.photo) && msg.photo.length > 0) {
      msgType = 'IMAGE';
      text = text || '📷 [Customer ပေးပို့သော ဓာတ်ပုံ / Image]';
      const largest = msg.photo[msg.photo.length - 1];
      try {
        const fileRes = await fetch(`https://api.telegram.org/bot${activeCfg?.token}/getFile?file_id=${largest.file_id}`);
        const fileData = await fileRes.json() as any;
        if (fileData?.ok && fileData.result?.file_path) {
          mediaUrl = `https://api.telegram.org/file/bot${activeCfg?.token}/${fileData.result.file_path}`;
        }
      } catch {
        mediaUrl = `https://api.telegram.org/bot${activeCfg?.token}/getFile?file_id=${largest.file_id}`;
      }
    } else if (msg?.contact) {
      text = `📱 [ဖုန်းနံပါတ် မျှဝေသည်]: ${msg.contact.phone_number}`;
    } else if (msg?.sticker) {
      text = msg.sticker.emoji ? `[Sticker: ${msg.sticker.emoji}]` : '[Sticker]';
    } else if (!text) {
      text = '[Media Message]';
    }

    const nowIso = new Date().toISOString();
    this.lastMessageTimestamp = nowIso;
    const custId = `cust_tg_${chatId}`;
    const messageId = msg?.message_id ? `msg_tg_${msg.message_id}` : `msg_tg_${Date.now()}`;
    const orgId = explicitOrgId || activeCfg?.organizationId || 'org_royal';

    console.log(`📨 [TELEGRAM LIVE INBOUND] From: ${senderName} (${chatId}) - "${text}" [org=${orgId}]`);

    // Prepare Unified Conversation Object (preserve handoverStatus if already assigned to agent)
    const currentHandover = savedConv?.handoverStatus || 'BOT_HANDLING';

    const conversation = {
      id: convId,
      organizationId: orgId,
      customerId: custId,
      channelConnectionId: `chan_tg_${activeCfg?.botId || 'active'}`,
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
        phone: msg?.contact?.phone_number || '',
        tags: ['Telegram Real Customer', 'Live Chat'],
        totalOrders: 0,
        totalSpentMmk: 0,
        identities: [
          {
            id: `id_${chatId}`,
            channelType: 'TELEGRAM',
            externalId: chatId,
            externalUsername: username,
          },
        ],
      },
    };

    // Prepare Normalized Message Object
    const message = {
      id: messageId,
      conversationId: convId,
      senderType: 'CUSTOMER',
      senderName: senderName,
      type: msgType,
      content: text,
      mediaUrl,
      isInternal: false,
      createdAt: nowIso,
    };

    // Save to persistent file + Supabase
    this.saveMessageToHistory(convId, conversation, message);

    // Emit live event once to all connected agents in this organization
    if (this.io) {
      const normalizedOrg = (orgId || 'org_royal').toLowerCase().trim();
      console.log(`⚡ [SOCKET.IO] Emitting chat:incoming_message for conv: ${convId} (org:${normalizedOrg})`);
      if (normalizedOrg && normalizedOrg !== 'all') {
        this.io.to(`org:${normalizedOrg}`).emit('chat:incoming_message', { conversation, message });
      } else {
        this.io.emit('chat:incoming_message', { conversation, message });
      }
    }

    // =========================================================================
    // Automated Bot Responder: "/start", "hi", "hello", "apk", "download"
    // STRICT GUARD: ONLY send ChateChat APK promotion if this bot is explicitly @chatechatbot
    // Never send ChateChat APK download links to external bots (like @Salone4dOfficialBot or shops)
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
        const lastAutoTime = this.lastAutoReplyPerChat.get(chatId) || 0;
        if (Date.now() - lastAutoTime < 15000) {
          console.log(`🛡️ [TELEGRAM DEDUPE] Auto-reply already sent to chat ${chatId} within 15s. Skipping duplicate.`);
          return;
        }
        this.lastAutoReplyPerChat.set(chatId, Date.now());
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
        this.sendMessage(chatId, replyText, 'ChateChat Bot', replyMarkup).catch((e) =>
          console.warn('⚠️ Telegram auto-reply warning:', e)
        );
      }
    }
  }

  /**
   * Relay / Forward raw Telegram Update to external bot server
   */
  private async forwardUpdateToExternalBot(update: any, forwardUrl: string) {
    try {
      console.log(`🔄 [TELEGRAM RELAY] Forwarding raw update to: ${forwardUrl}`);
      const res = await fetch(forwardUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'ChateChat-Relay/1.0',
          'X-ChateChat-Relay': 'true',
        },
        body: JSON.stringify(update),
        signal: AbortSignal.timeout(10000),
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
                await this.sendMessage(targetChat, replyText, data.bot_name || 'AI Bot', data.reply_markup);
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

  public clearChats(organizationId?: string) {
    try {
      if (!fs.existsSync(CHATS_FILE)) return;
      if (!organizationId || organizationId === 'all') {
        fs.writeFileSync(CHATS_FILE, JSON.stringify({}, null, 2), 'utf-8');
        PersistentStore.set('telegram_chats', {}).catch(() => {});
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
      PersistentStore.set('telegram_chats', history).catch(() => {});
    } catch (e) {
      console.warn('⚠️ Could not clear chats in telegram-chats.json:', e);
    }
  }

  public markAsRead(targetId: string) {
    try {
      if (!fs.existsSync(CHATS_FILE)) return;
      const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
      const convId = targetId.startsWith('conv_') ? targetId : `conv_tg_${targetId}`;
      if (history[convId] && history[convId].conv) {
        history[convId].conv.unreadCount = 0;
        fs.writeFileSync(CHATS_FILE, JSON.stringify(history, null, 2), 'utf-8');
        PersistentStore.set('telegram_chats', history).catch(() => {});
      }
    } catch (e) {
      console.warn('⚠️ Could not mark chat as read:', e);
    }
  }

  public resolveConversation(targetId: string) {
    try {
      const convId = targetId.startsWith('conv_') ? targetId : `conv_tg_${targetId}`;
      if (!fs.existsSync(CHATS_FILE)) {
        return { success: true, convId, status: 'RESOLVED' };
      }
      const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
      let orgId = this.config?.organizationId || 'org_royal';
      if (history[convId] && history[convId].conv) {
        history[convId].conv.status = 'RESOLVED';
        history[convId].conv.handoverStatus = 'BOT_HANDLING';
        history[convId].conv.unreadCount = 0;
        if (history[convId].conv.organizationId) {
          orgId = history[convId].conv.organizationId;
        }
        fs.writeFileSync(CHATS_FILE, JSON.stringify(history, null, 2), 'utf-8');
        PersistentStore.set('telegram_chats', history).catch(() => {});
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

  public reopenConversation(targetId: string) {
    try {
      const convId = targetId.startsWith('conv_') ? targetId : `conv_tg_${targetId}`;
      if (!fs.existsSync(CHATS_FILE)) {
        return { success: true, convId, status: 'ACTIVE' };
      }
      const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
      if (history[convId] && history[convId].conv) {
        history[convId].conv.status = 'ACTIVE';
        fs.writeFileSync(CHATS_FILE, JSON.stringify(history, null, 2), 'utf-8');
        PersistentStore.set('telegram_chats', history).catch(() => {});
      }
      return { success: true, convId, status: 'ACTIVE' };
    } catch (e) {
      console.warn('⚠️ Could not reopen conversation:', e);
      return { success: false, convId: targetId, status: 'ACTIVE' };
    }
  }

  public deleteConversation(targetId: string) {
    try {
      const convId = targetId.startsWith('conv_') ? targetId : `conv_tg_${targetId}`;
      if (fs.existsSync(CHATS_FILE)) {
        const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
        if (history[convId]) {
          delete history[convId];
          fs.writeFileSync(CHATS_FILE, JSON.stringify(history, null, 2), 'utf-8');
          PersistentStore.set('telegram_chats', history).catch(() => {});
        }
      }
      if (prisma && typeof prisma.conversation?.deleteMany === 'function') {
        prisma.conversation.deleteMany({ where: { id: convId } }).catch(() => {});
      }
      return { success: true, convId };
    } catch (e) {
      console.warn('⚠️ Could not delete conversation:', e);
      return { success: false, convId: targetId };
    }
  }

  public updateCustomerInfo(
    targetId: string,
    updates: { name?: string; phone?: string; address?: string; city?: string; notes?: string; tags?: string[] }
  ) {
    try {
      const convId = targetId.startsWith('conv_') ? targetId : `conv_tg_${targetId}`;
      if (!fs.existsSync(CHATS_FILE)) {
        return { success: false, error: 'Conversation store not found' };
      }
      const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
      if (!history[convId] || !history[convId].conv) {
        return { success: false, error: 'Conversation not found' };
      }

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
      PersistentStore.set('telegram_chats', history).catch(() => {});

      if (prisma && typeof prisma.customer?.updateMany === 'function' && nextCust.id) {
        prisma.customer
          .updateMany({
            where: { id: nextCust.id },
            data: {
              ...(updates.phone !== undefined ? { phone: updates.phone } : {}),
              ...(updates.address !== undefined ? { address: updates.address } : {}),
              ...(updates.city !== undefined ? { city: updates.city } : {}),
            },
          })
          .catch(() => {});
      }

      return { success: true, customer: nextCust };
    } catch (e: any) {
      console.warn('⚠️ Could not update customer info:', e?.message);
      return { success: false, error: e?.message };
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
      if (this.chatsRestoredFromDb) {
        PersistentStore.set('telegram_chats', history).catch(() => {});
      } else {
        this.dbReadyPromise
          .then(() => {
            try {
              if (fs.existsSync(CHATS_FILE)) {
                const latest = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
                PersistentStore.set('telegram_chats', latest).catch(() => {});
              }
            } catch {}
          })
          .catch(() => {});
      }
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

  public getSavedConversation(convId: string): any | null {
    try {
      if (fs.existsSync(CHATS_FILE)) {
        const history = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf-8'));
        return history[convId]?.conv ? this.ensureValidConv(convId, history[convId].conv) : null;
      }
    } catch {}
    return null;
  }

  public setHandoverStatus(
    chatId: string,
    status: 'BOT_HANDLING' | 'TRANSFERRED_TO_AGENT' | 'RESOLVED',
    agentName?: string,
    isAutoHandback?: boolean
  ) {
    const convId = `conv_tg_${chatId}`;
    const nowIso = new Date().toISOString();
    const updatePayload: any = { handoverStatus: status };
    if (agentName) updatePayload.assignedAgentName = agentName;
    if (status === 'TRANSFERRED_TO_AGENT') updatePayload.lastAgentMessageAt = nowIso;

    const sysMsg = {
      id: `sys_${Date.now()}`,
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
    this.saveMessageToHistory(convId, updatePayload, sysMsg);

    if (this.io) {
      const orgId = (this.config?.organizationId || 'org_royal').toLowerCase().trim();
      this.io.to(`org:${orgId}`).emit('chat:incoming_message', {
        conversation: { id: convId, handoverStatus: status },
        message: sysMsg,
      });
    }

    return { success: true, handoverStatus: status };
  }

  /**
   * Record external AI / Bot outbound replies directly into ChateChat conversation history
   */
  public recordBotReply(chatId: string, text: string, botName = 'AI Bot', organizationId?: string) {
    const convId = `conv_tg_${chatId}`;
    const nowIso = new Date().toISOString();
    const botMsg = {
      id: `msg_bot_${Date.now()}`,
      conversationId: convId,
      senderType: 'BOT',
      senderName: botName,
      type: 'TEXT',
      content: text,
      isInternal: false,
      createdAt: nowIso,
    };
    this.saveMessageToHistory(convId, { lastMessageSnippet: text, lastMessageAt: nowIso }, botMsg);

    if (this.io) {
      const orgId = (organizationId || this.config?.organizationId || 'org_royal').toLowerCase().trim();
      const payload = {
        conversation: { id: convId, lastMessageSnippet: text, lastMessageAt: nowIso },
        message: botMsg,
        conversationId: convId,
      };
      this.io.to(`org:${orgId}`).emit('chat:outgoing_message', payload);
    }

    return { success: true };
  }

  /**
   * Send outbound reply directly to the customer on Telegram!
   */
  public async sendMessage(
    chatId: string,
    text: string,
    agentName: string = 'ChateChat Bot',
    replyMarkup?: any,
    clientMessageId?: string
  ): Promise<{ success: boolean; externalMessageId?: string; clientMessageId?: string; error?: string }> {
    const convId = `conv_tg_${chatId}`;
    const savedConv = this.getSavedConversation(convId);
    const botCfg = this.getBotConfigForOrg(savedConv?.organizationId) || this.config;

    if (!botCfg?.token) {
      return { success: false, error: 'Telegram Bot is not connected or active' };
    }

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
      console.log(`📤 [TELEGRAM OUTBOUND] Sending reply to Chat ID [${chatId}] via @${botCfg.username}: "${text.slice(0, 50)}..."`);
      const bodyPayload: any = {
        chat_id: chatId,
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
        console.warn(`⏳ [TELEGRAM RATE LIMIT 429] Waiting ${retryAfterMs}ms before retrying for Chat [${chatId}]...`);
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
          chat_id: chatId,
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

        const outId = data.result?.message_id ? `msg_agent_${data.result.message_id}` : `msg_agent_${Date.now()}`;
        const agentMsg = {
          id: outId,
          clientMessageId,
          conversationId: convId,
          senderType: isHumanAgent ? 'AGENT' : 'BOT',
          senderName: agentName,
          type: 'TEXT',
          content: text,
          isInternal: false,
          createdAt: nowIso,
        };

        const convUpdates: any = {
          lastMessageSnippet: text,
          lastMessageAt: nowIso,
        };
        if (isHumanAgent) {
          convUpdates.handoverStatus = 'TRANSFERRED_TO_AGENT';
          convUpdates.assignedAgentName = agentName;
          convUpdates.lastAgentMessageAt = nowIso;
        }

        this.saveMessageToHistory(convId, convUpdates, agentMsg);

        if (this.io) {
          const targetOrg = (botCfg.organizationId || savedConv?.organizationId || 'org_royal').toLowerCase().trim();
          const payload = {
            conversation: { id: convId, organizationId: targetOrg, lastMessageSnippet: text, lastMessageAt: nowIso, handoverStatus: convUpdates.handoverStatus || 'BOT_HANDLING' },
            message: agentMsg,
            conversationId: convId,
            clientMessageId,
          };
          this.io.to(`org:${targetOrg}`).emit('chat:outgoing_message', payload);
        }

        return {
          success: true,
          externalMessageId: data.result?.message_id?.toString(),
          clientMessageId,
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
