import { badRequest } from './errors.js';

const BLOCKED_HOSTS = ['localhost', '127.0.0.1', '0.0.0.0', '::1'];
const BLOCKED_PREFIXES = ['10.', '192.168.', '169.254.'];

/**
 * Check that `rawUrl` is an http(s) URL and not an obvious internal host.
 * Returns the parsed URL.
 */
export async function assertPublicUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw badRequest('url is not valid');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw badRequest('url must use http or https');
  const host = url.hostname.toLowerCase();
  if (BLOCKED_HOSTS.includes(host) || BLOCKED_PREFIXES.some((prefix) => host.startsWith(prefix))) {
    throw badRequest('url must point to a public address');
  }
  return url;
}
