import { Router } from 'express';
import { requirePermission } from '../../middleware/permissions.js';

/** /orgs/:orgId/webhooks */
export function createWebhooksRoutes({ webhooksService }) {
  const router = Router({ mergeParams: true });
  router.use(requirePermission('webhooks.manage'));

  router.get('/', (req, res) => {
    res.json({ webhooks: webhooksService.list(req.membership) });
  });

  router.post('/', async (req, res) => {
    res.status(201).json({ webhook: await webhooksService.create(req.membership, req.body) });
  });

  router.post('/:webhookId/test', async (req, res) => {
    res.json({ delivery: await webhooksService.test(req.membership, req.params.webhookId) });
  });

  router.delete('/:webhookId', (req, res) => {
    webhooksService.remove(req.membership, req.params.webhookId);
    res.status(204).end();
  });

  return router;
}
