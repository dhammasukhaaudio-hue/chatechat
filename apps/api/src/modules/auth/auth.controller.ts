import { Request, Response, Router } from 'express';
import {
  userStore,
  verifyPassword,
  needsPasswordRehash,
  sanitizeUser,
  StoredUser,
} from './user-store.service';
import {
  AuthTokenPayload,
  isSystemAdmin,
  requireAuth,
  signAuthToken,
} from './jwt.service';
import { telegramOtpService } from './telegram-otp.service';

export const authRouter = Router();

function buildAuthPayload(user: StoredUser): AuthTokenPayload {
  const orgId =
    user.organizationId ||
    (user.userType === 'SYSTEM'
      ? 'org_royal'
      : `org_${user.name.toLowerCase().replace(/[^a-z0-9]/g, '_')}`);

  return {
    userId: user.id,
    email: user.email,
    name: user.name,
    role: (user.role || 'AGENT').toUpperCase(),
    userType: user.userType === 'SYSTEM' ? 'SYSTEM' : 'APP',
    organizationId: orgId,
  };
}

function formatUserResponse(user: StoredUser) {
  const safe = sanitizeUser(user);
  const orgId =
    safe.organizationId ||
    (safe.userType === 'SYSTEM'
      ? 'org_royal'
      : `org_${safe.name.toLowerCase().replace(/[^a-z0-9]/g, '_')}`);

  return {
    id: safe.id,
    name: safe.name,
    email: safe.email,
    phone: safe.phone || '',
    role: safe.role,
    userType: safe.userType || 'APP',
    status: safe.status,
    telegramUsername: safe.telegramUsername || '',
    telegramLinked: Boolean(safe.telegramChatId),
    shopName: safe.shopName || `${safe.name}'s Shop`,
    organizationId: orgId,
    organizationName: safe.shopName || `${safe.name}'s Shop`,
  };
}

/**
 * 0. Telegram OTP Bot Status, Webhook Callback, Session Poll & Profile Link
 */
authRouter.get('/telegram-otp/status', (_req: Request, res: Response) => {
  return res.json({
    success: true,
    configured: telegramOtpService.isConfigured(),
    botUsername: telegramOtpService.getBotUsername(),
  });
});

authRouter.post('/telegram-otp/webhook', (req: Request, res: Response) => {
  const providedSecret = (req.headers['x-telegram-bot-api-secret-token'] || '').toString();
  if (!telegramOtpService.verifyWebhookSecret(providedSecret)) {
    return res.status(403).json({ ok: false, error: 'Invalid Telegram OTP webhook secret' });
  }
  res.status(200).json({ ok: true });
  telegramOtpService.handleUpdate(req.body).catch((e) => {
    console.warn('⚠️ [TELEGRAM OTP WEBHOOK] Error:', e?.message);
  });
});

authRouter.get('/otp-status', (req: Request, res: Response) => {
  const token = String(req.query.token || '').trim();
  return res.json({
    success: true,
    ...telegramOtpService.getSessionStatus(token),
  });
});

authRouter.post('/telegram/link-request', requireAuth, async (req: Request, res: Response) => {
  await userStore.ready;
  const authUser = (req as any).authUser as AuthTokenPayload;
  if (!telegramOtpService.isConfigured()) {
    return res.status(503).json({
      success: false,
      error: 'Telegram OTP Bot ကို Render တွင် ချိတ်ဆက်မထားရသေးပါ (TELEGRAM_OTP_BOT_TOKEN စစ်ဆေးပါ)',
    });
  }
  const sessionInfo = telegramOtpService.createProfileLinkSession(authUser.userId, authUser.name);
  return res.json({
    success: true,
    ...sessionInfo,
    message: `Telegram Bot (${sessionInfo.botUsername}) ကို ဖွင့်ပြီး Start နှိပ်၍ ချိတ်ဆက်ပါ`,
  });
});

/**
 * 1. Admin Login (Backend Portal)
 * Strictly verified against userStore (SYSTEM + SUPER_ADMIN/ADMIN role)
 */
