import { getApiBaseUrl } from './api-config';

const TOKEN_STORAGE_KEY = 'chatechat_auth_token';

export function getAuthToken(): string {
  if (typeof window === 'undefined') return '';
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function isJwtFormat(token?: string | null): boolean {
  return !!token && typeof token === 'string' && token.split('.').length === 3;
}

export function setAuthToken(token: string) {
  if (typeof window === 'undefined' || !token) return;
  try {
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {}
}

export function clearAuthToken() {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {}
}

export function getAuthHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra || {});
  const token = getAuthToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
}

export function appendMediaToken(rawUrl?: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return trimmed;

  let fullUrl = trimmed;
  if (trimmed.startsWith('/')) {
    fullUrl = `${getApiBaseUrl()}${trimmed}`;
  }

  const token = getAuthToken();
  if (!token) return fullUrl;
  if (!fullUrl.includes('/api/v1/media/')) return fullUrl;
  if (fullUrl.includes('token=')) return fullUrl;

  const separator = fullUrl.includes('?') ? '&' : '?';
  return `${fullUrl}${separator}token=${encodeURIComponent(token)}`;
}

export async function authFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const headers = getAuthHeaders(init?.headers);
  const res = await fetch(input, { ...init, headers });

  if (res.status === 401 && typeof window !== 'undefined') {
    clearAuthToken();
    window.dispatchEvent(new Event('chatechat:unauthorized'));
  }

  return res;
}
