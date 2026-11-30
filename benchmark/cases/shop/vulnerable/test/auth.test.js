import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startApp } from './helpers.js';

test('sign up, sign in, profile and email change', async (t) => {
  const { api, signUp } = await startApp(t);
  const user = await signUp('ana');
  assert.equal(user.user.name, 'ana');
  assert.equal((await api('POST', '/auth/signup', { body: { email: user.email, password: 'another-pass-1', name: 'x' } })).status, 409);
  assert.equal((await api('POST', '/auth/login', { body: { email: user.email, password: 'wrong-password' } })).status, 401);
  const login = await api('POST', '/auth/login', { body: { email: user.email, password: user.password } });
  assert.equal(login.status, 200);

  assert.equal((await api('GET', '/auth/me')).status, 401);
  const renamed = await api('PATCH', '/auth/me', { token: login.body.accessToken, body: { name: 'Ana Silva' } });
  assert.equal(renamed.body.user.name, 'Ana Silva');
  assert.equal((await api('PATCH', '/auth/me', { token: user.token, body: { name: '' } })).status, 400);

  const moved = await api('PATCH', '/auth/me/email', { token: user.token, body: { email: 'ana.silva@example.com', currentPassword: user.password } });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.user.email, 'ana.silva@example.com');
  assert.equal(moved.body.user.emailVerified, false);
});

test('refresh tokens rotate and sign-out ends the session', async (t) => {
  const { api, signUp } = await startApp(t);
  const user = await signUp();
  const refreshed = await api('POST', '/auth/refresh', { body: { refreshToken: user.refreshToken } });
  assert.equal(refreshed.status, 200);
  assert.equal((await api('GET', '/auth/me', { token: refreshed.body.accessToken })).status, 200);
  assert.equal((await api('POST', '/auth/refresh', { body: { refreshToken: user.refreshToken } })).status, 401);
  assert.equal((await api('POST', '/auth/logout', { body: { refreshToken: refreshed.body.refreshToken } })).status, 204);
  assert.equal((await api('POST', '/auth/refresh', { body: { refreshToken: refreshed.body.refreshToken } })).status, 401);
});

test('password reset by emailed token', async (t) => {
  const { api, signUp, mailer } = await startApp(t);
  const user = await signUp();
  assert.equal((await api('POST', '/auth/password-reset', { body: { email: 'nobody@example.com' } })).status, 202);
  assert.equal(mailer.outbox.length, 0);
  assert.equal((await api('POST', '/auth/password-reset', { body: { email: user.email } })).status, 202);
  const { token } = mailer.outbox.at(-1);
  assert.equal((await api('POST', '/auth/password-reset/confirm', { body: { token: 'f'.repeat(64), password: 'new-password-1' } })).status, 400);
  assert.equal((await api('POST', '/auth/password-reset/confirm', { body: { token, password: 'new-password-1' } })).status, 204);
  assert.equal((await api('POST', '/auth/login', { body: { email: user.email, password: 'new-password-1' } })).status, 200);
});

test('platform administration', async (t) => {
  const { api, signUp, users } = await startApp(t);
  const admin = await signUp('admin');
  const other = await signUp('other');
  assert.equal((await api('GET', '/admin/users', { token: admin.token })).status, 403);
  users.updateUser(admin.user.id, { isPlatformAdmin: true });
  const list = await api('GET', '/admin/users', { token: admin.token });
  assert.equal(list.body.users.length, 2);
  const verified = await api('PATCH', `/admin/users/${other.user.id}`, { token: admin.token, body: { emailVerified: true } });
  assert.equal(verified.body.user.emailVerified, true);
  assert.equal((await api('PATCH', `/admin/users/${other.user.id}`, { token: admin.token, body: { name: 'x' } })).status, 400);
});
