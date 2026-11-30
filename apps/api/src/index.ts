import dns from 'node:dns';
if (typeof dns.setDefaultResultOrder === 'function') {
  dns.setDefaultResultOrder('ipv4first');
}

import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import fs from 'fs';
import path from 'path';
import { prisma } from '@chatechat/database';
import { webhookRouter } from './modules/webhooks/webhook.controller';
import { chatRouter } from './modules/chat/chat.controller';
import { aiRouter } from './modules/ai/ai.controller';
import { financialRouter } from './modules/financial/financial.controller';
import { adminRouter } from './modules/admin/admin.controller';
import { authRouter } from './modules/auth/auth.controller';
import { mediaRouter } from './modules/media/media.controller';
import { pushRouter } from './modules/push/push.controller';
import { getAdminPortalHtml } from './modules/admin/admin-view';
import { SOCKET_EVENTS } from '@chatechat/shared-types';
import { OutboundService } from './modules/chat/outbound.service';
import { telegramPollingService } from './modules/webhooks/telegram-polling.service';
import { telegramOtpService } from './modules/auth/telegram-otp.service';
import { extractTelegramChatId } from './modules/chat/chat-repository.service';
import { AuthTokenPayload, resolveAuthorizedOrgId, verifyAuthToken } from './modules/auth/jwt.service';
import { PersistentStore } from './modules/common/persistent-store.service';

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);

// Strict CORS Allowlist (Web Dashboard, Local Dev, Capacitor Android WebView, custom CORS_ORIGINS)
const DEFAULT_ALLOWED_ORIGINS = [
  'https://chatechat.onrender.com',
  'http://localhost:3000',
  'http://localhost:4000',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:4000',
  'http://localhost',
  'https://localhost',
  'capacitor://localhost',
];
const EXTRA_ORIGINS = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const ALLOWED_ORIGINS = new Set([...DEFAULT_ALLOWED_ORIGINS, ...EXTRA_ORIGINS]);

const corsOriginValidator = (
  origin: string | undefined,
  callback: (err: Error | null, allow?: boolean) => void
) => {
  if (!origin || ALLOWED_ORIGINS.has(origin)) {
    callback(null, true);
    return;
  }
  callback(null, false);
};

const io = new SocketIOServer(server, {
  cors: {
    origin: corsOriginValidator,
    methods: ['GET', 'POST'],
    credentials: true,
  },
});

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);

// Middleware with rawBody preservation for HMAC signature verification
app.use(
  express.json({
    limit: '15mb',
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use(
  cors({
    origin: corsOriginValidator,
    credentials: true,
  })
);

// Rate Limiters
const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many authentication attempts. Please try again later.' },
});

const apiRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) =>
    req.path.startsWith('/media') ||
    req.path === '/auth/telegram-otp/webhook' ||
    req.path === '/auth/otp-status' ||
    req.path === '/webhooks/messenger' ||
    req.path.startsWith('/webhooks/viber/') ||
    req.path.startsWith('/webhooks/tiktok/') ||
    /^\/webhooks\/telegram\/\d+$/.test(req.path),
  message: { success: false, error: 'Rate limit exceeded. Please slow down.' },
});

app.use('/api/v1/auth/login', authRateLimiter);
app.use('/api/v1/auth/admin/login', authRateLimiter);
app.use('/api/v1/auth/register', authRateLimiter);
app.use('/api/v1/auth/reset-password', authRateLimiter);
app.use('/api/v1', apiRateLimiter);

// Health check endpoint for Render / UptimeRobot 24/7 Keep-Alive (Server & Database)
app.get('/health', async (_req, res) => {
  let dbStatus = 'connected';
  try {
    if (prisma && prisma.user) {
      await prisma.user.findFirst({ select: { id: true } });
    } else {
      dbStatus = 'unavailable';
    }
  } catch {
    dbStatus = 'offline_or_fallback';
  }

  res.json({
    status: 'ok',
    service: 'ChateChat Fullstack Platform (Frontend & Backend)',
    database: dbStatus,
    timestamp: new Date().toISOString(),
  });
});

