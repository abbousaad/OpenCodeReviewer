import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { startApp } from './helpers.js';

async function setup(t) {
  const ctx = await startApp(t);
  const { api } = ctx;
  const { org, owner, member } = await ctx.shop();
  const product = (await api('POST', `/orgs/${org.id}/products`, { token: owner.token, body: { name: 'Mug', priceCents: 1000, stock: 50 } })).body.product;
  const buy = async (user, quantity = 2, body = {}) => {
    await api('PUT', `/orgs/${org.id}/cart/items/${product.id}`, { token: user.token, body: { quantity } });
    return api('POST', `/orgs/${org.id}/orders/checkout`, { token: user.token, body });
  };
  return { ...ctx, org, owner, member, product, buy, orders: `/orgs/${org.id}/orders` };
}

test('checkout with a coupon, pay, invoice, ship', async (t) => {
  const { api, org, owner, member, buy, orders, payments } = await setup(t);
  const coupon = await api('POST', `/orgs/${org.id}/coupons`, {
    token: owner.token, body: { code: 'spring', percentOff: 10, maxUses: 5, expiresAt: '2999-01-01T00:00:00Z' },
  });
  assert.equal(coupon.body.coupon.code, 'SPRING');
  assert.equal((await api('GET', `/orgs/${org.id}/coupons`, { token: member.token })).status, 403);

  const checkout = await buy(member, 2, { couponCode: 'spring' });
  assert.equal(checkout.status, 201);
  const order = checkout.body.order;
  assert.deepEqual([order.subtotalCents, order.discountCents, order.taxCents, order.totalCents], [2000, 200, 360, 2160]);
  assert.equal(order.status, 'pending');
  assert.equal((await api('POST', `/orgs/${org.id}/orders/checkout`, { token: member.token, body: {} })).status, 400);

  assert.equal((await api('GET', `${orders}/${order.id}`, { token: member.token })).body.order.id, order.id);
  assert.equal((await api('POST', `${orders}/${order.id}/ship`, { token: member.token })).status, 403);

  const paid = await api('POST', `${orders}/${order.id}/pay`, { token: member.token });
  assert.equal(paid.body.order.status, 'paid');
  assert.equal(payments.charges.at(-1).amountCents, 2160);
  assert.equal((await api('POST', `${orders}/${order.id}/pay`, { token: member.token })).status, 409);

  const invoices = await api('GET', `/orgs/${org.id}/invoices`, { token: member.token });
  const [invoice] = invoices.body.invoices;
  assert.equal(invoice.orderId, order.id);
  assert.equal((await api('GET', `/orgs/${org.id}/invoices/${invoice.number}`, { token: owner.token })).body.invoice.totalCents, 2160);
  const file = await api('GET', `/orgs/${org.id}/invoices/${invoice.number}/download`, { token: member.token });
  assert.match(file.text, /Total €21\.60/);

  const shipped = await api('POST', `${orders}/${order.id}/ship`, { token: owner.token });
  assert.equal(shipped.body.order.status, 'shipped');
});

test('members see their own orders; staff see all and can cancel paid orders', async (t) => {
  const { api, owner, member, buy, orders } = await setup(t);
  const mine = (await buy(member)).body.order;
  const staff = (await buy(owner)).body.order;
  assert.deepEqual((await api('GET', orders, { token: member.token })).body.orders.map((o) => o.id), [mine.id]);
  assert.equal((await api('GET', orders, { token: owner.token })).body.orders.length, 2);
  assert.equal((await api('GET', `${orders}?minTotal=2400`, { token: owner.token })).body.orders.length, 2);
  assert.equal((await api('GET', `${orders}?status=shipped`, { token: owner.token })).body.orders.length, 0);
  assert.equal((await api('GET', `${orders}?status=lost`, { token: owner.token })).status, 400);

  await api('POST', `${orders}/${mine.id}/pay`, { token: member.token });
  assert.equal((await api('POST', `${orders}/${mine.id}/cancel`, { token: member.token })).status, 403);
  const cancelled = await api('POST', `${orders}/${mine.id}/cancel`, { token: owner.token });
  assert.equal(cancelled.body.order.status, 'cancelled');
  assert.equal((await api('POST', `${orders}/${staff.id}/cancel`, { token: owner.token })).body.order.status, 'cancelled');
});

test('bulk cancel of pending orders', async (t) => {
  const { api, member, buy, orders, product, org, owner } = await setup(t);
  const first = (await buy(member)).body.order;
  const second = (await buy(member)).body.order;
  const result = await api('POST', `${orders}/bulk-cancel`, { token: member.token, body: { orderIds: [first.id, second.id] } });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.results.map((r) => r.order.status), ['cancelled', 'cancelled']);
  const stock = (await api('GET', `/orgs/${org.id}/products/${product.id}`, { token: owner.token })).body.product.stock;
  assert.equal(stock, 50);
});

test('partial refunds up to the amount paid', async (t) => {
  const { api, owner, member, buy, orders, payments } = await setup(t);
  const order = (await buy(member)).body.order;
  const refunds = `${orders}/${order.id}/refunds`;
  assert.equal((await api('POST', refunds, { token: owner.token, body: { amountCents: 100, reason: 'Damaged' } })).status, 409);
  await api('POST', `${orders}/${order.id}/pay`, { token: member.token });
  assert.equal((await api('POST', refunds, { token: member.token, body: { amountCents: 100, reason: 'x' } })).status, 403);
  const first = await api('POST', refunds, { token: owner.token, body: { amountCents: 400, reason: 'Damaged handle' } });
  assert.equal(first.status, 201);
  assert.equal(payments.refunds.at(-1).amountCents, 400);
  const rest = order.totalCents - 400;
  assert.equal((await api('POST', refunds, { token: owner.token, body: { amountCents: rest, reason: 'Returned' } })).status, 201);
  assert.equal((await api('GET', `${orders}/${order.id}`, { token: owner.token })).body.order.status, 'refunded');
  assert.equal((await api('GET', refunds, { token: owner.token })).body.refunds.length, 2);
});

test('signed payment callbacks mark orders paid', async (t) => {
  const { api, member, buy, orders, config } = await setup(t);
  const order = (await buy(member)).body.order;
  const body = JSON.stringify({ type: 'payment.succeeded', orderId: order.id });
  const sign = (text) => createHmac('sha256', config.paymentWebhookSecret).update(text).digest('hex');
  assert.equal((await api('POST', '/payments/callback', { body, headers: { 'x-signature': 'bad' } })).status, 401);
  assert.equal((await api('POST', '/payments/callback', { body, headers: { 'x-signature': sign(body) } })).status, 204);
  assert.equal((await api('GET', `${orders}/${order.id}`, { token: member.token })).body.order.status, 'paid');
});