authRouter.post('/admin/login', async (req: Request, res: Response) => {
  await userStore.ready;
  const { username, password } = req.body || {};

  if (!username || !password) {
    return res.status(400).json({
      success: false,
      error: 'Username နှင့် Password ထည့်သွင်းရန် လိုအပ်ပါသည်',
    });
  }

  const cleanUsername = username.toString().trim().toLowerCase();
  const cleanPass = password.toString().trim();

  let stored = userStore.findByIdentifier(cleanUsername);
  if (!stored && cleanUsername === 'admin') {
    stored = userStore.findByIdentifier('admin@chatechat.com');
  }

  const isPrivilegedRole =
    stored &&
    stored.userType === 'SYSTEM' &&
    ['SUPER_ADMIN', 'ADMIN'].includes((stored.role || '').toUpperCase());

  if (stored && isPrivilegedRole && verifyPassword(cleanPass, stored.passwordHash)) {
    if (needsPasswordRehash(stored.passwordHash)) {
      userStore.updatePassword(stored.id, cleanPass);
    }

    const token = signAuthToken(buildAuthPayload(stored));
    return res.json({
      success: true,
      token,
      admin: {
        id: stored.id,
        username: stored.email,
        name: stored.name,
        role: stored.role,
        userType: stored.userType,
        organizationId: stored.organizationId || 'org_royal',
      },
    });
  }

  return res.status(401).json({
    success: false,
    error: 'ဝင်ရောက်ခွင့် မအောင်မြင်ပါ။ Username နှင့် Password ကို မှန်ကန်စွာ ထည့်သွင်းပါ',
  });
});

/**
 * 2. Frontend User Login (Username / Email / Phone + Password)
 */
authRouter.post('/login', async (req: Request, res: Response) => {
  await userStore.ready;
  const identifier = (req.body?.identifier || req.body?.username || '').toString().trim();
  const password = (req.body?.password || '').toString().trim();

  if (!identifier || !password) {
    return res.status(400).json({
      success: false,
      error: 'Username, Email သို့မဟုတ် Phone နံပါတ် နှင့် Password ထည့်သွင်းရန် လိုအပ်ပါသည်',
    });
  }

  const cleanId = identifier.toLowerCase();
  let matched = userStore.findByIdentifier(cleanId);
  if (!matched && cleanId === 'admin') {
    matched = userStore.findByIdentifier('admin@chatechat.com');
  }

  if (matched) {
    const isPasswordValid = verifyPassword(password, matched.passwordHash);
    if (!isPasswordValid) {
      return res.status(401).json({
        success: false,
        error: 'စကားဝှက် (Password) မှားယွင်းနေပါသည်။ စကားဝှက် မေ့သွားပါက OTP ဖြင့် ပြန်လည်ရယူနိုင်ပါသည်',
      });
    }

    // Transparently upgrade legacy PBKDF2 hash to salted scrypt on successful login
    if (needsPasswordRehash(matched.passwordHash)) {
      userStore.updatePassword(matched.id, password);
    }

    const token = signAuthToken(buildAuthPayload(matched));
    return res.json({
      success: true,
      message: `${matched.name} အကောင့်ဖြင့် အောင်မြင်စွာ ဝင်ရောက်ပါသည်`,
      token,
      user: formatUserResponse(matched),
    });
  }

  return res.status(401).json({
    success: false,
    error: 'အကောင့် ရှာမတွေ့ပါခင်ဗျာ။ အသုံးပြုသူအမည်၊ Email သို့မဟုတ် Phone နံပါတ်ကို မှန်ကန်စွာ ရိုက်ထည့်ပါ',
  });
});

/**
 * 2b. Direct Shop Owner Registration (Blocked when Telegram OTP Bot is configured)
 */
