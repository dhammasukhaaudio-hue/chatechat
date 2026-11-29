import { prisma } from '@chatechat/database';

export class PersistentStore {
  private static tableEnsured = false;
  private static phase2TablesEnsured = false;

  public static async ensurePhase2Tables(): Promise<void> {
    if (this.phase2TablesEnsured) return;
    try {
      if (prisma && typeof prisma.$executeRawUnsafe === 'function') {
        await prisma.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS device_push_tokens (
            "id" TEXT PRIMARY KEY,
            "userId" TEXT NOT NULL,
            "organizationId" TEXT NOT NULL,
            "token" TEXT NOT NULL UNIQUE,
            "platform" TEXT NOT NULL DEFAULT 'ANDROID',
            "deviceName" TEXT,
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
          );
        `);
        await prisma.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "device_push_tokens_organizationId_isActive_idx"
          ON device_push_tokens ("organizationId", "isActive");
        `);
        await prisma.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "device_push_tokens_userId_isActive_idx"
          ON device_push_tokens ("userId", "isActive");
        `);

        await prisma.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS media_assets (
            "id" TEXT PRIMARY KEY,
            "organizationId" TEXT NOT NULL,
            "conversationId" TEXT,
            "filename" TEXT NOT NULL,
            "mimeType" TEXT NOT NULL,
            "sizeBytes" INTEGER NOT NULL,
            "storageProvider" TEXT NOT NULL DEFAULT 'DATABASE',
            "storagePath" TEXT,
            "publicUrl" TEXT,
            "data" BYTEA,
            "telegramFileId" TEXT UNIQUE,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
          );
        `);
        await prisma.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "media_assets_organizationId_createdAt_idx"
          ON media_assets ("organizationId", "createdAt");
        `);
        await prisma.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "media_assets_conversationId_idx"
          ON media_assets ("conversationId");
        `);
        this.phase2TablesEnsured = true;
      }
    } catch (e: any) {
      console.warn('⚠️ [PERSISTENCE] Phase 2 table ensure warning:', e?.message);
    }
  }

  public static async ensureTable(): Promise<void> {
    if (this.tableEnsured) return;
    try {
      if (prisma && typeof prisma.$executeRawUnsafe === 'function') {
        await prisma.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS system_persistent_store (
            key TEXT PRIMARY KEY,
            data TEXT NOT NULL,
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
          );
        `);
        this.tableEnsured = true;
      }
    } catch (e: any) {
      console.warn('⚠️ [PERSISTENCE] Database table ensure warning:', e?.message);
    }
  }

  public static async get<T>(key: string): Promise<T | null> {
    try {
      await this.ensureTable();
      if (prisma && typeof prisma.$queryRawUnsafe === 'function') {
        const rows: any = await prisma.$queryRawUnsafe(
          `SELECT data FROM system_persistent_store WHERE key = $1 LIMIT 1`,
          key
        );
        if (Array.isArray(rows) && rows.length > 0 && rows[0].data) {
          return JSON.parse(rows[0].data) as T;
        }
      }
    } catch (e: any) {
      console.warn(`⚠️ [PERSISTENCE] Failed to fetch key "${key}" from Supabase:`, e?.message);
    }
    return null;
  }

  public static async set<T>(key: string, data: T): Promise<void> {
    try {
      await this.ensureTable();
      if (prisma && typeof prisma.$executeRawUnsafe === 'function') {
        const jsonStr = JSON.stringify(data);
        await prisma.$executeRawUnsafe(
          `INSERT INTO system_persistent_store (key, data, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (key) DO UPDATE SET data = $2, updated_at = NOW()`,
          key,
          jsonStr
        );
      }
    } catch (e: any) {
      console.warn(`⚠️ [PERSISTENCE] Failed to save key "${key}" to Supabase:`, e?.message);
    }
  }
}
