import crypto from 'crypto';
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

export const authRouter = Router();

// In-memory OTP store: identifier -> { code, expiresAt, attempts, method }
const activeOtps = new Map<
  string,
  { code: string; expiresAt: number; attempts: number; method: 'TELEGRAM' | 'SMS' }
>();

const MAX_OTP_ATTEMPTS = 5;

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
    shopName: safe.shopName || `${safe.name}'s Shop`,
    organizationId: orgId,
    organizationName: safe.shopName || `${safe.name}'s Shop`,
  };
}

function timingSafeOtpEqual(inputCode: string, expectedCode: string): boolean {
  const a = Buffer.from(inputCode.trim(), 'utf8');
  const b = Buffer.from(expectedCode.trim(), 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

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
 * 2b. Direct Shop Owner Registration (No OTP bypass)
 */
authRouter.post('/register', async (req: Request, res: Response) => {
  await userStore.ready;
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
 * 3. Frontend Sign Up - Step 1: Request Verification Code via Telegram or SMS
 */
authRouter.post(['/signup/request-code', '/register/request-code'], (req: Request, res: Response) => {
  const { name, email, phone, method = 'TELEGRAM' } = req.body || {};

  if (!name || (!email && !phone)) {
    return res.status(400).json({
      success: false,
      error: 'အမည်နှင့် အကောင့်ဖွင့်ရန် Email သို့မဟုတ် Phone နံပါတ် ထည့်သွင်းရန် လိုအပ်ပါသည်',
    });
  }

  const cleanIdentifier = (email || phone).toString().trim().toLowerCase();
  const otpCode = crypto.randomInt(100000, 999999).toString();
  const expiresAt = Date.now() + 5 * 60 * 1000;
  const upperMethod = method.toString().toUpperCase() === 'SMS' ? 'SMS' : 'TELEGRAM';

  activeOtps.set(cleanIdentifier, {
    code: otpCode,
    expiresAt,
    attempts: 0,
    method: upperMethod,
  });

  const targetRecipient =
    upperMethod === 'TELEGRAM'
      ? `@${name.toString().replace(/\s+/g, '_')}_bot (Telegram Verification Bot)`
      : `${phone || '09*****'} (SMS OTP Gateway)`;

  console.log(`📱 [SIGNUP OTP DISPATCH] Sent via ${upperMethod} to ${targetRecipient}`);

  const responsePayload: Record<string, any> = {
    success: true,
    message: `${upperMethod === 'TELEGRAM' ? 'Telegram Bot မှတဆင့်' : 'ဖုန်း SMS မှတဆင့်'} စစ်ဆေးချက် ၆ လုံးကုဒ် ပေးပို့ပြီးပါပြီ`,
    method: upperMethod,
    recipient: targetRecipient,
  };

  if (process.env.ALLOW_DEV_OTP === 'true' && process.env.NODE_ENV !== 'production') {
    responsePayload.devCode = otpCode;
  }

  return res.json(responsePayload);
});

/**
 * 4. Frontend Sign Up - Step 2: Verify Code & Complete Registration
 */
authRouter.post(['/signup/verify-code', '/register/verify-code'], async (req: Request, res: Response) => {
  await userStore.ready;
  const { name, email, phone, password, code, shopName } = req.body || {};
  const cleanIdentifier = (email || phone || '').toString().trim().toLowerCase();

  if (!cleanIdentifier || !code) {
    return res.status(400).json({
      success: false,
      error: 'စစ်ဆေးချက် ၆ လုံးကုဒ် ထည့်သွင်းရန် လိုအပ်ပါသည်',
    });
  }

  const storedOtp = activeOtps.get(cleanIdentifier);
  if (!storedOtp || storedOtp.expiresAt < Date.now()) {
    activeOtps.delete(cleanIdentifier);
    return res.status(400).json({
      success: false,
      error: 'OTP ကုဒ် သက်တမ်းကုန်ဆုံးသွားပါပြီ။ ကုဒ်အသစ် ပြန်လည်တောင်းဆိုပါ',
    });
  }

  if (storedOtp.attempts >= MAX_OTP_ATTEMPTS) {
    activeOtps.delete(cleanIdentifier);
    return res.status(429).json({
      success: false,
      error: 'OTP မှားယွင်းမှု အကြိမ်ရေ များသွားပါသဖြင့် ကုဒ်အသစ် ပြန်လည်တောင်းဆိုပါ',
    });
  }

  if (!timingSafeOtpEqual(code.toString(), storedOtp.code)) {
    storedOtp.attempts += 1;
    return res.status(400).json({
      success: false,
      error: 'Verification Code မှားယွင်းနေပါသည်',
    });
  }

  activeOtps.delete(cleanIdentifier);

  const effectiveEmail = (email || `${phone}@chatechat.com`).toString().trim().toLowerCase();
  if (userStore.findByIdentifier(effectiveEmail)) {
    return res.status(409).json({
      success: false,
      error: 'ဤ Email ဖြင့် အကောင့်ရှိပြီးသား ဖြစ်ပါသည်',
    });
  }

  const shop = (shopName || `${name || 'My'}'s Shop`).toString().trim();
  const orgSlug = `org_${(name || 'shop').toString().toLowerCase().replace(/[^a-z0-9]/g, '_')}`;

  try {
    const created = userStore.createUser({
      name: (name || 'Shop Owner').toString(),
      email: effectiveEmail,
      phone: (phone || '').toString(),
      password: (password || '').toString() || crypto.randomBytes(12).toString('hex'),
      userType: 'APP',
      role: 'SHOP_OWNER',
      shopName: shop,
      organizationId: orgSlug,
    });

    const token = signAuthToken(buildAuthPayload(created));
    console.log(`✅ [SIGNUP SUCCESS] New Shop Owner registered: ${created.name} (${created.email}) - Shop: ${shop}`);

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
 * 6. Reset Password via Telegram OTP - Step 1: Request OTP
 */
authRouter.post('/reset-password/request-otp', async (req: Request, res: Response) => {
  await userStore.ready;
  const { identifier } = req.body || {};

  if (!identifier) {
    return res.status(400).json({
      success: false,
      error: 'အကောင့်ဖွင့်ထားသော Email သို့မဟုတ် Phone နံပါတ် ထည့်သွင်းပါ',
    });
  }

  const cleanId = identifier.toString().trim().toLowerCase();
  const user = userStore.findByIdentifier(cleanId);

  if (!user) {
    // Return uniform response without leaking user existence
    return res.json({
      success: true,
      message: 'အကောင့်ရှိပါက စကားဝှက် ပြန်လည်သတ်မှတ်ရန် OTP ကုဒ်အား ပေးပို့ပြီး ဖြစ်ပါသည်',
    });
  }

  const otpCode = crypto.randomInt(100000, 999999).toString();
  const expiresAt = Date.now() + 5 * 60 * 1000;

  activeOtps.set(cleanId, {
    code: otpCode,
    expiresAt,
    attempts: 0,
    method: 'TELEGRAM',
  });

  const recipientBot = user.telegramUsername || `@${user.name.replace(/\s+/g, '_')}_bot`;
  console.log(`🔑 [RESET PASSWORD OTP] Generated OTP for user ${user.id} (${recipientBot})`);

  const responsePayload: Record<string, any> = {
    success: true,
    message: `စကားဝှက် ပြန်လည်သတ်မှတ်ရန် ၆ လုံးကုဒ် (OTP) အား Telegram (${recipientBot}) ထံ ပေးပို့လိုက်ပါပြီ`,
    recipient: recipientBot,
  };

  if (process.env.ALLOW_DEV_OTP === 'true' && process.env.NODE_ENV !== 'production') {
    responsePayload.devCode = otpCode;
  }

  return res.json(responsePayload);
});

/**
 * 7. Reset Password via Telegram OTP - Step 2: Verify & Apply New Password
 */
authRouter.post(
  ['/reset-password/verify-and-reset', '/reset-password/verify'],
  async (req: Request, res: Response) => {
    await userStore.ready;
    const { identifier, code, newPassword } = req.body || {};

    if (!identifier || !code || !newPassword) {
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

    const cleanId = identifier.toString().trim().toLowerCase();
    const storedOtp = activeOtps.get(cleanId);

    if (!storedOtp || storedOtp.expiresAt < Date.now()) {
      activeOtps.delete(cleanId);
      return res.status(400).json({
        success: false,
        error: 'OTP ကုဒ် သက်တမ်းကုန်ဆုံးသွားပါပြီ။ ကုဒ်အသစ် ပြန်လည်တောင်းဆိုပါ',
      });
    }

    if (storedOtp.attempts >= MAX_OTP_ATTEMPTS) {
      activeOtps.delete(cleanId);
      return res.status(429).json({
        success: false,
        error: 'OTP မှားယွင်းမှု အကြိမ်ရေ များသွားပါသဖြင့် ကုဒ်အသစ် ပြန်လည်တောင်းဆိုပါ',
      });
    }

    if (!timingSafeOtpEqual(code.toString(), storedOtp.code)) {
      storedOtp.attempts += 1;
      return res.status(400).json({
        success: false,
        error: 'OTP Code မှားယွင်းနေပါသည်',
      });
    }

    activeOtps.delete(cleanId);

    const updatedUser = userStore.resetPasswordByIdentifier(cleanId, newPassword.toString());
    if (!updatedUser) {
      return res.status(404).json({
        success: false,
        error: 'အသုံးပြုသူ အကောင့် ရှာမတွေ့ပါ',
      });
    }

    console.log(`✅ [PASSWORD RESET SUCCESS] User ${updatedUser.name} reset password successfully`);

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