authRouter.post('/register', async (req: Request, res: Response) => {
  await userStore.ready;
  if (telegramOtpService.isConfigured()) {
    return res.status(400).json({
      success: false,
      code: 'OTP_REQUIRED',
      error: 'အကောင့်သစ်ဖွင့်ရန် Telegram OTP ဖြင့် အတည်ပြုရန် လိုအပ်ပါသည်',
    });
  }

  const { name, shopName, email, phone, password } = req.body || {};

  const cleanName = (name || '').toString().trim();
  const cleanEmail = (email || '').toString().trim().toLowerCase();
  const cleanPhone = (phone || '').toString().trim();
  const cleanPass = (password || '').toString();

  if (!cleanName || (!cleanEmail && !cleanPhone) || !cleanPass) {
    return res.status(400).json({
      success: false,
      error: 'အမည်၊ Email (သို့မဟုတ် Phone) နှင့် စကားဝှက် ထည့်သွင်းရန် လိုအပ်ပါသည်',
    });
  }

  if (cleanPass.length < 6) {
    return res.status(400).json({
      success: false,
      error: 'စကားဝှက်သည် အနည်းဆုံး စာလုံး ၆ လုံး ရှိရပါမည်',
    });
  }

  const effectiveEmail = cleanEmail || `${cleanPhone.replace(/[^0-9]/g, '')}@chatechat.com`;
  if (userStore.findByIdentifier(effectiveEmail) || (cleanPhone && userStore.findByIdentifier(cleanPhone))) {
    return res.status(409).json({
      success: false,
      error: 'ဤ Email သို့မဟုတ် ဖုန်းနံပါတ်ဖြင့် အကောင့်ရှိပြီးသား ဖြစ်ပါသည်',
    });
  }

  const shop = (shopName || `${cleanName}'s Shop`).toString().trim();
  const baseSlug = cleanName.toLowerCase().replace(/[^a-z0-9]/g, '_') || 'shop';
  const orgId = `org_${baseSlug}_${Date.now().toString().slice(-4)}`;

  try {
    const created = userStore.createUser({
      name: cleanName,
      email: effectiveEmail,
      phone: cleanPhone,
      password: cleanPass,
      userType: 'APP',
      role: 'SHOP_OWNER',
      shopName: shop,
      organizationId: orgId,
    });

    const token = signAuthToken(buildAuthPayload(created));
    return res.status(201).json({
      success: true,
      message: 'Shop Owner အကောင့် အောင်မြင်စွာ ဖွင့်လှစ်ပြီးပါပြီ',
      token,
      user: formatUserResponse(created),
    });
  } catch (err: any) {
    if (err?.message === 'EMAIL_ALREADY_EXISTS') {
      return res.status(409).json({
        success: false,
        error: 'ဤ Email ဖြင့် အကောင့်ရှိပြီးသား ဖြစ်ပါသည်',
      });
    }
    return res.status(500).json({ success: false, error: err?.message || 'Registration failed' });
  }
});

/**
 * 3. Frontend Sign Up - Step 1: Request Real Telegram OTP Deep-Link Session
 */
authRouter.post(['/signup/request-code', '/register/request-code'], async (req: Request, res: Response) => {
  await userStore.ready;
  const { name, shopName, email, phone, password } = req.body || {};

  const cleanName = (name || '').toString().trim();
  const cleanEmail = (email || '').toString().trim().toLowerCase();
  const cleanPhone = (phone || '').toString().trim();
  const cleanPass = (password || '').toString();

  if (!cleanName || (!cleanEmail && !cleanPhone)) {
    return res.status(400).json({
      success: false,
      error: 'အမည်နှင့် အကောင့်ဖွင့်ရန် Email သို့မဟုတ် Phone နံပါတ် ထည့်သွင်းရန် လိုအပ်ပါသည်',
    });
  }

  if (cleanPass && cleanPass.length < 6) {
    return res.status(400).json({
      success: false,
      error: 'စကားဝှက်သည် အနည်းဆုံး စာလုံး ၆ လုံး ရှိရပါမည်',
    });
  }

  const effectiveEmail = cleanEmail || `${cleanPhone.replace(/[^0-9]/g, '')}@chatechat.com`;
  if (userStore.findByIdentifier(effectiveEmail) || (cleanPhone && userStore.findByIdentifier(cleanPhone))) {
    return res.status(409).json({
      success: false,
      error: 'ဤ Email သို့မဟုတ် ဖုန်းနံပါတ်ဖြင့် အကောင့်ရှိပြီးသား ဖြစ်ပါသည်',
    });
  }

  if (!telegramOtpService.isConfigured()) {
    return res.status(503).json({
      success: false,
      error: 'Telegram OTP Bot ကို Server တွင် ချိတ်ဆက်မထားရသေးပါ (TELEGRAM_OTP_BOT_TOKEN စစ်ဆေးပါ)',
    });
  }

  const sessionInfo = telegramOtpService.createSignupSession({
    name: cleanName,
    shopName: (shopName || `${cleanName}'s Shop`).toString().trim(),
    email: effectiveEmail,
    phone: cleanPhone,
    password: cleanPass,
  });

  return res.json({
    success: true,
    ...sessionInfo,
    message: `Telegram Bot (${sessionInfo.botUsername}) ကို ဖွင့်ပြီး Start နှိပ်၍ ၆ လုံး OTP ကုဒ် ရယူပါ`,
  });
});

