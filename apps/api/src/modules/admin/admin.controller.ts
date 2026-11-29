import { Request, Response, Router } from 'express';
import { prisma } from '@chatechat/database';
import { PaymentVerificationEngine } from '../financial/payment-verification.service';
import { sanitizeUser, userStore } from '../auth/user-store.service';
import { auditLogService } from '../audit/audit-log.service';
import {
  AuthTokenPayload,
  isSystemAdmin,
  requireAuth,
  requireSystemAdmin,
  resolveAuthorizedOrgId,
} from '../auth/jwt.service';
import { telegramPollingService } from '../webhooks/telegram-polling.service';

export const adminRouter = Router();

// All Admin / Team Management routes strictly require JWT authentication
adminRouter.use(requireAuth);

/**
 * 1. Get Users / Team Members (Scoped by caller permissions, never returning passwordHash)
 */
adminRouter.get('/users', async (req: Request, res: Response) => {
  await userStore.ready;
  const authUser = (req as any).authUser as AuthTokenPayload;
  const requestedOrg = (req.query.organizationId as string | undefined)?.trim();

  let storeUsers = userStore.getAll();

  if (isSystemAdmin(authUser)) {
    if (requestedOrg) {
      const cleanOrg = requestedOrg.toLowerCase();
      storeUsers = storeUsers.filter((u) => {
        const uOrg = (u.organizationId || '').toLowerCase();
        const uEmail = (u.email || '').toLowerCase();
        const uName = (u.name || '').toLowerCase();
        if (uOrg && uOrg === cleanOrg) return true;
        if (cleanOrg.includes('yoon') && (uOrg.includes('yoon') || uEmail.includes('yoon') || uName.includes('yoon'))) return true;
        if (cleanOrg.includes('saung') && (uOrg.includes('saung') || uEmail.includes('saung') || uName.includes('saung'))) return true;
        if (cleanOrg.includes('mexes') && (uOrg.includes('mexes') || uEmail.includes('mexes') || uEmail.includes('lynn'))) return true;
        return false;
      });
    }
    return res.json({ success: true, users: storeUsers.map(sanitizeUser) });
  }

  // Shop / App user: strictly filter to caller's own organization
  const cleanOrg = authUser.organizationId.toLowerCase().trim();
  storeUsers = storeUsers.filter((u) => {
    const uOrg = (u.organizationId || '').toLowerCase().trim();
    return uOrg === cleanOrg;
  });

  return res.json({ success: true, users: storeUsers.map(sanitizeUser) });
});

/**
 * 2. Add / Invite a New Team Member
 */
adminRouter.post('/users', async (req: Request, res: Response) => {
  await userStore.ready;
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { name, email, phone, role = 'AGENT', userType = 'APP', shopName, organizationId, maxConcurrentChats = 10, password } = req.body || {};

  if (!name || !email) {
    return res.status(400).json({ success: false, error: 'Name and email are required.' });
  }

  const callerIsSysAdmin = isSystemAdmin(authUser);
  const callerIsShopOwner = ['OWNER', 'SHOP_OWNER'].includes(authUser.role.toUpperCase());

  if (!callerIsSysAdmin && !callerIsShopOwner) {
    return res.status(403).json({
      success: false,
      error: 'အဖွဲ့ဝင်အသစ် ထည့်သွင်းခွင့် မရှိပါ (Owner သို့မဟုတ် Admin သာ ပြုလုပ်နိုင်သည်)',
    });
  }

  let effectiveRole = role.toString().trim().toUpperCase();
  let effectiveUserType: 'SYSTEM' | 'APP' = userType === 'SYSTEM' ? 'SYSTEM' : 'APP';
  let effectiveOrgId = organizationId;
  let effectiveShopName = shopName;

  if (!callerIsSysAdmin) {
    effectiveUserType = 'APP';
    effectiveOrgId = authUser.organizationId;
    if (['SUPER_ADMIN', 'ADMIN', 'OWNER', 'SHOP_OWNER'].includes(effectiveRole)) {
      effectiveRole = 'HELPER';
    }
  }

  try {
    const created = userStore.createUser({
      name,
      email,
      phone: phone || '',
      password: password || undefined,
      userType: effectiveUserType,
      shopName: effectiveShopName,
      organizationId: effectiveOrgId,
      role: effectiveRole,
    });

    if (maxConcurrentChats !== undefined) {
      userStore.updateUser(created.id, { maxConcurrentChats: Number(maxConcurrentChats) || 10 });
    }

    return res.status(201).json({ success: true, user: sanitizeUser(created) });
  } catch (err: any) {
    if (err?.message === 'EMAIL_ALREADY_EXISTS') {
      return res.status(409).json({ success: false, error: 'ဤ Email ဖြင့် အကောင့်ရှိပြီးသား ဖြစ်ပါသည်' });
    }
    return res.status(500).json({ success: false, error: err?.message || 'Failed to add user' });
  }
});

