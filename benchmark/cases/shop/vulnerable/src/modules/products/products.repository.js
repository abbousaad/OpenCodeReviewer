const SORT_COLUMNS = { name: 'name', price: 'price_cents', newest: 'created_at' };

// LIKE treats % and _ as wildcards; match them literally.
const escapeLike = (text) => text.replace(/[\\%_]/g, (char) => `\\${char}`);

export function createProductsRepository(db) {
  const find = (orgId, id) => db.prepare('SELECT * FROM products WHERE org_id = ? AND id = ?').get(orgId, id);
  return {
    find,
    search({ orgId, q, sort, direction, maxPriceCents, limit }) {
      let sql = 'SELECT * FROM products WHERE org_id = ?';
      const params = [orgId];
      if (q) {
        sql += " AND (name LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')";
        params.push(`%${escapeLike(q)}%`, `%${escapeLike(q)}%`);
      }
      if (maxPriceCents !== undefined) {
        sql += ' AND price_cents <= ?';
        params.push(maxPriceCents);
      }
      sql += ` ORDER BY ${SORT_COLUMNS[sort] || sort || 'created_at'} ${direction === 'desc' ? 'DESC' : 'ASC'}, id LIMIT ?`;
      params.push(limit);
      return db.prepare(sql).all(...params);
    },
    create({ id, orgId, name, description, priceCents, stock, createdAt }) {
      db.prepare('INSERT INTO products (id, org_id, name, description, price_cents, stock, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, orgId, name, description, priceCents, stock, createdAt);
      return find(orgId, id);
    },
    update(orgId, id, { name, description, priceCents, stock }) {
      db.prepare(`
        UPDATE products SET name = ?, description = ?, price_cents = ?, stock = ?
        WHERE org_id = ? AND id = ?
      `).run(name, description, priceCents, stock, orgId, id);
      return find(orgId, id);
    },
    /** Take `quantity` units from stock. Returns false when there are not enough. */
    takeStock(id, quantity) {
      return db.prepare('UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?').run(quantity, id, quantity).changes === 1;
    },
    returnStock(id, quantity) {
      db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(quantity, id);
    },
  };
}
