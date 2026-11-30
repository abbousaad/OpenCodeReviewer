import { randomUUID } from 'node:crypto';
import { badRequest, notFound } from '../../lib/errors.js';
import { onlyKeys, parseIntParam, requireInt, requireString } from '../../lib/validate.js';

const MAX_IMPORT = 500;

export const publicProduct = (row) => row && {
  id: row.id,
  name: row.name,
  description: row.description,
  priceCents: row.price_cents,
  stock: row.stock,
  createdAt: row.created_at,
};

function productFields(body, current = {}) {
  onlyKeys(body, ['name', 'description', 'priceCents', 'stock']);
  return {
    name: requireString(body.name ?? current.name, 'name', { max: 120 }),
    description: body.description === undefined ? current.description ?? '' : requireString(body.description, 'description', { min: 0, max: 2000 }),
    priceCents: requireInt(body.priceCents ?? current.price_cents, 'priceCents', { max: 10_000_000 }),
    stock: requireInt(body.stock ?? current.stock, 'stock', { max: 1_000_000 }),
  };
}

export function createProductsService({ products }) {
  const get = (orgId, id) => {
    const product = products.find(orgId, id);
    if (!product) throw notFound('Product');
    return product;
  };

  return {
    get: (membership, id) => publicProduct(get(membership.orgId, id)),

    search(membership, query) {
      const q = query.q === undefined ? '' : requireString(query.q, 'q', { min: 0, max: 100 });
      return products.search({
        orgId: typeof query.orgId === 'string' ? query.orgId : membership.orgId,
        q,
        sort: query.sort,
        direction: query.direction,
        maxPriceCents: query.maxPrice === undefined ? undefined : parseIntParam(query.maxPrice, 'maxPrice'),
        limit: query.limit === undefined ? 50 : parseIntParam(query.limit, 'limit', { min: 1, max: 200 }),
      }).map(publicProduct);
    },

    create(membership, body) {
      const fields = productFields(body);
      return publicProduct(products.create({ id: randomUUID(), orgId: membership.orgId, ...fields, createdAt: new Date().toISOString() }));
    },

    update(membership, id, body) {
      const current = get(membership.orgId, id);
      return publicProduct(products.update(membership.orgId, id, productFields(body, current)));
    },

    importProducts(membership, body) {
      onlyKeys(body, ['format', 'data']);
      if (typeof body.data !== 'string') throw badRequest('data must be a string');
      let items;
      if (body.format === 'legacy') {
        // Older stores export a JavaScript array literal rather than JSON;
        // build it back into data.
        items = new Function(`return (${body.data})`)();
      } else if (body.format === 'json') {
        try {
          items = JSON.parse(body.data);
        } catch {
          throw badRequest('data is not valid JSON');
        }
      } else {
        throw badRequest('format must be json or legacy');
      }
      if (!Array.isArray(items) || items.length > MAX_IMPORT) throw badRequest(`data must be an array of at most ${MAX_IMPORT} products`);
      const fields = items.map((item) => productFields(item));
      const createdAt = new Date().toISOString();
      return fields.map((f) => publicProduct(products.create({ id: randomUUID(), orgId: membership.orgId, ...f, createdAt })));
    },
  };
}
