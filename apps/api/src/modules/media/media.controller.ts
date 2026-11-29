import { Request, Response, Router } from 'express';
import multer from 'multer';
import {
  AuthTokenPayload,
  requireAuth,
  requireAuthOrQueryToken,
  resolveAuthorizedOrgId,
} from '../auth/jwt.service';
import { inferMessageTypeFromMime, MediaService } from './media.service';
import { telegramPollingService } from '../webhooks/telegram-polling.service';

export const mediaRouter = Router();

const ALLOWED_MIME_PREFIXES = ['image/', 'audio/', 'video/'];
const ALLOWED_EXACT_MIMES = new Set([
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/zip',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024, // 15 MB
  },
  fileFilter: (_req, file, cb) => {
    const mime = (file.mimetype || '').toLowerCase();
    const allowed =
      ALLOWED_MIME_PREFIXES.some((p) => mime.startsWith(p)) ||
      ALLOWED_EXACT_MIMES.has(mime);
    if (!allowed) {
      cb(new Error('Unsupported file type. Allowed: images, audio, video, PDF, Office docs, txt/csv.'));
      return;
    }
    cb(null, true);
  },
});

async function streamBufferResponse(
  req: Request,
  res: Response,
  buffer: Buffer,
  mimeType: string,
  filename: string
) {
  res.setHeader('Content-Type', mimeType || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${filename.replace(/"/g, '')}"`);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.setHeader('Accept-Ranges', 'bytes');

  const total = buffer.length;
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match) {
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
      if (start <= end && start < total) {
        const chunk = buffer.subarray(start, end + 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', chunk.length.toString());
        return res.send(chunk);
      }
    }
  }

  res.setHeader('Content-Length', total.toString());
  return res.send(buffer);
}

/**
 * 1. Upload Image, Voice Note, Video, or Document
 */
mediaRouter.post(
  '/upload',
  requireAuth,
  (req: Request, res: Response, next) => {
    upload.single('file')(req, res, (err: any) => {
      if (err) {
        return res.status(400).json({ success: false, error: err.message || 'File upload error' });
      }
      return next();
    });
  },
  async (req: Request, res: Response) => {
    const authUser = (req as any).authUser as AuthTokenPayload;
    const requestedOrg = req.body?.organizationId as string | undefined;
    const authorizedOrg = resolveAuthorizedOrgId(authUser, requestedOrg);

    if (!authorizedOrg) {
      return res.status(403).json({ success: false, error: 'Forbidden organization access' });
    }

    const file = req.file;
    if (!file) {
      return res.status(400).json({ success: false, error: 'No file uploaded' });
    }

    try {
      const conversationId = req.body?.conversationId ? String(req.body.conversationId) : undefined;
      const saved = await MediaService.uploadBuffer({
        organizationId: authorizedOrg,
        conversationId,
        filename: file.originalname || `upload_${Date.now()}`,
        mimeType: file.mimetype || 'application/octet-stream',
        buffer: file.buffer,
      });

      return res.status(201).json({
        success: true,
        media: {
          id: saved.id,
          url: `/api/v1/media/${saved.id}`,
          filename: saved.filename,
          mimeType: saved.mimeType,
          sizeBytes: saved.sizeBytes,
          messageType: inferMessageTypeFromMime(saved.mimeType),
        },
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Failed to persist media file' });
    }
  }
);

/**
 * 2. Proxy & Cache Inbound Telegram Files by file_id (Never exposes bot token)
 */
mediaRouter.get('/telegram/:orgId/:fileId', requireAuthOrQueryToken, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { orgId, fileId } = req.params;
  const authorizedOrg = resolveAuthorizedOrgId(authUser, orgId);
  if (!authorizedOrg) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    let asset = await MediaService.getByTelegramFileId(fileId);
    if (!asset) {
      const token = telegramPollingService.getSavedToken(orgId);
      if (token) {
        asset = await MediaService.cacheTelegramFile(orgId, fileId, token);
      }
    }

    if (!asset) {
      return res.status(404).json({ success: false, error: 'Telegram media not found or expired' });
    }

    const bytes = await MediaService.downloadAssetBytes(asset);
    if (!bytes) {
      return res.status(404).json({ success: false, error: 'Media binary unavailable' });
    }

    return streamBufferResponse(req, res, bytes, asset.mimeType, asset.filename);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Media proxy failed' });
  }
});

/**
 * 3. Legacy Telegram file_path proxy (sanitized legacy URLs without exposing bot token)
 */
mediaRouter.get('/telegram-path/:orgId', requireAuthOrQueryToken, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { orgId } = req.params;
  const filePath = (req.query.path as string | undefined)?.trim();

  const authorizedOrg = resolveAuthorizedOrgId(authUser, orgId);
  if (!authorizedOrg) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }
  if (!filePath || filePath.includes('..')) {
    return res.status(400).json({ success: false, error: 'Invalid Telegram path' });
  }

  const token = telegramPollingService.getSavedToken(orgId);
  if (!token) {
    return res.status(404).json({ success: false, error: 'Telegram bot token not found' });
  }

  try {
    const binRes = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
    if (!binRes.ok) {
      return res.status(404).json({ success: false, error: 'Legacy Telegram file expired' });
    }
    const buf = Buffer.from(await binRes.arrayBuffer());
    const mime = binRes.headers.get('content-type') || 'image/jpeg';
    const filename = filePath.split('/').pop() || 'telegram_file';
    return streamBufferResponse(req, res, buf, mime, filename);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Legacy proxy failed' });
  }
});

/**
 * 4. Retrieve Stored Media Asset (Supports HTTP Range for audio/video playback)
 */
mediaRouter.get('/:id', requireAuthOrQueryToken, async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { id } = req.params;

  try {
    const asset = await MediaService.getById(id);
    if (!asset) {
      return res.status(404).json({ success: false, error: 'Media asset not found' });
    }

    const authorizedOrg = resolveAuthorizedOrgId(authUser, asset.organizationId);
    if (!authorizedOrg) {
      return res.status(403).json({ success: false, error: 'Forbidden organization access' });
    }

    const bytes = await MediaService.downloadAssetBytes(asset);
    if (!bytes) {
      return res.status(404).json({ success: false, error: 'Media content not found' });
    }

    return streamBufferResponse(req, res, bytes, asset.mimeType, asset.filename);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to read media' });
  }
});
