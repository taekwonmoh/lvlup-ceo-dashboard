import { createHmac, timingSafeEqual } from 'node:crypto';

export const READ_TTL_SEC = 15 * 60;

export function photoSecret(env: { CRM_TOKEN_SECRET?: string }) {
  return env.CRM_TOKEN_SECRET || 'dev-only-secret';
}

export function signParts(secret: string, parts: string[]): string {
  return createHmac('sha256', secret).update(parts.join('.')).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function readUrl(secret: string, bucket: string, storagePath: string) {
  const exp = Math.floor(Date.now() / 1000) + READ_TTL_SEC;
  const sig = signParts(secret, ['read', bucket, storagePath, String(exp)]);
  const url = `/v1/me/photos/file?bucket=${encodeURIComponent(bucket)}&path=${encodeURIComponent(storagePath)}&exp=${exp}&sig=${sig}`;
  return { url, expiresAt: new Date(exp * 1000).toISOString(), expiresInSeconds: READ_TTL_SEC };
}

export function uploadUrl(secret: string, grantId: string, exp: number) {
  const sig = signParts(secret, ['upload', grantId, String(exp)]);
  return `/v1/me/photos/uploads/${grantId}?exp=${exp}&sig=${sig}`;
}
