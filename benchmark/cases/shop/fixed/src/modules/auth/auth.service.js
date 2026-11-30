import { randomUUID } from 'node:crypto';
import { badRequest, conflict, unauthorized } from '../../lib/errors.js';
import { hashPassword, randomToken, sha256, verifyPassword } from '../../lib/crypto.js';
import { onlyKeys, requireEmail, requirePassword, requireString } from '../../lib/validate.js';

export const publicUser = (user) => user && {
  id: user.id,
  email: user.email,
  name: user.name,
  emailVerified: user.email_verified === 1,
  isPlatformAdmin: user.is_platform_admin === 1,
  createdAt: user.created_at,
};

export function createAuthService({ users, tokens, mailer, config, now = Date.now }) {
  return {
    signup(body) {
      onlyKeys(body, ['email', 'password', 'name']);
      const email = requireEmail(body.email);
      const password = requirePassword(body.password);
      const name = requireString(body.name, 'name', { max: 100 });
      if (users.findUserByEmail(email)) throw conflict('This email is already registered');
      const user = users.createUser({
        id: randomUUID(), email, passwordHash: hashPassword(password), name, createdAt: new Date(now()).toISOString(),
      });
      return { user: publicUser(user), ...tokens.issue(user.id) };
    },

    login(body) {
      onlyKeys(body, ['email', 'password']);
      const user = typeof body.email === 'string' ? users.findUserByEmail(body.email.trim().toLowerCase()) : null;
      if (!user || typeof body.password !== 'string' || !verifyPassword(body.password, user.password_hash)) {
        throw unauthorized('Wrong email or password');
      }
      return { user: publicUser(user), ...tokens.issue(user.id) };
    },

    me(userId) {
      return publicUser(users.findUserById(userId));
    },

    updateProfile(userId, body) {
      onlyKeys(body, ['name']);
      const name = requireString(body.name, 'name', { max: 100 });
      return publicUser(users.updateUser(userId, { name }));
    },

    changeEmail(userId, body) {
      onlyKeys(body, ['email', 'currentPassword']);
      const email = requireEmail(body.email);
      const user = users.findUserById(userId);
      if (typeof body.currentPassword !== 'string' || !verifyPassword(body.currentPassword, user.password_hash)) {
        throw unauthorized('Current password is wrong');
      }
      const owner = users.findUserByEmail(email);
      if (owner && owner.id !== userId) throw conflict('This email is already registered');
      return publicUser(users.updateUser(userId, { email, emailVerified: false }));
    },

    /** Always succeeds, so the response does not reveal which emails are registered. */
    requestPasswordReset(body) {
      onlyKeys(body, ['email']);
      const user = typeof body.email === 'string' ? users.findUserByEmail(body.email.trim().toLowerCase()) : null;
      if (!user) return;
      const token = randomToken();
      users.createPasswordReset({ tokenHash: sha256(token), userId: user.id, expiresAt: now() + config.resetTokenTtlMs });
      mailer.send({ to: user.email, subject: 'Reset your password', token });
    },

    confirmPasswordReset(body) {
      onlyKeys(body, ['token', 'password']);
      const password = requirePassword(body.password);
      if (typeof body.token !== 'string') throw badRequest('token is required');
      const tokenHash = sha256(body.token);
      const reset = users.findPasswordReset(tokenHash);
      if (!reset || reset.used_at !== null || reset.expires_at <= now()) {
        throw badRequest('This reset link is invalid or has expired');
      }
      users.markPasswordResetUsed(tokenHash, now());
      users.updateUser(reset.user_id, { passwordHash: hashPassword(password) });
      users.revokeAllRefreshTokens(reset.user_id);
    },
  };
}
