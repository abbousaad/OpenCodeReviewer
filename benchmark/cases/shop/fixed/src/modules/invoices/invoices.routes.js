import { Router } from 'express';

/** /orgs/:orgId/invoices */
export function createInvoicesRoutes({ invoicesService }) {
  const router = Router({ mergeParams: true });

  router.get('/', (req, res) => {
    res.json({ invoices: invoicesService.list(req.membership) });
  });

  router.get('/:number', (req, res) => {
    res.json({ invoice: invoicesService.get(req.membership, req.params.number) });
  });

  router.get('/:number/download', (req, res) => {
    const text = invoicesService.download(req.membership, req.params.number);
    res.attachment(`invoice-${req.params.number}.txt`).type('text/plain').send(text);
  });

  return router;
}
