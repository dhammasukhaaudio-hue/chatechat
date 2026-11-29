import { Request, Response, Router } from 'express';
import { AuthTokenPayload, requireAuth, resolveAuthorizedOrgId } from '../auth/jwt.service';
import { PushService } from './push.service';

export const pushRouter = Router();

pushRouter.use(requireAuth);

pushRouter.post('/register', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { token, platform = 'ANDROID', deviceName, organizationId } = req.body || {};

  if (!token || typeof token !== 'string' || !token.trim()) {
    return res.status(400).json({ success: false, error: 'Push token is required' });
  }

  const authorizedOrg = resolveAuthorizedOrgId(authUser, organizationId);
  if (!authorizedOrg) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    const saved = await PushService.registerToken({
      userId: authUser.userId,
      organizationId: authorizedOrg,
      token: token.trim(),
      platform: platform.toString(),
      deviceName: deviceName ? String(deviceName) : undefined,
    });
    return res.json({ success: true, id: saved.id, fcmConfigured: PushService.isConfigured() });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to register push token' });
  }
});

pushRouter.post('/unregister', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { token } = req.body || {};

  if (!token || typeof token !== 'string') {
    return res.status(400).json({ success: false, error: 'Push token is required' });
  }

  try {
    await PushService.unregisterToken(token, authUser.userId);
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message });
  }
});

pushRouter.get('/status', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const authorizedOrg = resolveAuthorizedOrgId(authUser, req.query.organizationId as string | undefined);
  if (!authorizedOrg) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  const registeredDevices = await PushService.getOrgTokenCount(authorizedOrg);
  return res.json({
    success: true,
    fcmConfigured: PushService.isConfigured(),
    registeredDevices,
  });
});
