import { Router } from 'express';
import { requirePermission } from '../../middleware/permissions.js';

/** Organisations of the signed-in user: /orgs */
export function createOrgsRoutes({ orgsService }) {
  const router = Router();

  router.get('/', (req, res) => {
    res.json({ orgs: orgsService.listMine(req.user.id) });
  });

  router.post('/', (req, res) => {
    res.status(201).json({ org: orgsService.create(req.user.id, req.body) });
  });

  return router;
}

/** One organisation: /orgs/:orgId */
export function createOrgRoutes({ orgsService }) {
  const router = Router({ mergeParams: true });

  router.get('/', (req, res) => {
    res.json({ org: orgsService.get(req.membership) });
  });

  router.patch('/settings', requirePermission('settings.write'), (req, res) => {
    res.json({ org: orgsService.updateSettings(req.membership, req.body) });
  });

  return router;
}
