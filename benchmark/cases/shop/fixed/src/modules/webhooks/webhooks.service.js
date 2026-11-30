import { randomUUID } from 'node:crypto';
import { randomToken } from '../../lib/crypto.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { assertPublicUrl } from '../../lib/net-guard.js';
import { onlyKeys, requireString } from '../../lib/validate.js';

export const WEBHOOK_EVENTS = ['order.paid', 'order.shipped'];

const publicWebhook = (row, { withSecret = false } = {}) => ({
  id: row.id,
  url: row.url,
  events: JSON.parse(row.events),
  createdAt: row.created_at,
  ...(withSecret && { secret: row.secret }),
});

export function createWebhooksService({ webhooksRepository, deliver, resolve }) {
  return {
    list: (membership) => webhooksRepository.list(membership.orgId).map((row) => publicWebhook(row)),

    async create(membership, body) {
      onlyKeys(body, ['url', 'events']);
      const url = requireString(body.url, 'url', { max: 2000 });
      await assertPublicUrl(url, { resolve });
      const events = body.events ?? WEBHOOK_EVENTS;
      if (!Array.isArray(events) || !events.length || events.some((e) => !WEBHOOK_EVENTS.includes(e))) {
        throw badRequest(`events must be a list of ${WEBHOOK_EVENTS.join(', ')}`);
      }
      const row = webhooksRepository.create({
        id: randomUUID(), orgId: membership.orgId, url, secret: randomToken(), events: [...new Set(events)], createdAt: new Date().toISOString(),
      });
      return publicWebhook(row, { withSecret: true });
    },

    remove(membership, id) {
      if (!webhooksRepository.remove(membership.orgId, id)) throw notFound('Webhook');
    },

    /** Send a test event now and report the receiver's answer. */
    async test(membership, id) {
      const webhook = webhooksRepository.find(membership.orgId, id);
      if (!webhook) throw notFound('Webhook');
      return deliver(webhook, 'ping', { webhookId: webhook.id });
    },

    /** Notify every webhook of the organisation that subscribed to `event`. Failures are logged, not raised. */
    dispatch(orgId, event, data) {
      const targets = webhooksRepository.list(orgId).filter((row) => JSON.parse(row.events).includes(event));
      return Promise.all(targets.map((webhook) => deliver(webhook, event, data).catch((error) => {
        console.warn(`Webhook ${webhook.id} failed: ${error.message}`);
      })));
    },
  };
}
