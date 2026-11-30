import { randomUUID } from 'node:crypto';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Client for the card payment provider. This build records charges and
 * refunds locally; `delayMs` stands in for the network round trip.
 */
export function createPaymentGateway({ delayMs = 5 } = {}) {
  const charges = [];
  const refunds = [];
  return {
    charges,
    refunds,
    async charge({ orderId, amountCents }) {
      await sleep(delayMs);
      const charge = { id: randomUUID(), orderId, amountCents };
      charges.push(charge);
      return charge;
    },
    async refund({ orderId, amountCents }) {
      await sleep(delayMs);
      const refund = { id: randomUUID(), orderId, amountCents };
      refunds.push(refund);
      return refund;
    },
  };
}
