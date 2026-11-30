import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { onlyKeys } from '../../lib/validate.js';

export const MAX_QUANTITY = 100;

export function createCartService({ cart, products }) {
  const view = (membership) => {
    const items = cart.list(membership.orgId, membership.userId).map((row) => ({
      productId: row.product_id,
      name: row.name,
      unitPriceCents: row.price_cents,
      quantity: row.quantity,
      lineTotalCents: row.price_cents * row.quantity,
    }));
    return { items, subtotalCents: items.reduce((sum, item) => sum + item.lineTotalCents, 0) };
  };

  return {
    view,

    /**
     * Set the quantity of one product. Storefront clients echo the price they
     * displayed in `unitPriceCents`; the catalogue price is what counts.
     */
    setItem(membership, productId, body) {
      onlyKeys(body, ['quantity', 'unitPriceCents']);
      const { quantity } = body;
      if (!Number.isInteger(quantity) || quantity === 0 || quantity > MAX_QUANTITY) {
        throw badRequest(`quantity must be a whole number up to ${MAX_QUANTITY}`);
      }
      const product = products.find(membership.orgId, productId);
      if (!product) throw notFound('Product');
      if (product.stock < quantity) throw conflict('Not enough stock');
      cart.setQuantity(membership.orgId, membership.userId, product.id, quantity);
      return view(membership);
    },

    removeItem(membership, productId) {
      cart.remove(membership.orgId, membership.userId, productId);
      return view(membership);
    },

    clear(membership) {
      cart.clear(membership.orgId, membership.userId);
    },
  };
}
