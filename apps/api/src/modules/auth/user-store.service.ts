import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { prisma } from '@chatechat/database';
import { PersistentStore } from '../common/persistent-store.service';

export interface StoredUser {
  id: string;
  name: string;
  email: string;
  phone?: string;
  passwordHash: string;
  userType?: 'SYSTEM' | 'APP'; // SYSTEM = ChateChat Core Team, APP = Shop / Tenant
  shopName?: string;
  organizationId?: string;
  role: 'SUPER_ADMIN' | 'ADMIN' | 'AGENT' | 'OWNER' | 'SHOP_OWNER' | 'SHOP_ASSISTANT' | 'HELPER' | 'USER' | string;
  status: 'ONLINE' | 'BUSY' | 'OFFLINE';
  maxConcurrentChats?: number;
  channels?: string[];
  telegramUsername?: string;
  telegramChatId?: string;
  createdAt: string;
  updatedAt: string;
}

const DATA_DIR = path.resolve(__dirname, '../../../data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

const LEGACY_SALT = 'chatechat_myanmar_secure_salt_2026';

export function hashLegacyPbkdf2(plain: string): string {
  return crypto.pbkdf2Sync(plain, LEGACY_SALT, 1000, 32, 'sha256').toString('hex');
}

export function hashPassword(plain: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plain, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function needsPasswordRehash(hash?: string | null): boolean {
  return !hash || !hash.startsWith('scrypt$');
}

export function verifyPassword(plain: string, hash: string): boolean {
  if (!plain || !hash) return false;
  try {
    if (hash.startsWith('scrypt$')) {
      const parts = hash.split('$');
      if (parts.length !== 3) return false;
      const [, salt, storedHex] = parts;
      const derivedBuf = crypto.scryptSync(plain, salt, 64);
      const storedBuf = Buffer.from(storedHex, 'hex');
      if (derivedBuf.length !== storedBuf.length) return false;
      return crypto.timingSafeEqual(derivedBuf, storedBuf);
    }

    // Legacy PBKDF2-SHA256 verification for existing accounts (transparently upgraded on login)
    const legacyHex = hashLegacyPbkdf2(plain);
    const derivedBuf = Buffer.from(legacyHex, 'hex');
    const storedBuf = Buffer.from(hash, 'hex');
    if (derivedBuf.length !== storedBuf.length || derivedBuf.length === 0) return false;
    return crypto.timingSafeEqual(derivedBuf, storedBuf);
  } catch {
    return false;
  }
}

export function sanitizeUser(user: StoredUser): Omit<StoredUser, 'passwordHash'> {
  const { passwordHash: _omitted, ...safeUser } = user;
  return safeUser;
}

const BASELINE_DEFAULT_UPDATED_AT = '2026-01-01T00:00:00.000Z';
const ROOT_BOOTSTRAP_PASS = process.env.ADMIN_BOOTSTRAP_PASSWORD || 'Admin!123';

const DEFAULT_USERS: StoredUser[] = [
  {
    id: 'user_michael_1',
    name: 'Michael',
    email: 'michael@chatechat.com',
    phone: '09798888123',
    passwordHash: hashPassword(ROOT_BOOTSTRAP_PASS),
    userType: 'SYSTEM',
    organizationId: 'org_royal',
    shopName: 'ChateChat HQ',
    role: 'SUPER_ADMIN',
    status: 'ONLINE',
    maxConcurrentChats: 20,
    channels: ['MESSENGER', 'TELEGRAM', 'VIBER', 'TIKTOK'],
    telegramUsername: '@michael_ceo',
    createdAt: new Date('2026-01-01').toISOString(),
    updatedAt: BASELINE_DEFAULT_UPDATED_AT,
  },
];

class UserStoreService {
  private users: StoredUser[] = [];
  private dbSynced = false;
  public ready: Promise<void> = Promise.resolve();

  constructor() {
    this.init();
  }

  private normalizeUser(u: StoredUser): StoredUser {
    const email = (u.email || '').toLowerCase();
    const isRootSuperAdmin = u.id === 'user_michael_1' || email === 'michael@chatechat.com';
    const isSystemUser = isRootSuperAdmin || u.userType === 'SYSTEM';

    if (isSystemUser) {
      u.userType = 'SYSTEM';
      if (isRootSuperAdmin) {
        u.role = 'SUPER_ADMIN';
        u.organizationId = u.organizationId || 'org_royal';
        u.shopName = u.shopName || 'ChateChat HQ';
      } else {
        const upperRole = (u.role || 'ADMIN').toUpperCase();
        u.role = ['SUPER_ADMIN', 'ADMIN', 'AGENT'].includes(upperRole) ? upperRole : 'ADMIN';
      }
      return u;
    }

    u.userType = 'APP';
    const upperRole = (u.role || 'SHOP_OWNER').toUpperCase();
    if (['SHOP_OWNER', 'SHOP_ASSISTANT', 'HELPER', 'OWNER', 'AGENT', 'USER'].includes(upperRole)) {
      u.role = upperRole === 'OWNER' ? 'SHOP_OWNER' : upperRole === 'AGENT' ? 'HELPER' : upperRole;
    } else {
      u.role = 'SHOP_OWNER';
    }
    const cleanName = (u.name || 'shop').trim();
    u.shopName = u.shopName || `${cleanName}'s Shop`;
    u.organizationId = u.organizationId || `org_${cleanName.toLowerCase().replace(/[^a-z0-9]/g, '_') || 'shop'}`;
    return u;
  }

  private init() {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }

      if (fs.existsSync(USERS_FILE)) {
        const raw = fs.readFileSync(USERS_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          this.users = parsed.map((u) => this.normalizeUser(u));
          if (!this.users.some((u) => u.role === 'SUPER_ADMIN')) {
            this.users.unshift(DEFAULT_USERS[0]);
          }
          this.saveToFile(false);
        } else {
          this.users = [...DEFAULT_USERS];
          this.saveToFile(false);
        }
      } else {
        this.users = [...DEFAULT_USERS];
        this.saveToFile(false);
      }
    } catch (e) {
      console.warn('⚠️ Could not read users.json, initializing with default Super Admin', e);
      this.users = [...DEFAULT_USERS];
      this.saveToFile(false);
    }

    // Restore from Supabase PostgreSQL persistent store
    this.ready = this.syncWithDatabase();
  }

  private async syncWithDatabase() {
    try {
      const dbUsers = await PersistentStore.get<StoredUser[]>('users');
      if (Array.isArray(dbUsers) && dbUsers.length > 0) {
        // Supabase is the authoritative single source of truth — replace in-memory list directly
        this.users = dbUsers.map((u) => this.normalizeUser(u));
        if (!this.users.some((u) => u.role === 'SUPER_ADMIN')) {
          this.users.unshift(DEFAULT_USERS[0]);
        }
        console.log(`🌐 [PERSISTENCE] Restored ${this.users.length} users from Supabase persistent store`);
        this.saveToFile(false);
      }
      this.dbSynced = true;
      if (this.users.length > 0 && (!Array.isArray(dbUsers) || dbUsers.length !== this.users.length)) {
        PersistentStore.set('users', this.users).catch(() => {});
      }
      // Sync into Prisma PostgreSQL users & organizations tables in background without blocking cold-boot logins
      this.syncToPrismaTables().catch(() => {});
    } catch (err: any) {
      this.dbSynced = true;
      console.warn('⚠️ [PERSISTENCE] Database user sync warning:', err?.message);
    }
  }

  private async syncToPrismaTables() {
    try {
      if (prisma && typeof prisma.organization?.upsert === 'function') {
        for (const u of this.users) {
          const orgId = u.organizationId || 'org_royal';
          const orgName = u.shopName || (orgId === 'org_royal' ? 'ChateChat HQ' : `${u.name}'s Shop`);
          const slug = orgId.replace(/^org_/, '').replace(/[^a-z0-9-]/g, '-');

          await prisma.organization.upsert({
            where: { id: orgId },
            update: { name: orgName },
            create: { id: orgId, name: orgName, slug: `${slug}-${orgId}` },
          }).catch(() => {});

          await prisma.user.upsert({
            where: { email: u.email },
            update: {
              name: u.name,
              phone: u.phone,
              passwordHash: u.passwordHash,
              role: (u.role === 'SUPER_ADMIN' || u.role === 'ADMIN') ? 'ADMIN' : (u.role === 'OWNER' || u.role === 'SHOP_OWNER') ? 'OWNER' : 'AGENT',
              status: u.status === 'ONLINE' ? 'ONLINE' : 'OFFLINE',
              organizationId: orgId,
            },
            create: {
              id: u.id,
              email: u.email,
              name: u.name,
              phone: u.phone,
              passwordHash: u.passwordHash,
              role: (u.role === 'SUPER_ADMIN' || u.role === 'ADMIN') ? 'ADMIN' : (u.role === 'OWNER' || u.role === 'SHOP_OWNER') ? 'OWNER' : 'AGENT',
              status: u.status === 'ONLINE' ? 'ONLINE' : 'OFFLINE',
              organizationId: orgId,
            },
          }).catch(() => {});
        }
      }
    } catch (e: any) {
      console.warn('⚠️ [PERSISTENCE] Prisma tables sync warning:', e?.message);
    }
  }

  private saveToFile(syncDb = true) {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      fs.writeFileSync(USERS_FILE, JSON.stringify(this.users, null, 2), 'utf-8');
    } catch (err) {
      console.error('❌ Failed to save users to file:', err);
    }
    if (syncDb && this.dbSynced && this.users.length > 0) {
      PersistentStore.set('users', this.users).catch(() => {});
      this.syncToPrismaTables().catch(() => {});
    }
  }

  public getAll(): StoredUser[] {
    return [...this.users];
  }

  public getById(id: string): StoredUser | undefined {
    return this.users.find((u) => u.id === id);
  }

  public findByIdentifier(identifier: string): StoredUser | undefined {
    const clean = identifier.trim().toLowerCase();
    if (!clean) return undefined;
    return this.users.find((u) => {
      const emailLower = (u.email || '').toLowerCase();
      const emailMatch = emailLower === clean;
      const emailPrefixMatch = emailLower.split('@')[0] === clean;

      const nameLower = (u.name || '').toLowerCase();
      const nameMatch = nameLower === clean || nameLower.replace(/[^a-z0-9]/g, '') === clean;
      const nameFirstWordMatch = nameLower.split(/[\s(]/)[0] === clean;

      const cleanPhone = (u.phone || '').replace(/[\s-]/g, '');
      const inputPhone = clean.replace(/[\s-]/g, '');
      const phoneMatch = cleanPhone.length > 0 && inputPhone.length > 5 && (cleanPhone === inputPhone || cleanPhone.endsWith(inputPhone));

      return emailMatch || emailPrefixMatch || nameMatch || nameFirstWordMatch || phoneMatch;
    });
  }

  public createUser(payload: {
    name: string;
    email: string;
    phone?: string;
    password?: string;
    userType?: 'SYSTEM' | 'APP';
    shopName?: string;
    organizationId?: string;
    role?: 'SUPER_ADMIN' | 'ADMIN' | 'AGENT' | 'OWNER' | 'SHOP_OWNER' | 'SHOP_ASSISTANT' | 'HELPER' | 'USER' | string;
    telegramUsername?: string;
    telegramChatId?: string;
    allowOverwrite?: boolean;
  }): StoredUser {
    const cleanEmail = payload.email.trim().toLowerCase();
    const existingIndex = this.users.findIndex((u) => (u.email || '').toLowerCase() === cleanEmail);
    if (existingIndex >= 0 && !payload.allowOverwrite) {
      throw new Error('EMAIL_ALREADY_EXISTS');
    }

    const nowIso = new Date().toISOString();
    const isSys = payload.userType === 'SYSTEM';
    const uType: 'SYSTEM' | 'APP' = isSys ? 'SYSTEM' : 'APP';
    let assignedRole = payload.role;
    if (!assignedRole) {
      assignedRole = isSys ? 'AGENT' : 'SHOP_OWNER';
    } else if (assignedRole === 'OWNER') {
      assignedRole = 'SHOP_OWNER';
    } else if (assignedRole === 'AGENT' && !isSys) {
      assignedRole = 'HELPER';
    }

    const newUser: StoredUser = {
      id: `user_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      name: payload.name.trim(),
      email: cleanEmail,
      phone: (payload.phone || '').trim(),
      passwordHash: hashPassword(payload.password || crypto.randomBytes(12).toString('hex')),
      userType: uType,
      shopName: payload.shopName?.trim() || (uType === 'APP' ? `${payload.name.trim()}'s Shop` : undefined),
      organizationId: payload.organizationId?.trim() || (uType === 'APP' ? `org_${payload.name.trim().toLowerCase().replace(/[^a-z0-9]/g, '_')}` : 'org_royal'),
      role: assignedRole,
      status: 'ONLINE',
      maxConcurrentChats: 10,
      channels: ['TELEGRAM', 'MESSENGER'],
      telegramUsername: payload.telegramUsername || undefined,
      telegramChatId: payload.telegramChatId || undefined,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    if (existingIndex >= 0) {
      this.users[existingIndex] = { ...this.users[existingIndex], ...newUser, id: this.users[existingIndex].id };
      this.saveToFile();
      return this.users[existingIndex];
    }

    this.users.unshift(newUser);
    this.saveToFile();
    return newUser;
  }

  public updateUser(id: string, updates: Partial<StoredUser>): StoredUser | undefined {
    const idx = this.users.findIndex((u) => u.id === id);
    if (idx < 0) return undefined;

    this.users[idx] = {
      ...this.users[idx],
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    this.saveToFile();
    return this.users[idx];
  }

  public updatePassword(id: string, newPlainPassword: string): boolean {
    const user = this.users.find((u) => u.id === id);
    if (!user) return false;

    user.passwordHash = hashPassword(newPlainPassword);
    user.updatedAt = new Date().toISOString();
    this.saveToFile();
    return true;
  }

  public resetPasswordByIdentifier(identifier: string, newPlainPassword: string): StoredUser | undefined {
    const user = this.findByIdentifier(identifier);
    if (!user) return undefined;

    user.passwordHash = hashPassword(newPlainPassword);
    user.updatedAt = new Date().toISOString();
    this.saveToFile();
    return user;
  }

  public deleteUser(id: string, cascadeOrg = false): { success: boolean; deletedUser?: StoredUser; cascadeMembers: StoredUser[] } {
    const targetUser = this.users.find((u) => u.id === id);
    if (!targetUser) return { success: false, cascadeMembers: [] };

    let cascadeMembers: StoredUser[] = [];
    const isOwner = targetUser.role === 'OWNER' || targetUser.role === 'SHOP_OWNER';

    if (cascadeOrg && isOwner && targetUser.organizationId) {
      // Find all sub members in the same organization (helpers, assistants)
      cascadeMembers = this.users.filter(
        (u) => u.organizationId === targetUser.organizationId && u.id !== targetUser.id
      );
      const memberIdsToDelete = new Set([targetUser.id, ...cascadeMembers.map((m) => m.id)]);
      this.users = this.users.filter((u) => !memberIdsToDelete.has(u.id));
      if (prisma && typeof prisma.user?.deleteMany === 'function') {
        prisma.user.deleteMany({ where: { id: { in: Array.from(memberIdsToDelete) } } }).catch(() => {});
      }
    } else {
      this.users = this.users.filter((u) => u.id !== id);
      if (prisma && typeof prisma.user?.deleteMany === 'function') {
        prisma.user.deleteMany({ where: { id } }).catch(() => {});
      }
    }

    this.saveToFile();
    return { success: true, deletedUser: targetUser, cascadeMembers };
  }
}

export const userStore = new UserStoreService();