/**
 * 3. Update User Role or Status
 */
adminRouter.patch('/users/:id', async (req: Request, res: Response) => {
  await userStore.ready;
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;
  const { role, status, maxConcurrentChats } = req.body || {};

  const targetUser = userStore.getById(id);
  if (!targetUser) {
    return res.status(404).json({ success: false, error: 'User not found' });
  }

  const callerIsSysAdmin = isSystemAdmin(authUser);
  const callerIsSameOrgOwner =
    ['OWNER', 'SHOP_OWNER'].includes(authUser.role.toUpperCase()) &&
    targetUser.organizationId === authUser.organizationId &&
    !['OWNER', 'SHOP_OWNER', 'SUPER_ADMIN', 'ADMIN'].includes((targetUser.role || '').toUpperCase());

  if (!callerIsSysAdmin && !callerIsSameOrgOwner) {
    return res.status(403).json({ success: false, error: 'Permission denied' });
  }

  let nextRole = role ? role.toString().trim().toUpperCase() : undefined;
  if (nextRole && !callerIsSysAdmin && ['SUPER_ADMIN', 'ADMIN', 'OWNER', 'SHOP_OWNER'].includes(nextRole)) {
    nextRole = 'HELPER';
  }
  if (nextRole && callerIsSysAdmin && authUser.role !== 'SUPER_ADMIN' && nextRole === 'SUPER_ADMIN') {
    nextRole = 'ADMIN';
  }

  const updated = userStore.updateUser(id, {
    ...(nextRole && { role: nextRole }),
    ...(status && { status: status.toString().trim().toUpperCase() as any }),
    ...(maxConcurrentChats !== undefined && { maxConcurrentChats: Number(maxConcurrentChats) }),
  });

  if (!updated) {
    return res.status(404).json({ success: false, error: 'User not found' });
  }

  return res.json({ success: true, user: sanitizeUser(updated) });
});

/**
 * 4. Admin / Shop Owner Reset Password for Member
 */
adminRouter.post('/users/:id/reset-password', async (req: Request, res: Response) => {
  await userStore.ready;
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;
  const { newPassword } = req.body || {};

  if (!newPassword || newPassword.toString().trim().length < 6) {
    return res.status(400).json({
      success: false,
      error: 'စကားဝှက် အသစ်သည် အနည်းဆုံး စာလုံး ၆ လုံး ရှိရပါမည်',
    });
  }

  const targetUser = userStore.getById(id);
  if (!targetUser) {
    return res.status(404).json({ success: false, error: 'User not found' });
  }

  const callerIsSysAdmin = isSystemAdmin(authUser);
  const callerIsSameOrgOwner =
    ['OWNER', 'SHOP_OWNER'].includes(authUser.role.toUpperCase()) &&
    targetUser.organizationId === authUser.organizationId;

  if (!callerIsSysAdmin && !callerIsSameOrgOwner) {
    return res.status(403).json({ success: false, error: 'Permission denied' });
  }

  const isProtectedTarget = ['OWNER', 'SHOP_OWNER', 'SUPER_ADMIN'].includes((targetUser.role || '').toUpperCase());
  if (isProtectedTarget && authUser.role !== 'SUPER_ADMIN') {
    return res.status(403).json({
      success: false,
      error: 'Owner (ပိုင်ရှင်) ၏ စကားဝှက်အား Reset ချခွင့်မရှိပါခင်ဗျာ',
    });
  }

  const ok = userStore.updatePassword(id, newPassword.toString().trim());
  if (!ok) {
    return res.status(404).json({ success: false, error: 'User not found' });
  }

  return res.json({
    success: true,
    message: 'စကားဝှက်အား အောင်မြင်စွာ ပြန်လည်သတ်မှတ်ပြီးပါပြီခင်ဗျာ',
  });
});

/**
 * 5. Delete User / Team Member (Actor identity derived strictly from verified JWT!)
 */
