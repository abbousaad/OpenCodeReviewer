import { transaction } from '../../db/connection.js';

export function createOrdersRepository(db) {
  const findById = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  return {
    findById,
    find(orgId, id) {
      return db.prepare('SELECT * FROM orders WHERE org_id = ? AND id = ?').get(orgId, id);
    },
    items(orderId) {
      return db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY name').all(orderId);
    },
    list({ orgId, userId, status, minTotalCents }) {
      let sql = 'SELECT * FROM orders WHERE org_id = ?';
      const params = [orgId];
      if (userId) {
        sql += ' AND user_id = ?';
        params.push(userId);
      }
      if (status) {
        sql += ' AND status = ?';
        params.push(status);
      }
      if (minTotalCents !== undefined) {
        sql += ' AND total_cents >= ?';
        params.push(minTotalCents);
      }
      return db.prepare(`${sql} ORDER BY created_at DESC, id`).all(...params);
    },
    listSince(orgId, since) {
      return db.prepare("SELECT * FROM orders WHERE org_id = ? AND created_at >= ? AND status IN ('paid', 'shipped')")
        .all(orgId, since);
    },
    create(order, items) {
      return transaction(db, () => {
        db.prepare(`
          INSERT INTO orders (id, org_id, user_id, status, subtotal_cents, discount_cents, tax_cents, total_cents, coupon_code, created_at, updated_at)
          VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)
        `).run(order.id, order.orgId, order.userId, order.subtotalCents, order.discountCents, order.taxCents,
          order.totalCents, order.couponCode, order.createdAt, order.createdAt);
        const insert = db.prepare('INSERT INTO order_items (order_id, product_id, name, unit_price_cents, quantity) VALUES (?, ?, ?, ?, ?)');
        for (const item of items) insert.run(order.id, item.productId, item.name, item.unitPriceCents, item.quantity);
        return findById(order.id);
      });
    },
    /** Move an order from `from` to `to`. Returns false when its status was no longer `from`. */
    transition(id, from, to, updatedAt = new Date().toISOString()) {
      return db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
        .run(to, updatedAt, id, from).changes === 1;
    },
  };
}
