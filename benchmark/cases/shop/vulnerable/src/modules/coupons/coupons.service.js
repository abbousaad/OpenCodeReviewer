import { badRequest, conflict } from '../../lib/errors.js';
import { onlyKeys, requireInt, requireString } from '../../lib/validate.js';

export const publicCoupon = (row) => row && {
  code: row.code,
  percentOff: row.percent_off,
  maxUses: row.max_uses,
  used: row.used,
  expiresAt: row.expires_at,
};

export function createCouponsService({ coupons }) {
  return {
    list: (membership) => coupons.list(membership.orgId).map(publicCoupon),

    create(membership, body) {
      onlyKeys(body, ['code', 'percentOff', 'maxUses', 'expiresAt']);
      const code = requireString(body.code, 'code', { max: 40 }).toUpperCase();
      if (!/^[A-Z0-9-]+$/.test(code)) throw badRequest('code may contain letters, digits and dashes');
      const expiresAt = new Date(body.expiresAt);
      if (Number.isNaN(expiresAt.getTime())) throw badRequest('expiresAt must be a date');
      if (coupons.find(membership.orgId, code)) throw conflict('This code already exists');
      return publicCoupon(coupons.create({
        orgId: membership.orgId,
        code,
        percentOff: requireInt(body.percentOff, 'percentOff', { min: 1, max: 100 }),
        maxUses: requireInt(body.maxUses, 'maxUses', { min: 1, max: 1_000_000 }),
        expiresAt: expiresAt.toISOString(),
      }));
    },
  };
}
