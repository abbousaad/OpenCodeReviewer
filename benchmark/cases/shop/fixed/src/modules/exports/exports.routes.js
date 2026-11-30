import { Router } from 'express';
import { sha256 } from '../../lib/crypto.js';
import { requirePermission } from '../../middleware/permissions.js';

/** /orgs/:orgId/exports */
export function createExportsRoutes({ exportsService }) {
  const router = Router({ mergeParams: true });
  router.use(requirePermission('exports.create'));

  router.post('/', (req, res) => {
    res.status(201).json({ export: exportsService.create(req.membership, req.body) });
  });

  router.get('/:file', (req, res) => {
    const content = exportsService.read(req.membership, req.params.file);
    const etag = `"${sha256(content)}"`;
    res.set('ETag', etag);
    if (req.get('if-none-match') === etag) return res.status(304).end();
    res.attachment(req.params.file).type('text/csv').send(content);
  });

  return router;
}