// Attach socket emitter and io instance to request object for controllers
app.use((req: any, _res, next) => {
  req.io = io;
  req.socketEmitter = (event: string, room: string, data: any) => {
    io.to(room).emit(event, data);
  };
  next();
});

// Super Admin & Payment Engine Back-Office Portal
app.get(['/admin', '/admin-login', '/super-admin', '/admin/portal'], (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(getAdminPortalHtml());
});

// Register Webhook Pipeline, Chat REST APIs, Media Proxy, Push & Auth Controllers
app.use('/api/v1/webhooks', webhookRouter);
app.use('/api/v1/chat', chatRouter);
app.use('/api/v1/ai', aiRouter);
app.use('/api/v1/financial', financialRouter);
app.use('/api/v1/admin', adminRouter);
app.use('/api/v1/auth', authRouter);
app.use('/api/v1/media', mediaRouter);
app.use('/api/v1/push', pushRouter);

// =========================================================================
// Mobile Android APK Download & App Version Check Service
// =========================================================================
app.get(['/api/v1/app/version', '/app/version'], (_req, res) => {
  const versionPaths = [
    path.resolve(__dirname, '../static/releases/version.json'),
    path.resolve(__dirname, '../../api/static/releases/version.json'),
    path.resolve(__dirname, '../../apps/api/static/releases/version.json'),
    path.resolve(process.cwd(), 'apps/api/static/releases/version.json'),
    path.resolve(process.cwd(), 'static/releases/version.json'),
  ];

  let versionData: any = {
    versionCode: 5,
    versionName: '1.3.0',
    apkUrl: 'https://chatechat.onrender.com/download/apk',
    releaseNotes: 'Latest ChateChat Update',
    forceUpdate: false,
  };

  for (const vp of versionPaths) {
    if (fs.existsSync(vp)) {
      try {
        versionData = JSON.parse(fs.readFileSync(vp, 'utf-8'));
        break;
      } catch {}
    }
  }

  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  return res.json({ success: true, ...versionData });
});

app.get(['/download/apk', '/app.apk', '/apk', '/dl', '/download/chatechat.apk'], (_req, res) => {
  const possiblePaths = [
    path.resolve(__dirname, '../static/releases/ChateChat.apk'),
    path.resolve(__dirname, '../../api/static/releases/ChateChat.apk'),
    path.resolve(__dirname, '../../apps/api/static/releases/ChateChat.apk'),
    path.resolve(process.cwd(), 'apps/api/static/releases/ChateChat.apk'),
    path.resolve(process.cwd(), 'static/releases/ChateChat.apk'),
    path.resolve(__dirname, '../../dashboard/android/app/build/outputs/apk/debug/app-debug.apk'),
    path.resolve(__dirname, '../../dashboard/android/app/build/outputs/apk/release/app-release.apk'),
    path.resolve(__dirname, '../../../releases/ChateChat.apk'),
  ];

  for (const apkPath of possiblePaths) {
    if (fs.existsSync(apkPath)) {
      const stat = fs.statSync(apkPath);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Content-Type', 'application/vnd.android.package-archive');
      res.setHeader('Content-Disposition', 'attachment; filename="ChateChat.apk"');
      res.setHeader('Content-Length', stat.size.toString());
      return res.download(apkPath, 'ChateChat.apk', (err) => {
        if (err && !res.headersSent) {
          res.status(500).json({ status: 'error', message: 'Download error' });
        }
      });
    }
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(`
    <!DOCTYPE html>
    <html lang="my">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Download ChateChat Android APK</title>
      <style>
        body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; padding: 24px; text-align: center; }
        .card { max-width: 480px; margin: 40px auto; background: #1e293b; padding: 32px; border-radius: 24px; border: 1px solid #334155; }
        .btn { display: inline-block; background: #2563eb; color: white; padding: 12px 24px; border-radius: 12px; font-weight: bold; text-decoration: none; margin-top: 16px; }
      </style>
    </head>
    <body>
      <div class="card">
        <h2>📱 ChateChat (ချိတ်ချက်) Android App</h2>
        <p>Capacitor Android APK ထုတ်ယူခြင်း စနစ်ကို အောင်မြင်စွာ တပ်ဆင်ထားပြီး ဖြစ်ပါသည်။</p>
        <p>မိမိစက်တွင် APK တိုက်ရိုက် ထုတ်ယူလိုပါက Terminal တွင် Run ပါ:</p>
        <code style="background: #0f172a; display: block; padding: 12px; border-radius: 8px; margin: 16px 0; color: #38bdf8; font-family: monospace;">
          cd apps/dashboard/android<br>
          .\\gradlew.bat assembleDebug
        </code>
        <a href="/" class="btn">🌐 Web App သို့ ဝင်မည်</a>
      </div>
    </body>
    </html>
  `);
});

// Frontend Dashboard: Serve Next.js Static Export on root and all client routes
const DASHBOARD_OUT = path.resolve(__dirname, '../../dashboard/out');
if (fs.existsSync(DASHBOARD_OUT)) {
  console.log(`📦 Serving static dashboard from ${DASHBOARD_OUT}`);
  app.use(
    express.static(DASHBOARD_OUT, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('index.html')) {
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        }
      },
    })
  );
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/health') || req.path.startsWith('/admin')) {
      return next();
    }
    const indexPath = path.join(DASHBOARD_OUT, 'index.html');
    if (fs.existsSync(indexPath)) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      return res.sendFile(indexPath);
    }
    return next();
  });
} else {
  app.get('/', (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(getAdminPortalHtml());
  });
}