/**
 * 4. Frontend Sign Up - Step 2: Verify Telegram OTP & Complete Registration
 */
authRouter.post(['/signup/verify-code', '/register/verify-code'], async (req: Request, res: Response) => {
  await userStore.ready;
  const { sessionToken, name, email, phone, password, code, shopName } = req.body || {};
  const cleanIdentifier = (email || phone || '').toString().trim().toLowerCase();

  if (!code || (!sessionToken && !cleanIdentifier)) {
    return res.status(400).json({
      success: false,
      error: 'စစ်ဆေးချက် ၆ လုံးကုဒ် ထည့်သွင်းရန် လိုအပ်ပါသည်',
    });
  }

  const verified = telegramOtpService.verifySignupOtp(sessionToken, cleanIdentifier, code.toString());
  if (!verified.ok) {
    return res.status(verified.status).json({
      success: false,
      code: verified.code,
      error: verified.error,
    });
  }

  const finalName = (verified.pendingSignup.name || name || 'Shop Owner').toString().trim();
  const finalPhone = (verified.pendingSignup.phone || phone || '').toString().trim();
  const finalEmail = (
    verified.pendingSignup.email ||
    email ||
    `${finalPhone.replace(/[^0-9]/g, '')}@chatechat.com`
  )
    .toString()
    .trim()
    .toLowerCase();
  const finalPassword = (verified.pendingSignup.password || password || '').toString();

  if (finalPassword.length < 6) {
    return res.status(400).json({
      success: false,
      error: 'စကားဝှက်သည် အနည်းဆုံး စာလုံး ၆ လုံး ရှိရပါမည်',
    });
  }

  if (userStore.findByIdentifier(finalEmail) || (finalPhone && userStore.findByIdentifier(finalPhone))) {
    return res.status(409).json({
      success: false,
      error: 'ဤ Email သို့မဟုတ် ဖုန်းနံပါတ်ဖြင့် အကောင့်ရှိပြီးသား ဖြစ်ပါသည်',
    });
  }

  const shop = (verified.pendingSignup.shopName || shopName || `${finalName}'s Shop`).toString().trim();
  const baseSlug = finalName.toLowerCase().replace(/[^a-z0-9]/g, '_') || 'shop';
  const orgId = `org_${baseSlug}_${Date.now().toString().slice(-4)}`;

  try {
    const created = userStore.createUser({
      name: finalName,
      email: finalEmail,
      phone: finalPhone,
      password: finalPassword,
      userType: 'APP',
      role: 'SHOP_OWNER',
      shopName: shop,
      organizationId: orgId,
      telegramChatId: verified.telegramChatId,
      telegramUsername: verified.telegramUsername,
    });

    const token = signAuthToken(buildAuthPayload(created));
    console.log(`✅ [SIGNUP SUCCESS] New Shop Owner verified via Telegram OTP: ${created.name} (${created.email}) - Shop: ${shop}`);

    return res.status(201).json({
      success: true,
      message: 'Shop Owner အကောင့် အောင်မြင်စွာ ဖွင့်လှစ်ပြီးပါပြီ',
      token,
      user: formatUserResponse(created),
    });
  } catch (err: any) {
    return res.status(409).json({
      success: false,
      error: err?.message === 'EMAIL_ALREADY_EXISTS' ? 'ဤ Email ဖြင့် အကောင့်ရှိပြီးသား ဖြစ်ပါသည်' : err?.message,
    });
  }
});

