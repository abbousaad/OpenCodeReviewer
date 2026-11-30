import { Router } from 'express';
import { requirePermission } from '../../middleware/permissions.js';

/** /orgs/:orgId/coupons */
export function createCouponsRoutes({ couponsService }) {
  const router = Router({ mergeParams: true });
  router.use(requirePermission('coupons.write'));

  router.get('/', (req, res) => {
    res.json({ coupons: couponsService.list(req.membership) });
  });

  router.post('/', (req, res) => {
    res.status(201).json({ coupon: couponsService.create(req.membership, req.body) });
  });

  return router;
}
