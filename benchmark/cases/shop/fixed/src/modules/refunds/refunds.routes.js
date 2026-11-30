import { Router } from 'express';
import { requirePermission } from '../../middleware/permissions.js';

/** /orgs/:orgId/orders/:orderId/refunds */
export function createRefundsRoutes({ refundsService }) {
  const router = Router({ mergeParams: true });
  router.use(requirePermission('refunds.create'));

  router.get('/', (req, res) => {
    res.json({ refunds: refundsService.list(req.membership, req.params.orderId) });
  });

  router.post('/', async (req, res) => {
    res.status(201).json({ refund: await refundsService.create(req.membership, req.params.orderId, req.body) });
  });

  return router;
}
