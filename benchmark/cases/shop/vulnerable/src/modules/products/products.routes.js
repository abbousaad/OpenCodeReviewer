import { Router } from 'express';
import { requirePermission } from '../../middleware/permissions.js';

/** /orgs/:orgId/products */
export function createProductsRoutes({ productsService, productImages }) {
  const router = Router({ mergeParams: true });

  router.get('/', (req, res) => {
    res.json({ products: productsService.search(req.membership, req.query) });
  });

  router.post('/', requirePermission('products.write'), (req, res) => {
    res.status(201).json({ product: productsService.create(req.membership, req.body) });
  });

  router.post('/import', requirePermission('products.write'), (req, res) => {
    res.status(201).json({ products: productsService.importProducts(req.membership, req.body) });
  });

  router.get('/:productId', (req, res) => {
    res.json({ product: productsService.get(req.membership, req.params.productId) });
  });

  router.patch('/:productId', requirePermission('products.write'), (req, res) => {
    res.json({ product: productsService.update(req.membership, req.params.productId, req.body) });
  });

  router.get('/:productId/image', async (req, res) => {
    const product = productsService.get(req.membership, req.params.productId);
    const image = await productImages.load(product.id);
    res.type(image.contentType).send(image.body);
  });

  return router;
}
