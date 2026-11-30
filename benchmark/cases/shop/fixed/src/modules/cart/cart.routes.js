import { Router } from 'express';

/** /orgs/:orgId/cart: the caller's own cart in this organisation. */
export function createCartRoutes({ cartService }) {
  const router = Router({ mergeParams: true });

  router.get('/', (req, res) => {
    res.json({ cart: cartService.view(req.membership) });
  });

  router.put('/items/:productId', (req, res) => {
    res.json({ cart: cartService.setItem(req.membership, req.params.productId, req.body) });
  });

  router.delete('/items/:productId', (req, res) => {
    res.json({ cart: cartService.removeItem(req.membership, req.params.productId) });
  });

  router.delete('/', (req, res) => {
    cartService.clear(req.membership);
    res.status(204).end();
  });

  return router;
}
