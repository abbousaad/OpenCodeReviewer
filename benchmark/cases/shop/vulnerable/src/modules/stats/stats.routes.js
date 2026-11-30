import { Router } from 'express';
import { requirePermission } from '../../middleware/permissions.js';

/** /orgs/:orgId/stats */
export function createStatsRoutes({ statsService }) {
  const router = Router({ mergeParams: true });

  router.get('/', requirePermission('stats.read'), (req, res) => {
    res.json({ stats: statsService.summary(req.membership, req.query.range) });
  });

  return router;
}
