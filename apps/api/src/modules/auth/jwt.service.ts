import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { NextFunction, Request, Response } from 'express';

export interface AuthTokenPayload {
  userId: string;
  email: string;
  name: string;
  role: string;
  userType: 'SYSTEM' | 'APP';
  organizationId: string;
}

let jwtWarningLogged = false;

function getJwtSecret(): string {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim()) {
    return process.env.JWT_SECRET.trim();
  }
  if (!jwtWarningLogged) {
    jwtWarningLogged = true;
    console.warn(
      '⚠️ [SECURITY] JWT_SECRET env var not set; using deterministic derived secret. Configure JWT_SECRET in Render Env Vars.'
    );
  }
  return crypto
    .createHmac('sha256', 'chatechat-jwt-v1')
    .update(process.env.DATABASE_URL || 'local-dev-secret')
    .digest('hex');
}

export function signAuthToken(payload: AuthTokenPayload): string {
  return jwt.sign(payload, getJwtSecret(), { expiresIn: '30d' });
}

export function verifyAuthToken(token: string): AuthTokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  try {
    const decoded = jwt.verify(token, getJwtSecret()) as any;
    if (!decoded || !decoded.userId || !decoded.organizationId) return null;
    return {
      userId: String(decoded.userId),
      email: String(decoded.email || ''),
      name: String(decoded.name || ''),
      role: String(decoded.role || 'AGENT').toUpperCase(),
      userType: decoded.userType === 'SYSTEM' ? 'SYSTEM' : 'APP',
      organizationId: String(decoded.organizationId),
    };
  } catch {
    return null;
  }
}

export function extractBearerToken(req: Request, allowQueryToken = false): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  if (allowQueryToken && typeof req.query?.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim();
  }
  return null;
}

export function isSystemAdmin(user?: AuthTokenPayload | null): boolean {
  if (!user) return false;
  return user.userType === 'SYSTEM' && ['SUPER_ADMIN', 'ADMIN'].includes(user.role.toUpperCase());
}

export function resolveAuthorizedOrgId(user: AuthTokenPayload, requestedOrgId?: string): string | null {
  const cleanReq = requestedOrgId ? requestedOrgId.toString().trim() : '';
  if (isSystemAdmin(user)) {
    return cleanReq || user.organizationId || 'org_royal';
  }
  const userOrg = (user.organizationId || '').trim();
  if (!userOrg) return null;
  if (cleanReq && cleanReq.toLowerCase() !== userOrg.toLowerCase()) {
    return null;
  }
  return userOrg;
}

function authenticateRequest(allowQueryToken: boolean) {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = extractBearerToken(req, allowQueryToken);
    if (!token) {
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        error: 'Authentication required',
      });
    }
    const payload = verifyAuthToken(token);
    if (!payload) {
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        error: 'Invalid or expired authentication token',
      });
    }
    (req as any).authUser = payload;
    return next();
  };
}

export const requireAuth = authenticateRequest(false);
export const requireAuthOrQueryToken = authenticateRequest(true);

export function requireSystemAdmin(req: Request, res: Response, next: NextFunction) {
  const authUser = (req as any).authUser as AuthTokenPayload | undefined;
  if (!authUser) {
    return res.status(401).json({
      success: false,
      code: 'UNAUTHORIZED',
      error: 'Authentication required',
    });
  }
  if (!isSystemAdmin(authUser)) {
    return res.status(403).json({
      success: false,
      code: 'FORBIDDEN',
      error: 'System Administrator privilege required',
    });
  }
  return next();
}
