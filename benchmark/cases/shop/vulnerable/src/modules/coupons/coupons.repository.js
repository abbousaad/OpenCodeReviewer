export function createCouponsRepository(db) {
  const find = (orgId, code) => db.prepare('SELECT * FROM coupons WHERE org_id = ? AND code = ?').get(orgId, code);
  return {
    find,
    list(orgId) {
      return db.prepare('SELECT * FROM coupons WHERE org_id = ? ORDER BY code').all(orgId);
    },
    create({ orgId, code, percentOff, maxUses, expiresAt }) {
      db.prepare('INSERT INTO coupons (org_id, code, percent_off, max_uses, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(orgId, code, percentOff, maxUses, expiresAt);
      return find(orgId, code);
    },
    /** Use one redemption if the coupon is valid at `now`. Returns the coupon, or undefined. */
    redeem(orgId, code, now) {
      return db.prepare(`
        UPDATE coupons SET used = used + 1
        WHERE org_id = ? AND code = ? AND used < max_uses AND expires_at > ?
        RETURNING *
      `).get(orgId, code, now);
    },
    incrementUse(orgId, code) {
      db.prepare('UPDATE coupons SET used = used + 1 WHERE org_id = ? AND code = ?').run(orgId, code);
    },
    release(orgId, code) {
      db.prepare('UPDATE coupons SET used = used - 1 WHERE org_id = ? AND code = ? AND used > 0').run(orgId, code);
    },
  };
}