adminRouter.delete('/users/:id', async (req: Request, res: Response) => {
  await userStore.ready;
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;
  const reason = (req.body?.reason || req.query?.reason || '').toString().trim() || 'အကြောင်းပြချက် မဖော်ပြထားပါ (No reason provided)';
  const cascadeParam = req.body?.cascade === true || req.body?.cascade === 'true' || req.query?.cascade === 'true';

  const actorRole = authUser.role.toUpperCase();
  const actorId = authUser.userId;
  const actorName = authUser.name;
  const actorOrgId = authUser.organizationId;

  const targetUser = userStore.getById(id);
  if (!targetUser) {
    return res.status(404).json({ success: false, error: 'User not found (အကောင့် မတွေ့ရှိပါ)' });
  }

  const isTargetAppUser =
    targetUser.userType === 'APP' ||
    ['SHOP_OWNER', 'SHOP_ASSISTANT', 'HELPER'].includes((targetUser.role || '').toUpperCase());
  const isTargetOwner = ['OWNER', 'SHOP_OWNER'].includes((targetUser.role || '').toUpperCase());

  const isShopOwnerDeletingOwnMember =
    authUser.userType === 'APP' &&
    ['OWNER', 'SHOP_OWNER'].includes(actorRole) &&
    actorOrgId &&
    actorOrgId === targetUser.organizationId;

  if (isTargetAppUser) {
    if (isShopOwnerDeletingOwnMember) {
      if (isTargetOwner) {
        return res.status(403).json({
          success: false,
          error: 'ဆိုင်ပိုင်ရှင် (Shop Owner) အကောင့်အား ဆိုင်အတွင်းမှ ဖယ်ရှားခွင့် မရှိပါ။ Super Admin သာ ဖျက်ခွင့်ရှိပါသည်',
        });
      }
    } else if (!(authUser.userType === 'SYSTEM' && actorRole === 'SUPER_ADMIN')) {
      return res.status(403).json({
        success: false,
        error: 'App User Accounts များကို ပယ်ဖျက်ရန် Super Admin တွင်သာ အခွင့်အာဏာ (Privilege) ရှိပါသည်ခင်ဗျာ',
      });
    }
  } else {
    if (!(authUser.userType === 'SYSTEM' && actorRole === 'SUPER_ADMIN')) {
      return res.status(403).json({
        success: false,
        error: 'System User Accounts များကို ပယ်ဖျက်ရန် Super Admin တွင်သာ အခွင့်အာဏာ ရှိပါသည်',
      });
    }
    if (targetUser.role === 'SUPER_ADMIN' || targetUser.id === 'user_michael_1') {
      return res.status(403).json({
        success: false,
        error: 'ChateChat Founder & Super Admin အကောင့်အား ဖျက်ခွင့်မရှိပါ',
      });
    }
  }

  const shouldCascade =
    (authUser.userType === 'SYSTEM' && actorRole === 'SUPER_ADMIN' && isTargetOwner) || cascadeParam;

  const result = userStore.deleteUser(id, shouldCascade);
  if (!result.success) {
    return res.status(404).json({ success: false, error: 'User could not be deleted' });
  }

  const auditLog = auditLogService.recordDelete({
    action: result.cascadeMembers.length > 0 ? 'CASCADE_DELETE_SHOP_OWNER' : 'DELETE_USER',
    deletedBy: {
      id: actorId,
      name: actorName,
      role: actorRole,
      userType: isShopOwnerDeletingOwnMember ? 'APP' : 'SYSTEM',
    },
    targetUser: {
      id: targetUser.id,
      name: targetUser.name,
      email: targetUser.email,
      role: targetUser.role,
      userType: targetUser.userType,
      shopName: targetUser.shopName,
      organizationId: targetUser.organizationId,
    },
    reason,
    cascadeDeletedMembers: result.cascadeMembers.map((m) => ({
      id: m.id,
      name: m.name,
      email: m.email,
      role: m.role,
    })),
  });

  return res.json({
    success: true,
    message:
      result.cascadeMembers.length > 0
        ? `ဆိုင်ပိုင်ရှင် (${targetUser.name}) နှင့် ၎င်းအောက်ရှိ ဝန်ထမ်း (${result.cascadeMembers.length} ဦး) အားလုံးကို အောင်မြင်စွာ ပယ်ဖျက်ပြီးပါပြီ`
        : `${targetUser.name} အား စာရင်းမှ အောင်မြင်စွာ ပယ်ဖျက်ပြီးပါပြီ`,
    auditLog,
    cascadeDeletedCount: result.cascadeMembers.length,
    cascadeDeletedMembers: result.cascadeMembers.map(sanitizeUser),
  });
});

