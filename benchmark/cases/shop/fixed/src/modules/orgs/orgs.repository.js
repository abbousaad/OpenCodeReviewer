export function createOrgsRepository(db) {
  const findOrg = (id) => db.prepare('SELECT * FROM orgs WHERE id = ?').get(id);
  return {
    findOrg,
    createOrg({ id, name, settings, createdAt }) {
      db.prepare('INSERT INTO orgs (id, name, settings, created_at) VALUES (?, ?, ?, ?)')
        .run(id, name, JSON.stringify(settings), createdAt);
      return findOrg(id);
    },
    updateSettings(id, settings) {
      db.prepare('UPDATE orgs SET settings = ? WHERE id = ?').run(JSON.stringify(settings), id);
      return findOrg(id);
    },
    listForUser(userId) {
      return db.prepare(`
        SELECT orgs.*, memberships.role FROM orgs
        JOIN memberships ON memberships.org_id = orgs.id
        WHERE memberships.user_id = ? ORDER BY orgs.created_at, orgs.id
      `).all(userId);
    },
    findMembership(orgId, userId) {
      return db.prepare('SELECT * FROM memberships WHERE org_id = ? AND user_id = ?').get(orgId, userId);
    },
    addMember(orgId, userId, role) {
      db.prepare('INSERT INTO memberships (org_id, user_id, role) VALUES (?, ?, ?)').run(orgId, userId, role);
    },
    listMembers(orgId) {
      return db.prepare(`
        SELECT users.id, users.email, users.name, memberships.role FROM memberships
        JOIN users ON users.id = memberships.user_id
        WHERE memberships.org_id = ? ORDER BY users.email
      `).all(orgId);
    },
    updateRole(orgId, userId, role) {
      db.prepare('UPDATE memberships SET role = ? WHERE org_id = ? AND user_id = ?').run(role, orgId, userId);
    },
    removeMember(orgId, userId) {
      db.prepare('DELETE FROM memberships WHERE org_id = ? AND user_id = ?').run(orgId, userId);
    },
    countOwners(orgId) {
      return db.prepare("SELECT COUNT(*) AS n FROM memberships WHERE org_id = ? AND role = 'owner'").get(orgId).n;
    },
  };
}
