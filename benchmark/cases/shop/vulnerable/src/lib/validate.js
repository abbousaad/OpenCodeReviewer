import { badRequest } from './errors.js';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function requireObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Send a JSON object');
  return body;
}

/** Reject keys other than `allowed`. */
export function onlyKeys(body, allowed) {
  const extra = Object.keys(requireObject(body)).filter((key) => !allowed.includes(key));
  if (extra.length) throw badRequest(`Unexpected field: ${extra.join(', ')}`);
  return body;
}

export function requireString(value, name, { min = 1, max = 200 } = {}) {
  if (typeof value !== 'string' || value.trim().length < min || value.trim().length > max) {
    throw badRequest(`${name} must contain ${min}-${max} characters`);
  }
  return value.trim();
}

export function requireInt(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw badRequest(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function requireEmail(value) {
  const email = requireString(value, 'email', { max: 254 }).toLowerCase();
  if (!EMAIL.test(email)) throw badRequest('email is not valid');
  return email;
}

export function requirePassword(value) {
  if (typeof value !== 'string' || value.length < 10 || value.length > 200) {
    throw badRequest('password must contain 10-200 characters');
  }
  return value;
}

/** Parse an integer from a query string or path parameter. */
export function parseIntParam(value, name, options) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw badRequest(`${name} must be a number`);
  return requireInt(Number(value), name, options);
}
