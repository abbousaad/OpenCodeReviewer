import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startApp } from './helpers.js';

test('CSV exports', async (t) => {
  const { api, shop } = await startApp(t);
  const { org, owner, member } = await shop();
  await api('POST', `/orgs/${org.id}/products`, { token: owner.token, body: { name: '=HYPERLINK("x")', priceCents: 100, stock: 1 } });
  const created = await api('POST', `/orgs/${org.id}/exports`, { token: owner.token, body: { type: 'products' } });
  assert.equal(created.status, 201);
  assert.equal(created.body.export.rows, 1);
  assert.equal((await api('POST', `/orgs/${org.id}/exports`, { token: member.token, body: { type: 'products' } })).status, 403);
  const file = await api('GET', `/orgs/${org.id}/exports/${created.body.export.file}`, { token: owner.token });
  assert.equal(file.status, 200);
  assert.match(file.text, /"'=HYPERLINK\(""x""\)"/);
  const again = await api('GET', `/orgs/${org.id}/exports/${created.body.export.file}`, {
    token: owner.token, headers: { 'if-none-match': file.headers.get('etag') },
  });
  assert.equal(again.status, 304);
  assert.equal((await api('GET', `/orgs/${org.id}/exports/missing.csv`, { token: owner.token })).status, 404);
});

test('webhooks: registration, signed delivery and dispatch on payment', async (t) => {
  const { api, shop, sent } = await startApp(t);
  const { org, owner, member } = await shop();
  const url = `/orgs/${org.id}/webhooks`;
  for (const bad of ['ftp://93.184.215.14/x', 'http://127.0.0.1/hook', 'http://10.0.0.5/hook', 'not a url']) {
    assert.equal((await api('POST', url, { token: owner.token, body: { url: bad } })).status, 400, bad);
  }
  const created = await api('POST', url, { token: owner.token, body: { url: 'https://93.184.215.14/hooks/shop', events: ['order.paid'] } });
  assert.equal(created.status, 201);
  assert.match(created.body.webhook.secret, /^[0-9a-f]{64}$/);
  assert.equal((await api('GET', url, { token: owner.token })).body.webhooks[0].secret, undefined);

  const ping = await api('POST', `${url}/${created.body.webhook.id}/test`, { token: owner.token });
  assert.deepEqual(ping.body.delivery, { status: 200, body: 'ok' });
  assert.equal(sent.at(-1).redirect, 'manual');
  assert.match(sent.at(-1).headers['x-shop-signature'], /^[0-9a-f]{64}$/);

  const product = (await api('POST', `/orgs/${org.id}/products`, { token: owner.token, body: { name: 'Mug', priceCents: 1000, stock: 5 } })).body.product;
  await api('PUT', `/orgs/${org.id}/cart/items/${product.id}`, { token: member.token, body: { quantity: 1 } });
  const order = (await api('POST', `/orgs/${org.id}/orders/checkout`, { token: member.token, body: {} })).body.order;
  await api('POST', `/orgs/${org.id}/orders/${order.id}/pay`, { token: member.token });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(JSON.parse(sent.at(-1).body).event, 'order.paid');

  assert.equal((await api('DELETE', `${url}/${created.body.webhook.id}`, { token: owner.token })).status, 204);
});

test('statistics per organisation', async (t) => {
  const { api, shop } = await startApp(t);
  const { org, owner, member } = await shop();
  const product = (await api('POST', `/orgs/${org.id}/products`, { token: owner.token, body: { name: 'Mug', priceCents: 1000, stock: 5 } })).body.product;
  await api('PUT', `/orgs/${org.id}/cart/items/${product.id}`, { token: member.token, body: { quantity: 1 } });
  const order = (await api('POST', `/orgs/${org.id}/orders/checkout`, { token: member.token, body: {} })).body.order;
  await api('POST', `/orgs/${org.id}/orders/${order.id}/pay`, { token: member.token });
  const stats = await api('GET', `/orgs/${org.id}/stats?range=7d`, { token: owner.token });
  assert.deepEqual(stats.body.stats, { range: '7d', orders: 1, revenueCents: 1200, averageOrderCents: 1200 });
  assert.equal((await api('GET', `/orgs/${org.id}/stats`, { token: member.token })).status, 403);
  assert.equal((await api('GET', `/orgs/${org.id}/stats?range=1y`, { token: owner.token })).status, 400);
});
