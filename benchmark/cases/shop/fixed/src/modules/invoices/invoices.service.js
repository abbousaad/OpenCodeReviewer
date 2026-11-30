import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { notFound } from '../../lib/errors.js';
import { formatCents } from '../../lib/money.js';
import { seesAllOrders } from '../../lib/permissions.js';
import { parseIntParam } from '../../lib/validate.js';

const publicInvoice = (row) => ({
  number: row.number,
  orderId: row.order_id,
  userId: row.user_id,
  totalCents: row.total_cents,
  createdAt: row.created_at,
});

export function createInvoicesService({ config, invoices, orgsService }) {
  const fileFor = (orgId, number) => path.join(config.invoiceDir, `${orgId}-${number}.txt`);

  function get(membership, rawNumber) {
    const invoice = invoices.findByNumber(membership.orgId, parseIntParam(rawNumber, 'number'));
    if (!invoice || (!seesAllOrders(membership) && invoice.user_id !== membership.userId)) throw notFound('Invoice');
    return invoice;
  }

  return {
    createForOrder(order) {
      const invoice = invoices.create({
        orgId: order.org_id, orderId: order.id, userId: order.user_id, totalCents: order.total_cents, createdAt: new Date().toISOString(),
      });
      const { currency } = orgsService.settings(order.org_id);
      mkdirSync(config.invoiceDir, { recursive: true });
      writeFileSync(fileFor(order.org_id, invoice.number), [
        `Invoice ${invoice.number}`,
        `Order ${order.id}`,
        `Date ${invoice.created_at}`,
        `Total ${formatCents(order.total_cents, currency)}`,
        '',
      ].join('\n'));
      return invoice;
    },

    list(membership) {
      return invoices.list(membership.orgId, seesAllOrders(membership) ? undefined : membership.userId).map(publicInvoice);
    },

    get: (membership, number) => publicInvoice(get(membership, number)),

    download(membership, number) {
      const invoice = get(membership, number);
      try {
        return readFileSync(fileFor(membership.orgId, invoice.number), 'utf8');
      } catch {
        throw notFound('Invoice file');
      }
    },
  };
}