/**
 * 5. Change Password (Authenticated User from Settings)
 */
authRouter.post('/change-password', requireAuth, async (req: Request, res: Response) => {
  await userStore.ready;
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { userId, currentPassword, newPassword } = req.body || {};

  if (!currentPassword || !newPassword) {
    return res.status(400).json({
      success: false,
      error: 'လက်ရှိ စကားဝှက်နှင့် စကားဝှက် အသစ် ထည့်သွင်းရန် လိုအပ်ပါသည်',
    });
  }

  if (newPassword.toString().length < 6) {
    return res.status(400).json({
      success: false,
      error: 'စကားဝှက် အသစ်သည် အနည်းဆုံး စာလုံး ၆ လုံး ရှိရပါမည်',
    });
  }

  const targetUserId = isSystemAdmin(authUser) && userId ? userId.toString() : authUser.userId;
  const user = userStore.getById(targetUserId);

  if (!user) {
    return res.status(404).json({
      success: false,
      error: 'အသုံးပြုသူ အကောင့် ရှာမတွေ့ပါ',
    });
  }

  if (!verifyPassword(currentPassword.toString(), user.passwordHash)) {
    return res.status(400).json({
      success: false,
      error: 'လက်ရှိ အသုံးပြုနေသော စကားဝှက် (Current Password) မှားယွင်းနေပါသည်',
    });
  }

  userStore.updatePassword(user.id, newPassword.toString());
  console.log(`🔐 [PASSWORD CHANGED] User ${user.name} (${user.email}) changed password securely`);

  return res.json({
    success: true,
    message: 'စကားဝှက်အား အောင်မြင်စွာ ပြောင်းလဲပြီးပါပြီခင်ဗျာ။ နောက်တစ်ကြိမ် Login ဝင်ပါက စကားဝှက် အသစ်ဖြင့် ဝင်ရောက်နိုင်ပါပြီ',
  });
});

/**
 * 6. Reset Password via Real Telegram OTP - Step 1: Request & Dispatch OTP
 */
authRouter.post('/reset-password/request-otp', async (req: Request, res: Response) => {
  await userStore.ready;
  const { identifier } = req.body || {};

  if (!identifier) {
    return res.status(400).json({
      success: false,
      error: 'အကောင့်ဖွင့်ထားသော Email, Username သို့မဟုတ် Phone နံပါတ် ထည့်သွင်းပါ',
    });
  }

  const cleanId = identifier.toString().trim().toLowerCase();
  const user = userStore.findByIdentifier(cleanId);

  if (!user) {
    return res.status(404).json({
      success: false,
      error: 'ဤ Email / ဖုန်းနံပါတ်ဖြင့် အကောင့် ရှာမတွေ့ပါ',
    });
  }

  if (!user.telegramChatId) {
    return res.status(400).json({
      success: false,
      code: 'TELEGRAM_NOT_LINKED',
      error:
        'ဤအကောင့်တွင် Telegram မချိတ်ဆက်ရသေးပါ။ Login ဝင်ပြီး Profile တွင် Telegram ချိတ်ဆက်ထားပါ (သို့မဟုတ် Admin ထံ ဆက်သွယ်ပါ)',
    });
  }

  if (!telegramOtpService.isConfigured()) {
    return res.status(503).json({
      success: false,
      error: 'Telegram OTP Bot ကို Server တွင် ချိတ်ဆက်မထားရသေးပါ (TELEGRAM_OTP_BOT_TOKEN စစ်ဆေးပါ)',
    });
  }

  const result = await telegramOtpService.createResetSession(user);
  if (!result.ok || !result.sessionToken) {
    return res.status(502).json({
      success: false,
      error:
        result.error ||
        `Telegram Bot (${telegramOtpService.getBotUsername() || 'OTP Bot'}) သို့ OTP ပေးပို့၍ မရပါ။ Bot ကို Unblock လုပ်ပြီး ပြန်စမ်းပါ`,
    });
  }

  return res.json({
    success: true,
    sessionToken: result.sessionToken,
    recipient: result.recipient,
    expiresInSeconds: result.expiresInSeconds,
    message: `စကားဝှက် ပြန်လည်သတ်မှတ်ရန် ၆ လုံးကုဒ် (OTP) အား Telegram (${result.recipient}) ထံ ပေးပို့လိုက်ပါပြီ`,
  });
});

