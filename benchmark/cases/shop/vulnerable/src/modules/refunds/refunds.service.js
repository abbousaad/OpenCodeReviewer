import { randomUUID } from 'node:crypto';
import { transaction } from '../../db/connection.js';
import { conflict, notFound } from '../../lib/errors.js';
import { onlyKeys, requireInt, requireString } from '../../lib/validate.js';

const REFUNDABLE = ['paid', 'shipped'];

const publicRefund = (row) => ({
  id: row.id,
  orderId: row.order_id,
  amountCents: row.amount_cents,
  reason: row.reason,
  createdBy: row.created_by,
  createdAt: row.created_at,
});

export function createRefundsService({ db, orders, refunds, payments }) {
  const getOrder = (membership, orderId) => {
    const order = orders.find(membership.orgId, orderId);
    if (!order) throw notFound('Order');
    return order;
  };

  return {
    list(membership, orderId) {
      return refunds.listForOrder(getOrder(membership, orderId).id).map(publicRefund);
    },

    async create(membership, orderId, body) {
      onlyKeys(body, ['amountCents', 'reason']);
      const amountCents = requireInt(body.amountCents, 'amountCents', { min: 1 });
      const reason = requireString(body.reason, 'reason', { max: 500 });
      // Check and record the refund in one transaction, before any await,
      // so concurrent refunds cannot both pass the check.
      const refund = transaction(db, () => {
        const order = getOrder(membership, orderId);
        if (!REFUNDABLE.includes(order.status)) throw conflict(`A ${order.status} order cannot be refunded`);
        const refunded = refunds.totalForOrder(order.id);
        if (refunded + amountCents > order.total_cents) throw conflict('Refunds would exceed the amount paid');
        const created = refunds.create({
          id: randomUUID(), orderId: order.id, amountCents, reason, createdBy: membership.userId, createdAt: new Date().toISOString(),
        });
        if (refunded + amountCents === order.total_cents) orders.transition(order.id, order.status, 'refunded');
        return created;
      });
      await payments.refund({ orderId: refund.order_id, amountCents });
      return publicRefund(refund);
    },
  };
}
