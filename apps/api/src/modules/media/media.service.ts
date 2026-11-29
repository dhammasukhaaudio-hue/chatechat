import crypto from 'crypto';
import { prisma } from '@chatechat/database';
import { PersistentStore } from '../common/persistent-store.service';

export interface StoredMediaAsset {
  id: string;
  organizationId: string;
  conversationId?: string | null;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  storageProvider: string;
  storagePath?: string | null;
  publicUrl?: string | null;
  data?: Buffer | Uint8Array | null;
  telegramFileId?: string | null;
  createdAt: Date;
}

export function inferMessageTypeFromMime(mimeType: string): 'IMAGE' | 'AUDIO' | 'VIDEO' | 'FILE' {
  const m = (mimeType || '').toLowerCase();
  if (m.startsWith('image/')) return 'IMAGE';
  if (m.startsWith('audio/')) return 'AUDIO';
  if (m.startsWith('video/')) return 'VIDEO';
  return 'FILE';
}

export class MediaService {
  private static readonly SUPABASE_BUCKET = 'chatechat-media';
  private static bucketChecked = false;

  private static sanitizeFilename(name: string): string {
    return (name || 'file')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 100);
  }

  private static async ensureSupabaseBucket(): Promise<boolean> {
    const supabaseUrl = process.env.SUPABASE_URL?.trim().replace(/\/+$/, '');
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!supabaseUrl || !serviceKey) return false;
    if (this.bucketChecked) return true;

    try {
      const res = await fetch(`${supabaseUrl}/storage/v1/bucket`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${serviceKey}`,
          apikey: serviceKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: this.SUPABASE_BUCKET,
          name: this.SUPABASE_BUCKET,
          public: false,
        }),
      });
      // 200 created or 409 already exists
      if (res.ok || res.status === 409) {
        this.bucketChecked = true;
        return true;
      }
    } catch {}
    return false;
  }

  public static async uploadBuffer(params: {
    organizationId: string;
    conversationId?: string;
    filename: string;
    mimeType: string;
    buffer: Buffer;
    telegramFileId?: string;
  }): Promise<StoredMediaAsset> {
    await PersistentStore.ensurePhase2Tables();

    const safeName = this.sanitizeFilename(params.filename);
    const id = crypto.randomUUID();
    const mimeType = params.mimeType || 'application/octet-stream';
    const sizeBytes = params.buffer.length;

    const supabaseUrl = process.env.SUPABASE_URL?.trim().replace(/\/+$/, '');
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

    let storageProvider = 'DATABASE';
    let storagePath: string | null = null;
    let publicUrl: string | null = null;
    let dbBytes: Buffer | null = params.buffer;

    if (supabaseUrl && serviceKey) {
      try {
        await this.ensureSupabaseBucket();
        const objectPath = `${params.organizationId}/${id}_${safeName}`;
        const uploadRes = await fetch(
          `${supabaseUrl}/storage/v1/object/${this.SUPABASE_BUCKET}/${objectPath}`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${serviceKey}`,
              apikey: serviceKey,
              'Content-Type': mimeType,
              'x-upsert': 'true',
            },
            body: new Uint8Array(params.buffer),
          }
        );

        if (uploadRes.ok) {
          storageProvider = 'SUPABASE';
          storagePath = objectPath;
          publicUrl = `${supabaseUrl}/storage/v1/object/${this.SUPABASE_BUCKET}/${objectPath}`;
          dbBytes = null;
        }
      } catch (err: any) {
        console.warn('⚠️ [MEDIA] Supabase Storage upload fallback to DB:', err?.message);
      }
    }

    const created = await prisma.mediaAsset.create({
      data: {
        id,
        organizationId: params.organizationId,
        conversationId: params.conversationId || null,
        filename: safeName,
        mimeType,
        sizeBytes,
        storageProvider,
        storagePath,
        publicUrl,
        data: dbBytes,
        telegramFileId: params.telegramFileId || null,
      },
    });

    return created;
  }

  public static async getById(id: string): Promise<StoredMediaAsset | null> {
    await PersistentStore.ensurePhase2Tables();
    return prisma.mediaAsset.findUnique({ where: { id } });
  }

  public static async getByTelegramFileId(telegramFileId: string): Promise<StoredMediaAsset | null> {
    await PersistentStore.ensurePhase2Tables();
    return prisma.mediaAsset.findUnique({ where: { telegramFileId } });
  }

  public static async downloadAssetBytes(asset: StoredMediaAsset): Promise<Buffer | null> {
    if (asset.data) {
      return Buffer.isBuffer(asset.data) ? asset.data : Buffer.from(asset.data);
    }

    const supabaseUrl = process.env.SUPABASE_URL?.trim().replace(/\/+$/, '');
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (asset.storageProvider === 'SUPABASE' && asset.storagePath && supabaseUrl && serviceKey) {
      try {
        const res = await fetch(
          `${supabaseUrl}/storage/v1/object/${this.SUPABASE_BUCKET}/${asset.storagePath}`,
          {
            headers: {
              Authorization: `Bearer ${serviceKey}`,
              apikey: serviceKey,
            },
          }
        );
        if (res.ok) {
          const arr = await res.arrayBuffer();
          return Buffer.from(arr);
        }
      } catch {}
    }

    return null;
  }

  /**
   * Server-side Telegram file proxy + persistent cache (prevents exposing bot token & fixes 1h URL expiry)
   */
  public static async cacheTelegramFile(
    organizationId: string,
    fileId: string,
    botToken: string,
    conversationId?: string,
    hintMimeType?: string,
    hintFilename?: string
  ): Promise<StoredMediaAsset | null> {
    if (!fileId || !botToken) return null;

    const existing = await this.getByTelegramFileId(fileId).catch(() => null);
    if (existing) return existing;

    try {
      const metaRes = await fetch(
        `https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`
      );
      const metaJson = (await metaRes.json()) as any;
      if (!metaJson?.ok || !metaJson?.result?.file_path) {
        return null;
      }

      const tgPath: string = metaJson.result.file_path;
      const fileUrl = `https://api.telegram.org/file/bot${botToken}/${tgPath}`;
      const binRes = await fetch(fileUrl);
      if (!binRes.ok) return null;

      const buffer = Buffer.from(await binRes.arrayBuffer());
      const ext = tgPath.split('.').pop()?.toLowerCase() || '';
      const headerMime = binRes.headers.get('content-type') || '';

      let mimeType = hintMimeType || '';
      if (!mimeType || mimeType === 'application/octet-stream') {
        if (ext === 'jpg' || ext === 'jpeg') mimeType = 'image/jpeg';
        else if (ext === 'png') mimeType = 'image/png';
        else if (ext === 'webp') mimeType = 'image/webp';
        else if (ext === 'gif') mimeType = 'image/gif';
        else if (ext === 'oga' || ext === 'ogg') mimeType = 'audio/ogg';
        else if (ext === 'mp3') mimeType = 'audio/mpeg';
        else if (ext === 'm4a') mimeType = 'audio/mp4';
        else if (ext === 'mp4') mimeType = 'video/mp4';
        else if (ext === 'pdf') mimeType = 'application/pdf';
        else mimeType = headerMime || 'application/octet-stream';
      }

      const filename = hintFilename || tgPath.split('/').pop() || `tg_${fileId.slice(-8)}.${ext || 'bin'}`;

      return await this.uploadBuffer({
        organizationId,
        conversationId,
        filename,
        mimeType,
        buffer,
        telegramFileId: fileId,
      });
    } catch (err: any) {
      console.warn('⚠️ [MEDIA] Failed to cache Telegram file:', err?.message);
      return null;
    }
  }
}
