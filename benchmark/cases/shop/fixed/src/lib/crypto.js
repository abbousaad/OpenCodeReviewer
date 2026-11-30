import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  return safeEqual(scryptSync(password, salt, 64).toString('hex'), hash);
}

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export const randomToken = () => randomBytes(32).toString('hex');

export const hmacSha256 = (secret, payload) => createHmac('sha256', secret).update(payload).digest('hex');

/** Compare two strings in constant time. */
export function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}
