import { hmacSha256 } from '../../lib/crypto.js';
import { assertPublicUrl } from '../../lib/net-guard.js';

const TIMEOUT_MS = 5000;

/**
 * Send one event to a webhook. The body is signed with the webhook's secret
 * (hex HMAC-SHA256 in X-Shop-Signature).
 */
export function createWebhookDelivery({ fetch = globalThis.fetch } = {}) {
  return async function deliver(webhook, event, data) {
    const url = await assertPublicUrl(webhook.url);
    const body = JSON.stringify({ event, data, sentAt: new Date().toISOString() });
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shop-signature': hmacSha256(webhook.secret, body) },
      body,
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { status: response.status, body: (await response.text()).slice(0, 200) };
  };
}
