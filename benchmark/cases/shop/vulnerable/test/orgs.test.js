import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startApp } from './helpers.js';

test('organisations, members and roles', async (t) => {
  const { api, signUp, shop } = await startApp(t);
  const { org, owner, member } = await shop();
  const outsider = await signUp('outsider');

  assert.deepEqual((await api('GET', '/orgs', { token: owner.token })).body.orgs.map((o) => o.role), ['owner']);
  assert.equal((await api('GET', `/orgs/${org.id}`, { token: member.token })).body.org.role, 'member');
  assert.equal((await api('GET', `/orgs/${org.id}`, { token: outsider.token })).status, 404);

  const members = await api('GET', `/orgs/${org.id}/members`, { token: member.token });
  assert.deepEqual(members.body.members.map((m) => m.role).sort(), ['member', 'owner']);
  assert.equal((await api('POST', `/orgs/${org.id}/members`, { token: member.token, body: { email: outsider.email } })).status, 403);

  const promoted = await api('PATCH', `/orgs/${org.id}/members/${member.user.id}/role`, { token: owner.token, body: { role: 'admin' } });
  assert.equal(promoted.body.member.role, 'admin');
  const lastOwner = await api('PATCH', `/orgs/${org.id}/members/${owner.user.id}/role`, { token: owner.token, body: { role: 'member' } });
  assert.equal(lastOwner.status, 409);

  assert.equal((await api('DELETE', `/orgs/${org.id}/members/${member.user.id}`, { token: owner.token })).status, 204);
  assert.equal((await api('GET', `/orgs/${org.id}`, { token: member.token })).status, 404);
});

test('settings are merged into the current settings', async (t) => {
  const { api, shop } = await startApp(t);
  const { org, owner, member } = await shop();
  const updated = await api('PATCH', `/orgs/${org.id}/settings`, {
    token: owner.token,
    body: { country: 'DE', notifications: { orderShipped: false } },
  });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body.org.settings.notifications, { orderPaid: true, orderShipped: false });
  assert.equal(updated.body.org.settings.currency, 'EUR');
  assert.equal((await api('PATCH', `/orgs/${org.id}/settings`, { token: member.token, body: { country: 'FR' } })).status, 403);
});
