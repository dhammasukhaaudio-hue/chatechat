import crypto from 'crypto';
import { prisma } from '@chatechat/database';
import { PersistentStore } from '../common/persistent-store.service';

interface FirebaseServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

export class PushService {
  private static cachedAccessToken: string | null = null;
  private static cachedAccessTokenExpiresAt = 0;
  private static cachedConfig: FirebaseServiceAccount | null | undefined = undefined;

  private static loadServiceAccount(): FirebaseServiceAccount | null {
    if (this.cachedConfig !== undefined) return this.cachedConfig;

    const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
    if (rawJson) {
      try {
        const jsonStr = rawJson.startsWith('{')
          ? rawJson
          : Buffer.from(rawJson, 'base64').toString('utf8');
        const parsed = JSON.parse(jsonStr);
        if (parsed.project_id && parsed.client_email && parsed.private_key) {
          this.cachedConfig = {
            project_id: parsed.project_id,
            client_email: parsed.client_email,
            private_key: String(parsed.private_key).replace(/\\n/g, '\n'),
          };
          return this.cachedConfig;
        }
      } catch (e: any) {
        console.warn('⚠️ [PUSH] Invalid FIREBASE_SERVICE_ACCOUNT_JSON:', e?.message);
      }
    }

    const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
    const privateKey = process.env.FIREBASE_PRIVATE_KEY?.trim();

    if (projectId && clientEmail && privateKey) {
      this.cachedConfig = {
        project_id: projectId,
        client_email: clientEmail,
        private_key: privateKey.replace(/\\n/g, '\n'),
      };
      return this.cachedConfig;
    }

    this.cachedConfig = null;
    return null;
  }

  public static isConfigured(): boolean {
    return !!this.loadServiceAccount();
  }

  private static base64Url(input: string | Buffer): string {
    return Buffer.from(input)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  private static async getGoogleAccessToken(sa: FirebaseServiceAccount): Promise<string | null> {
    const now = Math.floor(Date.now() / 1000);
    if (this.cachedAccessToken && now < this.cachedAccessTokenExpiresAt - 60) {
      return this.cachedAccessToken;
    }

    try {
      const header = this.base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const claim = this.base64Url(
        JSON.stringify({
          iss: sa.client_email,
          scope: 'https://www.googleapis.com/auth/firebase.messaging',
          aud: 'https://oauth2.googleapis.com/token',
          iat: now,
          exp: now + 3600,
        })
      );
      const unsigned = `${header}.${claim}`;
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(unsigned);
      signer.end();
      const signature = signer.sign(sa.private_key);
      const assertion = `${unsigned}.${this.base64Url(signature)}`;

      const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
      });

      const data = (await res.json()) as any;
      if (!res.ok || !data.access_token) {
        console.warn('⚠️ [PUSH] Google OAuth token failed:', data?.error_description || data?.error);
        return null;
      }

      this.cachedAccessToken = data.access_token;
      this.cachedAccessTokenExpiresAt = now + (Number(data.expires_in) || 3000);
      return this.cachedAccessToken;
    } catch (err: any) {
      console.warn('⚠️ [PUSH] OAuth error:', err?.message);
      return null;
    }
  }

  public static async registerToken(params: {
    userId: string;
    organizationId: string;
    token: string;
    platform?: string;
    deviceName?: string;
  }) {
    await PersistentStore.ensurePhase2Tables();
    const cleanToken = params.token.trim();
    if (!cleanToken) throw new Error('Push token is required');

    return prisma.devicePushToken.upsert({
      where: { token: cleanToken },
      update: {
        userId: params.userId,
        organizationId: params.organizationId,
        platform: (params.platform || 'ANDROID').toUpperCase(),
        deviceName: params.deviceName || null,
        isActive: true,
        lastUsedAt: new Date(),
      },
      create: {
        id: crypto.randomUUID(),
        userId: params.userId,
        organizationId: params.organizationId,
        token: cleanToken,
        platform: (params.platform || 'ANDROID').toUpperCase(),
        deviceName: params.deviceName || null,
        isActive: true,
      },
    });
  }

  public static async unregisterToken(token: string, userId?: string) {
    await PersistentStore.ensurePhase2Tables();
    const cleanToken = token.trim();
    if (!cleanToken) return;
    await prisma.devicePushToken
      .updateMany({
        where: userId ? { token: cleanToken, userId } : { token: cleanToken },
        data: { isActive: false },
      })
      .catch(() => {});
  }

  public static async getOrgTokenCount(organizationId: string): Promise<number> {
    await PersistentStore.ensurePhase2Tables();
    try {
      return await prisma.devicePushToken.count({
        where: { organizationId, isActive: true },
      });
    } catch {
      return 0;
    }
  }

  public static async notifyOrganization(
    organizationId: string,
    payload: {
      messageId: string;
      conversationId: string;
      title: string;
      body: string;
    }
  ): Promise<void> {
    const sa = this.loadServiceAccount();
    if (!sa) return;

    try {
      await PersistentStore.ensurePhase2Tables();
      const tokens = await prisma.devicePushToken.findMany({
        where: { organizationId, isActive: true },
      });
      if (!tokens || tokens.length === 0) return;

      const accessToken = await this.getGoogleAccessToken(sa);
      if (!accessToken) return;

      const endpoint = `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`;
      const cleanTitle = (payload.title || 'ChateChat').slice(0, 120);
      const cleanBody = (payload.body || 'မက်ဆေ့ခ်ျအသစ် ရောက်ရှိလာပါသည်').slice(0, 240);

      await Promise.all(
        tokens.map(async (row: any) => {
          try {
            const res = await fetch(endpoint, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                message: {
                  token: row.token,
                  notification: {
                    title: cleanTitle,
                    body: cleanBody,
                  },
                  data: {
                    messageId: String(payload.messageId || ''),
                    conversationId: String(payload.conversationId || ''),
                    title: cleanTitle,
                    body: cleanBody,
                    orgId: String(organizationId),
                  },
                  android: {
                    priority: 'HIGH',
                    notification: {
                      channel_id: 'chatechat_messages',
                      sound: 'default',
                      notification_priority: 'PRIORITY_MAX',
                    },
                  },
                },
              }),
            });

            if (!res.ok) {
              const errJson = (await res.json().catch(() => ({}))) as any;
              const errCode =
                errJson?.error?.details?.[0]?.errorCode ||
                errJson?.error?.status ||
                '';
              if (
                res.status === 404 ||
                errCode === 'UNREGISTERED' ||
                errCode === 'INVALID_ARGUMENT'
              ) {
                await prisma.devicePushToken
                  .update({ where: { id: row.id }, data: { isActive: false } })
                  .catch(() => {});
              }
            }
          } catch {}
        })
      );
    } catch (err: any) {
      console.warn('⚠️ [PUSH] Dispatch warning:', err?.message);
    }
  }
}
