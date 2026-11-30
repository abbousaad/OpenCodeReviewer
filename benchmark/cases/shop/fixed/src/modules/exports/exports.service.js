import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { badRequest, notFound } from '../../lib/errors.js';
import { onlyKeys } from '../../lib/validate.js';

const EXPORT_FILE = /^[0-9a-f-]{36}\.csv$/;

// Quote every cell, and keep spreadsheet apps from running cells as formulas.
function csvCell(value) {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

const toCsv = (columns, rows) => [columns, ...rows.map((row) => columns.map((c) => row[c]))]
  .map((cells) => cells.map(csvCell).join(','))
  .join('\n') + '\n';

export function createExportsService({ config, orders, products }) {
  const orgDir = (orgId) => path.join(config.exportDir, orgId);

  const SOURCES = {
    orders: (orgId) => [['id', 'user_id', 'status', 'total_cents', 'created_at'], orders.list({ orgId })],
    products: (orgId) => [['id', 'name', 'price_cents', 'stock'], products.search({ orgId, limit: 10_000 })],
  };

  return {
    create(membership, body) {
      onlyKeys(body, ['type']);
      const source = Object.hasOwn(SOURCES, body.type) ? SOURCES[body.type] : null;
      if (!source) throw badRequest(`type must be one of ${Object.keys(SOURCES).join(', ')}`);
      const [columns, rows] = source(membership.orgId);
      const file = `${randomUUID()}.csv`;
      mkdirSync(orgDir(membership.orgId), { recursive: true });
      writeFileSync(path.join(orgDir(membership.orgId), file), toCsv(columns, rows));
      return { file, rows: rows.length };
    },

    read(membership, file) {
      if (!EXPORT_FILE.test(file)) throw notFound('Export');
      try {
        return readFileSync(path.join(orgDir(membership.orgId), file));
      } catch {
        throw notFound('Export');
      }
    },
  };
}
