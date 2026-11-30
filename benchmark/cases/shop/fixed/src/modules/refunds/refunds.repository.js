export function createRefundsRepository(db) {
  return {
    listForOrder(orderId) {
      return db.prepare('SELECT * FROM refunds WHERE order_id = ? ORDER BY created_at, id').all(orderId);
    },
    totalForOrder(orderId) {
      return db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS total FROM refunds WHERE order_id = ?').get(orderId).total;
    },
    create({ id, orderId, amountCents, reason, createdBy, createdAt }) {
      db.prepare('INSERT INTO refunds (id, order_id, amount_cents, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, orderId, amountCents, reason, createdBy, createdAt);
      return db.prepare('SELECT * FROM refunds WHERE id = ?').get(id);
    },
  };
}