// Socket.io Real-time Event Management with Strict JWT Authentication
io.use((socket, next) => {
  const authToken =
    (socket.handshake.auth?.token as string | undefined) ||
    (typeof socket.handshake.headers?.authorization === 'string' &&
    socket.handshake.headers.authorization.toLowerCase().startsWith('bearer ')
      ? socket.handshake.headers.authorization.slice(7).trim()
      : undefined);

  if (!authToken) {
    return next(new Error('UNAUTHORIZED'));
  }

  const verified = verifyAuthToken(authToken);
  if (!verified) {
    return next(new Error('UNAUTHORIZED'));
  }

  socket.data.authUser = verified;
  return next();
});

const onlineAgentsByOrg = new Map<string, Set<string>>();

io.on('connection', (socket) => {
  const authUser = socket.data.authUser as AuthTokenPayload;
  const defaultOrg = authUser.organizationId.toLowerCase().trim();
  socket.join(`org:${defaultOrg}`);
  socket.join(`agent:${authUser.userId}`);

  if (!onlineAgentsByOrg.has(defaultOrg)) {
    onlineAgentsByOrg.set(defaultOrg, new Set());
  }
  onlineAgentsByOrg.get(defaultOrg)!.add(authUser.userId);
  io.to(`org:${defaultOrg}`).emit(SOCKET_EVENTS.AGENT_STATUS_UPDATE, {
    organizationId: defaultOrg,
    onlineAgentIds: Array.from(onlineAgentsByOrg.get(defaultOrg)!),
  });
  console.log(`⚡ Authenticated socket connected: ${socket.id} (${authUser.name} -> org:${defaultOrg})`);

  socket.on(SOCKET_EVENTS.AGENT_AUTH, ({ organizationId }: { organizationId?: string } = {}) => {
    const allowedOrg = resolveAuthorizedOrgId(authUser, organizationId) || authUser.organizationId;
    const normalizedOrg = allowedOrg.toLowerCase().trim();
    socket.join(`org:${normalizedOrg}`);
    socket.join(`agent:${authUser.userId}`);
    if (!onlineAgentsByOrg.has(normalizedOrg)) {
      onlineAgentsByOrg.set(normalizedOrg, new Set());
    }
    onlineAgentsByOrg.get(normalizedOrg)!.add(authUser.userId);
    io.to(`org:${normalizedOrg}`).emit(SOCKET_EVENTS.AGENT_STATUS_UPDATE, {
      organizationId: normalizedOrg,
      onlineAgentIds: Array.from(onlineAgentsByOrg.get(normalizedOrg)!),
    });
  });

  socket.on(SOCKET_EVENTS.AGENT_TYPING, ({ conversationId, isTyping }: { conversationId: string; isTyping?: boolean }) => {
    if (!conversationId) return;
    const orgRoom = `org:${defaultOrg}`;
    socket.to(orgRoom).emit(SOCKET_EVENTS.AGENT_TYPING, {
      conversationId,
      agentId: authUser.userId,
      agentName: authUser.name || 'Agent',
      isTyping: isTyping !== false,
    });
    if (isTyping !== false && conversationId.startsWith('conv_tg_')) {
      const chatId = extractTelegramChatId(conversationId);
      telegramPollingService.sendTypingAction(chatId, authUser.organizationId).catch(() => {});
    }
  });

  socket.on(SOCKET_EVENTS.AGENT_JOIN_CONVERSATION, async ({ conversationId }: { conversationId: string }) => {
    if (!conversationId) return;
    try {
      const conv = await prisma.conversation.findUnique({
        where: { id: conversationId },
        select: { organizationId: true },
      });
      if (conv && !resolveAuthorizedOrgId(authUser, conv.organizationId)) {
        return;
      }
    } catch {}
    socket.join(`conv:${conversationId}`);
  });

  socket.on(SOCKET_EVENTS.AGENT_LEAVE_CONVERSATION, ({ conversationId }: { conversationId: string }) => {
    if (conversationId) socket.leave(`conv:${conversationId}`);
  });

  socket.on(
    SOCKET_EVENTS.OUTGOING_MESSAGE,
    async (data: {
      conversationId: string;
      content: string;
      mediaUrl?: string;
      clientMessageId?: string;
    }) => {
      if (!data?.conversationId || !data?.content) return;
      const verifiedOrg = authUser.organizationId;
      const verifiedName = authUser.name || 'Agent';

      if (data.conversationId.startsWith('conv_tg_')) {
        const chatId = extractTelegramChatId(data.conversationId);
        await telegramPollingService.sendMessage(
          chatId,
          data.content,
          verifiedName,
          undefined,
          data.clientMessageId,
          verifiedOrg
        );
        return;
      }

      try {
        await OutboundService.dispatchOutboundMessage(
          data.conversationId,
          {
            type: 'AGENT',
            id: authUser.userId,
            name: verifiedName,
          },
          data.content,
          'TEXT',
          data.mediaUrl,
          (event, room, payload) => io.to(room).emit(event, payload)
        );
      } catch {
        const orgRoom = `org:${verifiedOrg.toLowerCase().trim()}`;
        io.to(orgRoom).emit(SOCKET_EVENTS.OUTGOING_MESSAGE, {
          message: {
            id: data.clientMessageId || `msg_agent_${Date.now()}`,
            conversationId: data.conversationId,
            senderType: 'AGENT',
            senderId: authUser.userId,
            senderName: verifiedName,
            content: data.content,
            createdAt: new Date().toISOString(),
          },
          conversationId: data.conversationId,
          clientMessageId: data.clientMessageId,
        });
      }
    }
  );

  socket.on('disconnect', () => {
    const orgSet = onlineAgentsByOrg.get(defaultOrg);
    if (orgSet) {
      orgSet.delete(authUser.userId);
      io.to(`org:${defaultOrg}`).emit(SOCKET_EVENTS.AGENT_STATUS_UPDATE, {
        organizationId: defaultOrg,
        onlineAgentIds: Array.from(orgSet),
      });
    }
    console.log(`🔌 Client disconnected: ${socket.id}`);
  });
});

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => {
  console.log(`🚀 ChateChat (ချိတ်ချက်) Backend running on http://localhost:${PORT}`);
  console.log(`📡 Inbound Webhooks: http://localhost:${PORT}/api/v1/webhooks`);
  console.log(`💬 Chat & Unified Inbox REST: http://localhost:${PORT}/api/v1/chat`);
  console.log(`🤖 Gemini Burmese AI Assistant: http://localhost:${PORT}/api/v1/ai`);

  PersistentStore.ensurePhase2Tables().catch(() => {});
  telegramOtpService.init().catch((e) => console.warn('⚠️ Telegram OTP init warning:', e?.message));
  if (process.env.DISABLE_TELEGRAM_POLLING !== 'true') {
    telegramPollingService.autoResume(io);
  } else {
    console.log('ℹ️ Telegram polling auto-resume skipped (DISABLE_TELEGRAM_POLLING=true)');
  }
});
