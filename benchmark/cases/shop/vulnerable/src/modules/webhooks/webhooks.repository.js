export function createWebhooksRepository(db) {
  const find = (orgId, id) => db.prepare('SELECT * FROM webhooks WHERE org_id = ? AND id = ?').get(orgId, id);
  return {
    find,
    list(orgId) {
      return db.prepare('SELECT * FROM webhooks WHERE org_id = ? ORDER BY created_at, id').all(orgId);
    },
    create({ id, orgId, url, secret, events, createdAt }) {
      db.prepare('INSERT INTO webhooks (id, org_id, url, secret, events, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, orgId, url, secret, JSON.stringify(events), createdAt);
      return find(orgId, id);
    },
    remove(orgId, id) {
      return db.prepare('DELETE FROM webhooks WHERE org_id = ? AND id = ?').run(orgId, id).changes === 1;
    },
  };
}
