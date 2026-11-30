import { Router } from 'express';
import { requirePermission } from '../../middleware/permissions.js';

/** /orgs/:orgId/orders */
export function createOrdersRoutes({ ordersService }) {
  const router = Router({ mergeParams: true });

  router.get('/', (req, res) => {
    res.json({ orders: ordersService.list(req.membership, req.query) });
  });

  router.post('/checkout', async (req, res) => {
    res.status(201).json({ order: await ordersService.checkout(req.membership, req.body) });
  });

  router.post('/bulk-cancel', (req, res) => {
    res.json({ results: ordersService.cancelMany(req.membership, req.body) });
  });

  router.get('/:orderId', (req, res) => {
    res.json({ order: ordersService.get(req.membership, req.params.orderId) });
  });

  router.post('/:orderId/pay', async (req, res) => {
    res.json({ order: await ordersService.pay(req.membership, req.params.orderId) });
  });

  router.post('/:orderId/cancel', (req, res) => {
    res.json({ order: ordersService.cancel(req.membership, req.params.orderId) });
  });

  router.post('/:orderId/ship', requirePermission('orders.manage'), (req, res) => {
    res.json({ order: ordersService.ship(req.membership, req.params.orderId) });
  });

  return router;
}
