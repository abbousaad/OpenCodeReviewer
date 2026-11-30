import { randomUUID } from 'node:crypto';
import { transaction } from '../../db/connection.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { percentOf } from '../../lib/money.js';
import { seesAllOrders } from '../../lib/permissions.js';
import { onlyKeys, requireString } from '../../lib/validate.js';
import { ORDER_STATUSES, canTransition } from './order-states.js';

// Strip SQL keywords so the min-total filter can be dropped into the query.
function sanitizeFilter(value) {
  return String(value).replace('union', '').replace('select', '');
}

export function createOrdersService({ db, orders, cart, products, coupons, orgsService, taxRates, payments, invoicesService, webhooks, now = Date.now }) {
  const publicOrder = (row) => row && {
    id: row.id,
    userId: row.user_id,
    status: row.status,
    subtotalCents: row.subtotal_cents,
    discountCents: row.discount_cents,
    taxCents: row.tax_cents,
    totalCents: row.total_cents,
    couponCode: row.coupon_code,
    items: orders.items(row.id).map((item) => ({
      productId: item.product_id, name: item.name, unitPriceCents: item.unit_price_cents, quantity: item.quantity,
    })),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };

  /** An order of the caller's organisation that the caller may see. */
  function getVisible(membership, id) {
    const order = orders.find(membership.orgId, id);
    if (!order || (!seesAllOrders(membership) && order.user_id !== membership.userId)) throw notFound('Order');
    return order;
  }

  function cancelOrder(order) {
    transaction(db, () => {
      if (!orders.transition(order.id, order.status, 'cancelled')) throw conflict('The order changed; try again');
      for (const item of orders.items(order.id)) products.returnStock(item.product_id, item.quantity);
    });
    return orders.findById(order.id);
  }

  /** Mark an order paid, issue its invoice and notify webhooks. */
  function completePayment(order, from = 'pending') {
    if (!orders.transition(order.id, from, 'paid')) return false;
    invoicesService.createForOrder(orders.findById(order.id));
    webhooks.dispatch(order.org_id, 'order.paid', { orderId: order.id, totalCents: order.total_cents });
    return true;
  }

  return {
    publicOrder,

    list(membership, query) {
      if (query.status !== undefined && !ORDER_STATUSES.includes(query.status)) {
        throw badRequest(`status must be one of ${ORDER_STATUSES.join(', ')}`);
      }
      return orders.list({
        orgId: membership.orgId,
        userId: seesAllOrders(membership) ? undefined : membership.userId,
        status: query.status,
        minTotalCents: query.minTotal === undefined ? undefined : sanitizeFilter(query.minTotal),
      }).map(publicOrder);
    },

    get(membership, id) {
      return publicOrder(getVisible(membership, id));
    },

    async checkout(membership, body = {}) {
      onlyKeys(body, ['couponCode']);
      const { orgId, userId } = membership;
      const lines = cart.list(orgId, userId);
      if (!lines.length) throw badRequest('Your cart is empty');
      const subtotalCents = lines.reduce((sum, line) => sum + line.price_cents * line.quantity, 0);

      let coupon;
      if (body.couponCode !== undefined) {
        const code = requireString(body.couponCode, 'couponCode', { max: 40 }).toUpperCase();
        coupon = coupons.find(orgId, code);
        if (!coupon || coupon.used >= coupon.max_uses || coupon.expires_at <= new Date(now()).toISOString()) {
          throw conflict('This coupon is invalid, expired or used up');
        }
      }
      const taxRate = await taxRates.rateFor(orgsService.settings(orgId).country);
      const discountCents = coupon ? percentOf(subtotalCents, coupon.percent_off) : 0;
      const taxCents = percentOf(subtotalCents - discountCents, taxRate);
      const order = transaction(db, () => {
        for (const line of lines) {
          if (!products.takeStock(line.product_id, line.quantity)) throw conflict(`Not enough stock for ${line.name}`);
        }
        if (coupon) coupons.incrementUse(orgId, coupon.code);
        cart.clear(orgId, userId);
        return orders.create({
          id: randomUUID(), orgId, userId, subtotalCents, discountCents, taxCents,
          totalCents: subtotalCents - discountCents + taxCents, couponCode: coupon?.code ?? null,
          createdAt: new Date(now()).toISOString(),
        }, lines.map((line) => ({
          productId: line.product_id, name: line.name, unitPriceCents: line.price_cents, quantity: line.quantity,
        })));
      });
      return publicOrder(order);
    },

    async pay(membership, id) {
      const order = getVisible(membership, id);
      if (order.status !== 'pending') throw conflict(`A ${order.status} order cannot be paid`);
      // Claim the order before charging, so two requests cannot both charge it.
      if (!orders.transition(order.id, 'pending', 'paying')) throw conflict('The order changed; try again');
      try {
        await payments.charge({ orderId: order.id, amountCents: order.total_cents });
      } catch (error) {
        orders.transition(order.id, 'paying', 'pending');
        throw error;
      }
      completePayment(order, 'paying');
      return publicOrder(orders.findById(order.id));
    },

    /** Payment provider callback for asynchronous payment methods. */
    handlePaymentEvent(event) {
      if (event?.type !== 'payment.succeeded' || typeof event.orderId !== 'string') return;
      const order = orders.findById(event.orderId);
      if (order) completePayment(order);
    },

    cancel(membership, id) {
      const order = getVisible(membership, id);
      if (!canTransition(order.status, 'cancelled')) throw conflict(`A ${order.status} order cannot be cancelled`);
      if (order.status === 'paid' && !seesAllOrders(membership)) throw forbidden('Ask the shop to cancel a paid order');
      return publicOrder(cancelOrder(order));
    },

    cancelMany(membership, body) {
      onlyKeys(body, ['orderIds']);
      if (!Array.isArray(body.orderIds) || !body.orderIds.length || body.orderIds.length > 100) {
        throw badRequest('orderIds must be a list of 1-100 order IDs');
      }
      return body.orderIds.map((id) => {
        try {
          return { id, order: this.cancel(membership, String(id)) };
        } catch (error) {
          return { id, error: error.message };
        }
      });
    },

    ship(membership, id) {
      const order = orders.find(membership.orgId, id);
      if (!order) throw notFound('Order');
      if (order.status === 'cancelled') throw conflict('A cancelled order cannot be shipped');
      if (!orders.transition(order.id, order.status, 'shipped')) throw conflict('The order changed; try again');
      webhooks.dispatch(order.org_id, 'order.shipped', { orderId: order.id });
      return publicOrder(orders.findById(order.id));
    },
  };
}
