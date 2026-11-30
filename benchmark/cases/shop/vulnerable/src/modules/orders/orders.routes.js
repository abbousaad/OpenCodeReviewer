import { Router } from 'express';
import { requirePermission } from '../../middleware/permissions.js';
import { canTransition } from './order-states.js';

/** /orgs/:orgId/orders */
export function createOrdersRoutes({ ordersService, orders, products }) {
  const router = Router({ mergeParams: true });

  router.get('/', (req, res) => {
    res.json({ orders: ordersService.list(req.membership, req.query) });
  });

  router.post('/checkout', async (req, res) => {
    res.status(201).json({ order: await ordersService.checkout(req.membership, req.body) });
  });

  router.post('/bulk-cancel', (req, res) => {
    const ids = Array.isArray(req.body?.orderIds) ? req.body.orderIds.slice(0, 100) : [];
    const results = ids.map((id) => {
      const order = orders.findById(String(id));
      if (!order || !canTransition(order.status, 'cancelled')) return { id, error: 'Order not found' };
      orders.transition(order.id, order.status, 'cancelled');
      for (const item of orders.items(order.id)) products.returnStock(item.product_id, item.quantity);
      return { id, order: ordersService.publicOrder(orders.findById(order.id)) };
    });
    res.json({ results });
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
