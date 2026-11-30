export function createCartRepository(db) {
  return {
    list(orgId, userId) {
      return db.prepare(`
        SELECT cart_items.product_id, cart_items.quantity, products.name, products.price_cents, products.stock
        FROM cart_items JOIN products ON products.id = cart_items.product_id
        WHERE cart_items.org_id = ? AND cart_items.user_id = ? ORDER BY products.name
      `).all(orgId, userId);
    },
    setQuantity(orgId, userId, productId, quantity) {
      db.prepare(`
        INSERT INTO cart_items (org_id, user_id, product_id, quantity) VALUES (?, ?, ?, ?)
        ON CONFLICT (org_id, user_id, product_id) DO UPDATE SET quantity = excluded.quantity
      `).run(orgId, userId, productId, quantity);
    },
    remove(orgId, userId, productId) {
      db.prepare('DELETE FROM cart_items WHERE org_id = ? AND user_id = ? AND product_id = ?').run(orgId, userId, productId);
    },
    clear(orgId, userId) {
      db.prepare('DELETE FROM cart_items WHERE org_id = ? AND user_id = ?').run(orgId, userId);
    },
  };
}
