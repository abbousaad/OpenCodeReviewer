import { badRequest } from '../../lib/errors.js';

const RANGES = { '7d': 7, '30d': 30, '90d': 90 };
const DAY_MS = 24 * 60 * 60 * 1000;

export function createStatsService({ orders, cache, now = Date.now }) {
  return {
    summary(membership, range = '30d') {
      if (!Object.hasOwn(RANGES, range)) throw badRequest(`range must be one of ${Object.keys(RANGES).join(', ')}`);
      const key = `stats:${membership.orgId}:${range}`;
      const cached = cache.get(key);
      if (cached) return cached;
      const since = new Date(now() - RANGES[range] * DAY_MS).toISOString();
      const rows = orders.listSince(membership.orgId, since);
      const revenueCents = rows.reduce((sum, row) => sum + row.total_cents, 0);
      const summary = {
        range,
        orders: rows.length,
        revenueCents,
        averageOrderCents: rows.length ? Math.round(revenueCents / rows.length) : 0,
      };
      cache.set(key, summary);
      return summary;
    },
  };
}
