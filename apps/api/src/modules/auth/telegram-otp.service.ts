import crypto from 'crypto';
import { StoredUser, userStore } from './user-store.service';
import { telegramFetch } from '../webhooks/telegram-polling.service';

export type OtpPurpose = 'SIGNUP' | 'RESET_PASSWORD' | 'LINK_PROFILE';

export interface PendingSignupData {
  name: string;
  shopName: string;
  email: string;
  phone: string;
  password: string;
}

interface OtpSession {
  token: string;
  purpose: OtpPurpose;
  code: string;
  expiresAt: number;
  attempts: number;
  dispatched: boolean;
  dispatchedAt?: number;
  linked?: boolean;
  telegramChatId?: string;
  telegramUsername?: string;
  userId?: string;
  identifierKey?: string;
  pendingSignup?: PendingSignupData;
}

const OTP_TTL_MS = 5 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

function timingSafeCodeEqual(inputCode: string, expectedCode: string): boolean {
  const a = Buffer.from(inputCode.trim(), 'utf8');
  const b = Buffer.from(expectedCode.trim(), 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

class TelegramOtpService {
  private botId: string | null = null;
  private botUsername: string | null = null;
  private botFirstName: string | null = null;
  private configured = false;
  private pollingActive = false;
  private pollingOffset = 0;

  private sessionsByToken = new Map<string, OtpSession>();
  private latestTokenByKey = new Map<string, string>();
  private processedUpdateIds = new Set<number>();

  private getToken(): string {
    return (process.env.TELEGRAM_OTP_BOT_TOKEN || '').trim();
  }

  private getApiBase(): string {
    return (process.env.TELEGRAM_API_BASE_URL || 'https://api.telegram.org').trim().replace(/\/+$/, '');
  }

  private getAppBaseUrl(): string {
    return (
      process.env.APP_BASE_URL ||
      process.env.RENDER_EXTERNAL_URL ||
      'https://chatechat.onrender.com'
    )
      .trim()
      .replace(/\/+$/, '');
  }

  public isConfigured(): boolean {
    return Boolean(this.getToken() && this.configured && this.botUsername);
  }

  public hasToken(): boolean {
    return Boolean(this.getToken());
  }

  public getBotUsername(): string | null {
    return this.botUsername ? `@${this.botUsername}` : null;
  }

  public getWebhookSecret(): string {
    const token = this.getToken();
    if (!token) return '';
    return crypto
      .createHmac('sha256', token)
      .update('chatechat_otp_webhook_v1')
      .digest('hex')
      .slice(0, 48);
  }

  public verifyWebhookSecret(provided?: string): boolean {
    const expected = this.getWebhookSecret();
    if (!expected) return false;
    if (!provided || typeof provided !== 'string') return false;
    const a = Buffer.from(provided.trim(), 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  private async callTelegram(method: string, body?: any): Promise<any> {
    const token = this.getToken();
    if (!token) throw new Error('TELEGRAM_OTP_BOT_TOKEN not configured');
    const url = `${this.getApiBase()}/bot${token}/${method}`;
    const opts: RequestInit = body
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      : { method: 'GET' };

    if (url.startsWith('https://')) {
      return telegramFetch(url, body ? { method: 'POST', body } : { method: 'GET' });
    }
    const res = await fetch(url, opts);
    return res.json();
  }

  public async init(): Promise<void> {
    const token = this.getToken();
    if (!token) {
      console.log('ℹ️ [TELEGRAM OTP] TELEGRAM_OTP_BOT_TOKEN not set; Telegram OTP bot disabled.');
      this.configured = false;
      return;
    }

    try {
      const me = await this.callTelegram('getMe');
      if (!me?.ok || !me?.result) {
        console.warn('⚠️ [TELEGRAM OTP] getMe failed:', me?.description || 'Unknown error');
        this.configured = false;
        return;
      }

      this.botId = String(me.result.id);
      this.botUsername = me.result.username || null;
      this.botFirstName = me.result.first_name || 'ChateChat OTP Bot';
      this.configured = Boolean(this.botUsername);
      console.log(`🔐 [TELEGRAM OTP] Verified OTP Bot: @${this.botUsername} (id=${this.botId})`);

      const isProd =
        process.env.RENDER === 'true' ||
        Boolean(process.env.RENDER_EXTERNAL_URL) ||
        process.env.NODE_ENV === 'production';

      if (isProd) {
        const webhookUrl = `${this.getAppBaseUrl()}/api/v1/auth/telegram-otp/webhook`;
        const hookRes = await this.callTelegram('setWebhook', {
          url: webhookUrl,
          secret_token: this.getWebhookSecret(),
          allowed_updates: ['message'],
          drop_pending_updates: false,
        }).catch(() => null);

        if (hookRes?.ok) {
          console.log(`📡 [TELEGRAM OTP] Webhook active at ${webhookUrl}`);
          return;
        }
        console.warn('⚠️ [TELEGRAM OTP] setWebhook failed; falling back to getUpdates polling:', hookRes?.description);
      }

      if (process.env.DISABLE_TELEGRAM_POLLING !== 'true') {
        await this.callTelegram('deleteWebhook', { drop_pending_updates: false }).catch(() => {});
        this.startPollingLoop();
      }
    } catch (err: any) {
      console.warn('⚠️ [TELEGRAM OTP] Init warning:', err?.message);
    }
  }

  private startPollingLoop() {
    if (this.pollingActive) return;
    this.pollingActive = true;
    console.log(`🔄 [TELEGRAM OTP] Starting lightweight getUpdates polling for @${this.botUsername}...`);

    (async () => {
      while (this.pollingActive && this.getToken()) {
        try {
          const url = `${this.getApiBase()}/bot${this.getToken()}/getUpdates?offset=${this.pollingOffset}&timeout=25&allowed_updates=${encodeURIComponent(
            JSON.stringify(['message'])
          )}`;
          const res = await fetch(url);
          const data = (await res.json()) as any;
          if (data?.ok && Array.isArray(data.result)) {
            for (const upd of data.result) {
              this.pollingOffset = Math.max(this.pollingOffset, Number(upd.update_id) + 1);
              await this.handleUpdate(upd).catch(() => {});
            }
          } else {
            await new Promise((r) => setTimeout(r, 3000));
          }
        } catch {
          await new Promise((r) => setTimeout(r, 4000));
        }
      }
    })().catch(() => {});
  }

  private pruneExpiredSessions() {
    const now = Date.now();
    for (const [token, session] of this.sessionsByToken.entries()) {
      if (session.expiresAt + 60000 < now) {
        this.sessionsByToken.delete(token);
      }
    }
    for (const [k, tok] of this.latestTokenByKey.entries()) {
      if (!this.sessionsByToken.has(tok)) {
        this.latestTokenByKey.delete(k);
      }
    }
    if (this.processedUpdateIds.size > 1000) {
      this.processedUpdateIds.clear();
    }
  }

  public createSignupSession(payload: PendingSignupData) {
    this.pruneExpiredSessions();
    const token = crypto.randomBytes(8).toString('hex');
    const code = crypto.randomInt(100000, 999999).toString();
    const idKey = `SIGNUP:${(payload.email || payload.phone).trim().toLowerCase()}`;

    const session: OtpSession = {
      token,
      purpose: 'SIGNUP',
      code,
      expiresAt: Date.now() + OTP_TTL_MS,
      attempts: 0,
      dispatched: false,
      identifierKey: idKey,
      pendingSignup: payload,
    };

    this.sessionsByToken.set(token, session);
    this.latestTokenByKey.set(idKey, token);

    return {
      sessionToken: token,
      botUsername: this.getBotUsername(),
      telegramDeepLink: `https://t.me/${this.botUsername}?start=otp_${token}`,
      expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
    };
  }

  public createProfileLinkSession(userId: string, _userName?: string) {
    this.pruneExpiredSessions();
    const token = crypto.randomBytes(8).toString('hex');
    const session: OtpSession = {
      token,
      purpose: 'LINK_PROFILE',
      code: '',
      expiresAt: Date.now() + OTP_TTL_MS,
      attempts: 0,
      dispatched: false,
      linked: false,
      userId,
    };

    this.sessionsByToken.set(token, session);
    return {
      sessionToken: token,
      botUsername: this.getBotUsername(),
      telegramDeepLink: `https://t.me/${this.botUsername}?start=link_${token}`,
      expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
    };
  }

  public async createResetSession(user: StoredUser): Promise<{
    ok: boolean;
    sessionToken?: string;
    recipient?: string;
    expiresInSeconds?: number;
    error?: string;
  }> {
    this.pruneExpiredSessions();
    if (!user.telegramChatId) {
      return { ok: false, error: 'TELEGRAM_NOT_LINKED' };
    }

    const token = crypto.randomBytes(8).toString('hex');
    const code = crypto.randomInt(100000, 999999).toString();
    const sendResult = await this.sendDirectOtp(user.telegramChatId, code, 'RESET_PASSWORD', user.name);
    if (!sendResult.ok) {
      return {
        ok: false,
        error:
          sendResult.description ||
          `Telegram Bot (${this.getBotUsername() || 'OTP Bot'}) ထံ စာပို့၍ မရပါ။ Bot ကို Block ထားခြင်း မရှိကြောင်း စစ်ဆေးပါ`,
      };
    }

    const idKey = `RESET_PASSWORD:${user.email.trim().toLowerCase()}`;
    const session: OtpSession = {
      token,
      purpose: 'RESET_PASSWORD',
      code,
      expiresAt: Date.now() + OTP_TTL_MS,
      attempts: 0,
      dispatched: true,
      dispatchedAt: Date.now(),
      telegramChatId: user.telegramChatId,
      telegramUsername: user.telegramUsername,
      userId: user.id,
      identifierKey: idKey,
    };

    this.sessionsByToken.set(token, session);
    this.latestTokenByKey.set(idKey, token);

    return {
      ok: true,
      sessionToken: token,
      recipient: user.telegramUsername || 'Telegram Account',
      expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
    };
  }

  public getSessionStatus(token: string) {
    this.pruneExpiredSessions();
    const clean = (token || '').trim();
    const session = clean ? this.sessionsByToken.get(clean) : undefined;
    if (!session) {
      return { exists: false, expired: true, dispatched: false, linked: false, telegramUsername: null };
    }
    const expired = session.expiresAt < Date.now();
    return {
      exists: true,
      expired,
      dispatched: Boolean(session.dispatched),
      linked: Boolean(session.linked),
      telegramUsername: session.telegramUsername || null,
    };
  }

  public verifySignupOtp(
    sessionToken: string | undefined,
    identifier: string | undefined,
    code: string
  ):
    | { ok: true; pendingSignup: PendingSignupData; telegramChatId: string; telegramUsername?: string }
    | { ok: false; status: number; code: string; error: string } {
    this.pruneExpiredSessions();
    const tok =
      (sessionToken || '').trim() ||
      (identifier ? this.latestTokenByKey.get(`SIGNUP:${identifier.trim().toLowerCase()}`) || '' : '');
    const session = tok ? this.sessionsByToken.get(tok) : undefined;

    if (!session || session.purpose !== 'SIGNUP' || session.expiresAt < Date.now()) {
      if (tok) this.sessionsByToken.delete(tok);
      return {
        ok: false,
        status: 400,
        code: 'OTP_EXPIRED',
        error: 'OTP ကုဒ် သက်တမ်းကုန်ဆုံးသွားပါပြီ။ ကုဒ်အသစ် ပြန်လည်တောင်းဆိုပါ',
      };
    }

    if (session.attempts >= MAX_OTP_ATTEMPTS) {
      this.sessionsByToken.delete(session.token);
      return {
        ok: false,
        status: 429,
        code: 'OTP_TOO_MANY_ATTEMPTS',
        error: 'OTP မှားယွင်းမှု အကြိမ်ရေ များသွားပါသဖြင့် ကုဒ်အသစ် ပြန်လည်တောင်းဆိုပါ',
      };
    }

    if (!session.dispatched || !session.telegramChatId) {
      return {
        ok: false,
        status: 400,
        code: 'OTP_NOT_DISPATCHED',
        error: 'Telegram Bot ကို ဖွင့်ပြီး Start နှိပ်၍ ၆ လုံး OTP ကုဒ်ကို အရင်ရယူပါ',
      };
    }

    if (!timingSafeCodeEqual(code, session.code)) {
      session.attempts += 1;
      return {
        ok: false,
        status: 400,
        code: 'INVALID_OTP',
        error: 'Verification Code မှားယွင်းနေပါသည်',
      };
    }

    this.sessionsByToken.delete(session.token);
    if (session.identifierKey) this.latestTokenByKey.delete(session.identifierKey);

    return {
      ok: true,
      pendingSignup: session.pendingSignup!,
      telegramChatId: session.telegramChatId,
      telegramUsername: session.telegramUsername,
    };
  }

  public verifyResetOtp(
    sessionToken: string | undefined,
    identifier: string | undefined,
    code: string
  ):
    | { ok: true; userId: string }
    | { ok: false; status: number; code: string; error: string } {
    this.pruneExpiredSessions();
    let tok = (sessionToken || '').trim();
    if (!tok && identifier) {
      const user = userStore.findByIdentifier(identifier);
      const idKey = user ? `RESET_PASSWORD:${user.email.trim().toLowerCase()}` : '';
      if (idKey) tok = this.latestTokenByKey.get(idKey) || '';
    }
    const session = tok ? this.sessionsByToken.get(tok) : undefined;

    if (!session || session.purpose !== 'RESET_PASSWORD' || session.expiresAt < Date.now() || !session.userId) {
      if (tok) this.sessionsByToken.delete(tok);
      return {
        ok: false,
        status: 400,
        code: 'OTP_EXPIRED',
        error: 'OTP ကုဒ် သက်တမ်းကုန်ဆုံးသွားပါပြီ။ ကုဒ်အသစ် ပြန်လည်တောင်းဆိုပါ',
      };
    }

    if (session.attempts >= MAX_OTP_ATTEMPTS) {
      this.sessionsByToken.delete(session.token);
      return {
        ok: false,
        status: 429,
        code: 'OTP_TOO_MANY_ATTEMPTS',
        error: 'OTP မှားယွင်းမှု အကြိမ်ရေ များသွားပါသဖြင့် ကုဒ်အသစ် ပြန်လည်တောင်းဆိုပါ',
      };
    }

    if (!timingSafeCodeEqual(code, session.code)) {
      session.attempts += 1;
      return {
        ok: false,
        status: 400,
        code: 'INVALID_OTP',
        error: 'OTP Code မှားယွင်းနေပါသည်',
      };
    }

    this.sessionsByToken.delete(session.token);
    if (session.identifierKey) this.latestTokenByKey.delete(session.identifierKey);
    return { ok: true, userId: session.userId };
  }

  private async sendTelegramText(chatId: string, text: string): Promise<{ ok: boolean; description?: string }> {
    try {
      const data = await this.callTelegram('sendMessage', {
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
      });
      return { ok: Boolean(data?.ok), description: data?.description };
    } catch (err: any) {
      return { ok: false, description: err?.message || 'Telegram request failed' };
    }
  }

  private async sendDirectOtp(
    chatId: string,
    code: string,
    purpose: 'SIGNUP' | 'RESET_PASSWORD',
    name?: string
  ): Promise<{ ok: boolean; description?: string }> {
    const safeName = (name || 'User').replace(/[<>&]/g, '');
    const title =
      purpose === 'SIGNUP'
        ? '🔐 <b>ChateChat အကောင့်သစ် Verification OTP</b>'
        : '🔑 <b>ChateChat စကားဝှက် ပြန်ယူရန် (Reset Password OTP)</b>';

    const msg = `${title}

မင်္ဂလာပါ <b>${safeName}</b> ခင်ဗျာ 🙏
သင်၏ ၆ လုံးပါ OTP ကုဒ်မှာ —

👉 <code>${code}</code>

⏳ ဤကုဒ်သည် <b>၅ မိနစ်</b> အတွင်းသာ အသုံးပြုနိုင်ပါသည်။
🛡️ လုံခြုံရေးအရ ဤကုဒ်ကို မည်သူ့ကိုမျှ မျှဝေခြင်းမပြုပါနှင့်။`;

    return this.sendTelegramText(chatId, msg);
  }

  public async handleUpdate(update: any): Promise<void> {
    if (!update) return;
    if (typeof update.update_id === 'number') {
      if (this.processedUpdateIds.has(update.update_id)) return;
      this.processedUpdateIds.add(update.update_id);
    }

    const msg = update.message;
    if (!msg || !msg.chat) return;

    const chatId = String(msg.chat.id);
    const text = (msg.text || '').trim();
    const username = msg.from?.username ? `@${msg.from.username}` : '';

    const otpMatch = text.match(/^\/start(?:@\S+)?\s+otp_([a-f0-9]+)$/i);
    if (otpMatch && otpMatch[1]) {
      const token = otpMatch[1].trim();
      const session = this.sessionsByToken.get(token);
      if (!session || session.purpose !== 'SIGNUP' || session.expiresAt < Date.now()) {
        await this.sendTelegramText(
          chatId,
          '⚠️ ဤ OTP Session သည် သက်တမ်းကုန်ဆုံးသွားပါပြီ။ ChateChat App ထဲသို့ ပြန်သွားပြီး OTP အသစ် ထပ်မံတောင်းဆိုပေးပါ။'
        );
        return;
      }

      session.telegramChatId = chatId;
      if (username) session.telegramUsername = username;

      const sent = await this.sendDirectOtp(chatId, session.code, 'SIGNUP', session.pendingSignup?.name);
      if (sent.ok) {
        session.dispatched = true;
        session.dispatchedAt = Date.now();
        console.log(`✅ [TELEGRAM OTP] Dispatched signup OTP for session ${token} to chat ${chatId}`);
      }
      return;
    }

    const linkMatch = text.match(/^\/start(?:@\S+)?\s+link_([a-f0-9]+)$/i);
    if (linkMatch && linkMatch[1]) {
      const token = linkMatch[1].trim();
      const session = this.sessionsByToken.get(token);
      if (!session || session.purpose !== 'LINK_PROFILE' || session.expiresAt < Date.now() || !session.userId) {
        await this.sendTelegramText(
          chatId,
          '⚠️ ဤချိတ်ဆက်မှု Link သည် သက်တမ်းကုန်ဆုံးသွားပါပြီ။ Profile ထဲမှတစ်ဆင့် ခလုတ်အသစ် ပြန်နှိပ်ပေးပါ။'
        );
        return;
      }

      await userStore.ready;
      userStore.updateUser(session.userId, {
        telegramChatId: chatId,
        ...(username ? { telegramUsername: username } : {}),
      });
      session.linked = true;
      session.telegramChatId = chatId;
      if (username) session.telegramUsername = username;

      await this.sendTelegramText(
        chatId,
        '✅ <b>ChateChat အကောင့်နှင့် Telegram ကို အောင်မြင်စွာ ချိတ်ဆက်ပြီးပါပြီ!</b>\n\nနောက်ပိုင်း စကားဝှက်မေ့ပါက ဤ Telegram ဆီသို့ OTP ကုဒ် တိုက်ရိုက်ပေးပို့ပေးပါမည်။'
      );
      console.log(`🔗 [TELEGRAM OTP] Linked profile user=${session.userId} to chat ${chatId}`);
      return;
    }

    if (/^\/start/i.test(text)) {
      await this.sendTelegramText(
        chatId,
        '👋 <b>ChateChat Official OTP Verification Bot</b> မှ ကြိုဆိုပါသည်!\n\nအကောင့်သစ်ဖွင့်ရန် သို့မဟုတ် Telegram ချိတ်ဆက်ရန် ChateChat App ရှိ <b>Telegram Bot ဖွင့်မည်</b> ခလုတ်ကို နှိပ်၍ ဝင်ရောက်ပေးပါ။'
      );
    }
  }
}

export const telegramOtpService = new TelegramOtpService();