/**
 * 7. Reset Password via Real Telegram OTP - Step 2: Verify & Apply New Password
 */
authRouter.post(
  ['/reset-password/verify-and-reset', '/reset-password/verify'],
  async (req: Request, res: Response) => {
    await userStore.ready;
    const { sessionToken, identifier, code, newPassword } = req.body || {};

    if (!code || !newPassword || (!sessionToken && !identifier)) {
      return res.status(400).json({
        success: false,
        error: 'Identifier, OTP Code နှင့် စကားဝှက် အသစ် ထည့်သွင်းရန် လိုအပ်ပါသည်',
      });
    }

    if (newPassword.toString().length < 6) {
      return res.status(400).json({
        success: false,
        error: 'စကားဝှက် အသစ်သည် အနည်းဆုံး စာလုံး ၆ လုံး ရှိရပါမည်',
      });
    }

    const cleanId = (identifier || '').toString().trim().toLowerCase();
    const verified = telegramOtpService.verifyResetOtp(sessionToken, cleanId, code.toString());
    if (!verified.ok) {
      return res.status(verified.status).json({
        success: false,
        code: verified.code,
        error: verified.error,
      });
    }

    const ok = userStore.updatePassword(verified.userId, newPassword.toString());
    const updatedUser = ok ? userStore.getById(verified.userId) : undefined;
    if (!updatedUser) {
      return res.status(404).json({
        success: false,
        error: 'အသုံးပြုသူ အကောင့် ရှာမတွေ့ပါ',
      });
    }

    console.log(`✅ [PASSWORD RESET SUCCESS] User ${updatedUser.name} reset password via Telegram OTP`);

    return res.json({
      success: true,
      message: `${updatedUser.name} အတွက် စကားဝှက် အသစ်အား အောင်မြင်စွာ ပြောင်းလဲသတ်မှတ်ပြီးပါပြီ!`,
    });
  }
);

/**
 * 8. Update Authenticated User / Shop Profile (Persisted to Supabase & Prisma)
 */
authRouter.post('/update-profile', requireAuth, async (req: Request, res: Response) => {
  await userStore.ready;
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { userId, name, phone, shopName, status, telegramUsername } = req.body || {};

  const targetUserId = isSystemAdmin(authUser) && userId ? userId.toString() : authUser.userId;
  const user = userStore.getById(targetUserId);

  if (!user) {
    return res.status(404).json({
      success: false,
      error: 'အသုံးပြုသူ အကောင့် ရှာမတွေ့ပါ',
    });
  }

  const updates: Partial<StoredUser> = {};
  if (typeof name === 'string' && name.trim()) updates.name = name.trim();
  if (phone !== undefined && phone !== null) updates.phone = String(phone).trim();
  if (typeof shopName === 'string' && shopName.trim()) updates.shopName = shopName.trim();
  if (typeof telegramUsername === 'string') updates.telegramUsername = telegramUsername.trim();
  if (status && ['ONLINE', 'BUSY', 'OFFLINE'].includes(status.toString().toUpperCase())) {
    updates.status = status.toString().toUpperCase() as 'ONLINE' | 'BUSY' | 'OFFLINE';
  }

  const updated = userStore.updateUser(user.id, updates);

  return res.json({
    success: true,
    user: updated ? formatUserResponse(updated) : undefined,
  });
});

/**
 * 9. Get Current Authenticated User
 */
authRouter.get('/me', requireAuth, async (req: Request, res: Response) => {
  await userStore.ready;
  const authUser = (req as any).authUser as AuthTokenPayload;
  const user = userStore.getById(authUser.userId);
  if (!user) {
    return res.status(404).json({ success: false, error: 'User not found' });
  }
  return res.json({ success: true, user: formatUserResponse(user) });
});