/**
 * 5.1 Get Deletion Audit Logs (System Admin only)
 */
adminRouter.get('/delete-logs', requireSystemAdmin, (_req: Request, res: Response) => {
  return res.json({
    success: true,
    logs: auditLogService.getDeleteLogs(),
  });
});

/**
 * 6. Executive Summary KPI Stats (Multi-org / Scoped dynamically)
 */
adminRouter.get('/stats', async (req: Request, res: Response) => {
  await userStore.ready;
  const authUser = (req as any).authUser as AuthTokenPayload;
  const reqOrg = req.query.organizationId as string | undefined;

  const callerIsSys = isSystemAdmin(authUser);
  const authorizedOrg = callerIsSys && !reqOrg ? null : resolveAuthorizedOrgId(authUser, reqOrg);

  if (!callerIsSys && !authorizedOrg) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  let walletBalance = authorizedOrg
    ? PaymentVerificationEngine.inMemoryBalances[authorizedOrg] || 0
    : Object.values(PaymentVerificationEngine.inMemoryBalances).reduce((a, b) => a + b, 0);

  let slips = authorizedOrg
    ? PaymentVerificationEngine.inMemorySlips.filter((s) => s.organizationId === authorizedOrg)
    : [...PaymentVerificationEngine.inMemorySlips];

  const allUsers = userStore.getAll();
  const scopedUsers = authorizedOrg
    ? allUsers.filter((u) => (u.organizationId || '').toLowerCase() === authorizedOrg.toLowerCase())
    : allUsers;

  let usersCount = scopedUsers.length;
  const onlineAgents = scopedUsers.filter((u) => u.status === 'ONLINE').length;
  let activeChannelsCount = telegramPollingService.getStatus(authorizedOrg || 'all').isActive ? 1 : 0;

  try {
    if (authorizedOrg) {
      const org = await prisma.organization.findUnique({
        where: { id: authorizedOrg },
        select: { walletBalance: true },
      });
      if (org) walletBalance = org.walletBalance;

      const dbSlips = await prisma.paymentSlip.findMany({ where: { organizationId: authorizedOrg } });
      if (dbSlips.length > 0) slips = dbSlips;

      const dbUsersCount = await prisma.user.count({ where: { organizationId: authorizedOrg } });
      if (dbUsersCount > 0) usersCount = dbUsersCount;

      const dbChannelsCount = await prisma.channelConnection.count({
        where: { organizationId: authorizedOrg, isActive: true },
      });
      if (dbChannelsCount > 0) activeChannelsCount = dbChannelsCount;
    } else {
      const orgAgg = await prisma.organization.aggregate({ _sum: { walletBalance: true } });
      if (orgAgg?._sum?.walletBalance !== null && orgAgg?._sum?.walletBalance !== undefined) {
        walletBalance = orgAgg._sum.walletBalance;
      }

      const dbSlips = await prisma.paymentSlip.findMany();
      if (dbSlips.length > 0) slips = dbSlips;

      const dbUsersCount = await prisma.user.count();
      if (dbUsersCount > 0) usersCount = dbUsersCount;

      const dbChannelsCount = await prisma.channelConnection.count({ where: { isActive: true } });
      if (dbChannelsCount > 0) activeChannelsCount = dbChannelsCount;
    }
  } catch {
    // offline fallback used
  }

  const approvedSlips = slips.filter((s) => s.status === 'AUTO_APPROVED' || s.status === 'APPROVED');
  const reviewSlips = slips.filter((s) => s.status === 'MANUAL_REVIEW');
  const rejectedSlips = slips.filter((s) => s.status === 'REJECTED' || s.status === 'FLAGGED_EXPIRED');
  const queuedSlipsCount = PaymentVerificationEngine.pendingApprovalJobs.size;

  return res.json({
    success: true,
    stats: {
      walletBalance,
      totalSlipsCount: slips.length,
      approvedSlipsCount: approvedSlips.length,
      queuedSlipsCount,
      totalUsersCount: usersCount,
      onlineAgentsCount: onlineAgents,
      // Keys consumed directly by admin-view.ts
      totalUsers: usersCount,
      onlineAgents,
      queuedCount: queuedSlipsCount,
      approvedCount: approvedSlips.length,
      reviewCount: reviewSlips.length,
      rejectedCount: rejectedSlips.length,
      activeChannelsCount,
      systemHealth: 'OPTIMAL_100_PERCENT',
    },
  });
});
