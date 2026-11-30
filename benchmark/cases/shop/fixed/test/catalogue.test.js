import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startApp } from './helpers.js';

test('products: create, search, sort, update and import', async (t) => {
  const { api, shop, sent } = await startApp(t);
  const { org, owner, member } = await shop();
  const url = `/orgs/${org.id}/products`;
  for (const [name, priceCents] of [['Blue mug', 1200], ['Red mug', 900], ['100% cotton shirt', 2500]]) {
    assert.equal((await api('POST', url, { token: owner.token, body: { name, priceCents, stock: 10 } })).status, 201);
  }
  assert.equal((await api('POST', url, { token: member.token, body: { name: 'x', priceCents: 1, stock: 1 } })).status, 403);
  assert.equal((await api('POST', url, { token: owner.token, body: { name: 'x', priceCents: -1, stock: 1 } })).status, 400);

  const byPrice = await api('GET', `${url}?sort=price&direction=desc`, { token: member.token });
  assert.deepEqual(byPrice.body.products.map((p) => p.priceCents), [2500, 1200, 900]);
  const mugs = await api('GET', `${url}?q=mug&maxPrice=1000`, { token: member.token });
  assert.deepEqual(mugs.body.products.map((p) => p.name), ['Red mug']);
  const percent = await api('GET', `${url}?q=${encodeURIComponent('100%')}`, { token: member.token });
  assert.deepEqual(percent.body.products.map((p) => p.name), ['100% cotton shirt']);
  assert.equal((await api('GET', `${url}?maxPrice=cheap`, { token: member.token })).status, 400);

  const product = byPrice.body.products[0];
  const updated = await api('PATCH', `${url}/${product.id}`, { token: owner.token, body: { priceCents: 2400 } });
  assert.equal(updated.body.product.priceCents, 2400);
  assert.equal(updated.body.product.name, '100% cotton shirt');

  const image = await api('GET', `${url}/${product.id}/image`, { token: member.token });
  assert.equal(image.status, 200);
  assert.equal(sent.at(-1).url, `https://images.shop-cdn.example/products/${product.id}.png`);

  const imported = await api('POST', `${url}/import`, {
    token: owner.token,
    body: { format: 'json', data: JSON.stringify([{ name: 'Cap', priceCents: 1500, stock: 3 }]) },
  });
  assert.equal(imported.status, 201);
  assert.equal(imported.body.products[0].name, 'Cap');
  assert.equal((await api('POST', `${url}/import`, { token: owner.token, body: { format: 'json', data: '[{' } })).status, 400);
});

test('cart uses catalogue prices', async (t) => {
  const { api, shop } = await startApp(t);
  const { org, owner, member } = await shop();
  const product = (await api('POST', `/orgs/${org.id}/products`, { token: owner.token, body: { name: 'Mug', priceCents: 1200, stock: 5 } })).body.product;
  const cartUrl = `/orgs/${org.id}/cart`;
  const cart = await api('PUT', `${cartUrl}/items/${product.id}`, { token: member.token, body: { quantity: 2, unitPriceCents: 1200 } });
  assert.equal(cart.status, 200);
  assert.equal(cart.body.cart.subtotalCents, 2400);
  assert.equal((await api('PUT', `${cartUrl}/items/${product.id}`, { token: member.token, body: { quantity: 9 } })).status, 409);
  assert.equal((await api('PUT', `${cartUrl}/items/${product.id}`, { token: member.token, body: { quantity: 1.5 } })).status, 400);
  const emptied = await api('DELETE', `${cartUrl}/items/${product.id}`, { token: member.token });
  assert.deepEqual(emptied.body.cart.items, []);
});
