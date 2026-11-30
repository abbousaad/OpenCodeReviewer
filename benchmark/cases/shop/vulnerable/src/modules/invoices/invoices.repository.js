export function createInvoicesRepository(db) {
  return {
    /** Invoice numbers come from the table's row ID, so they are unique across organisations. */
    create({ orgId, orderId, userId, totalCents, createdAt }) {
      const { lastInsertRowid } = db.prepare('INSERT INTO invoices (org_id, order_id, user_id, total_cents, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(orgId, orderId, userId, totalCents, createdAt);
      return db.prepare('SELECT * FROM invoices WHERE number = ?').get(lastInsertRowid);
    },
    findByNumber(orgId, number) {
      return db.prepare('SELECT * FROM invoices WHERE org_id = ? AND number = ?').get(orgId, number);
    },
    list(orgId, userId) {
      return userId
        ? db.prepare('SELECT * FROM invoices WHERE org_id = ? AND user_id = ? ORDER BY number DESC').all(orgId, userId)
        : db.prepare('SELECT * FROM invoices WHERE org_id = ? ORDER BY number DESC').all(orgId);
    },
  };
}
