import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { badRequest } from './errors.js';

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

const isPublicAddress = (address) => !blocked.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');

/**
 * Check that `rawUrl` is an http(s) URL whose host resolves only to public
 * addresses. Returns the parsed URL.
 */
export async function assertPublicUrl(rawUrl, { resolve = lookup } = {}) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw badRequest('url is not valid');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw badRequest('url must use http or https');
  if (url.username || url.password) throw badRequest('url must not contain credentials');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [{ address: host }] : await resolve(host, { all: true }).catch(() => []);
  if (!addresses.length) throw badRequest('url host does not resolve');
  if (!addresses.every(({ address }) => isPublicAddress(address))) {
    throw badRequest('url must point to a public address');
  }
  return url;
}
