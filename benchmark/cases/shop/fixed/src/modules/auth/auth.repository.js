// Columns that may be changed through updateUser, by field name.
const USER_COLUMNS = {
  name: 'name',
  email: 'email',
  passwordHash: 'password_hash',
  emailVerified: 'email_verified',
  isPlatformAdmin: 'is_platform_admin',
};

const toColumnValue = (value) => (typeof value === 'boolean' ? Number(value) : value);

export function createAuthRepository(db) {
  const findUserById = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  return {
    findUserById,
    findUserByEmail(email) {
      return db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    },
    listUsers() {
      return db.prepare('SELECT * FROM users ORDER BY created_at, id').all();
    },
    createUser({ id, email, passwordHash, name, createdAt }) {
      db.prepare('INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, email, passwordHash, name, createdAt);
      return findUserById(id);
    },
    updateUser(id, fields) {
      const entries = Object.entries(fields).filter(([key]) => Object.hasOwn(USER_COLUMNS, key));
      if (entries.length) {
        const assignments = entries.map(([key]) => `${USER_COLUMNS[key]} = ?`).join(', ');
        db.prepare(`UPDATE users SET ${assignments} WHERE id = ?`)
          .run(...entries.map(([, value]) => toColumnValue(value)), id);
      }
      return findUserById(id);
    },
    storeRefreshToken({ jti, userId, expiresAt }) {
      db.prepare('INSERT INTO refresh_tokens (jti, user_id, expires_at) VALUES (?, ?, ?)').run(jti, userId, expiresAt);
    },
    findRefreshToken(jti) {
      return db.prepare('SELECT * FROM refresh_tokens WHERE jti = ?').get(jti);
    },
    revokeRefreshToken(jti) {
      db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE jti = ?').run(jti);
    },
    revokeAllRefreshTokens(userId) {
      db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ?').run(userId);
    },
    createPasswordReset({ tokenHash, userId, expiresAt }) {
      db.prepare('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
        .run(tokenHash, userId, expiresAt);
    },
    findPasswordReset(tokenHash) {
      return db.prepare('SELECT * FROM password_resets WHERE token_hash = ?').get(tokenHash);
    },
    markPasswordResetUsed(tokenHash, usedAt) {
      db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ?').run(usedAt, tokenHash);
    },
  };
}
