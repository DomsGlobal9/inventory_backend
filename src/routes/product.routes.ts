import { Router } from 'express';
import { productController } from '../controllers/product.controller';
import { variantController } from '../controllers/variant.controller';
import { imageController } from '../controllers/image.controller';
import { tenantMiddleware } from '../middleware/tenant.middleware';
import { requirePermission } from '../middleware/permission.middleware';
import { upsertVariantLocationProfile } from '../controllers/variant-location.controller';
import { garmentTryOns } from '../services/garment-tryons';
import { respondWithError } from '../utils/respondWithError';

const router = Router();

// Apply tenant context to all product routes
router.use(tenantMiddleware);

router.post('/', requirePermission('product:create'), productController.create);
router.get('/', requirePermission('product:view'), productController.getAll);
// How often shoppers tried garments on (counts only, never who). Before /:id, which would take "try-ons" as an id.
router.get('/try-ons/most-tried', requirePermission('product:view'), async (req, res) => {
  try { res.json({ success: true, data: await garmentTryOns.mostTriedLeastBought((req as any).clientId, req.query.days, req.query.limit) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});
router.get('/:id/try-ons', requirePermission('product:view'), async (req, res) => {
  try { res.json({ success: true, data: await garmentTryOns.forProduct((req as any).clientId, String(req.params.id), req.query.days) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});
router.get('/:id', requirePermission('product:view'), productController.getOne);
// Asked while the shopkeeper is still typing, so it reads rather than writes.
router.get('/:id/price-impact', requirePermission('product:update'), productController.priceImpact);
router.patch('/:id', requirePermission('product:update'), productController.update);

// Lifecycle Commands
// Before /:id/... so a literal path segment is never swallowed by the id parameter.
// product:update, not product:delete: publishing changes what a product IS, not whether it
// exists -- the same permission the single-product Publish button needs.
router.post('/bulk-status', requirePermission('product:update'), productController.bulkStatus);
router.post('/bulk-sell-online', requirePermission('product:update'), productController.bulkSellOnline);

router.post('/:id/archive', requirePermission('product:delete'), productController.archive);
router.post('/:id/restore', requirePermission('product:delete'), productController.restore);
router.post('/:id/trash', requirePermission('product:delete'), productController.trash);
router.delete('/:id/hard', requirePermission('product:delete'), productController.hardDelete);

// Nested Variant Routes
router.post('/:productId/variants/bulk', requirePermission('product:create'), variantController.bulkCreate);
router.post('/:productId/variants', requirePermission('product:create'), variantController.create);
router.get('/:productId/variants', requirePermission('product:view'), variantController.getByProduct);
router.patch('/:productId/variants/:variantId/locations/:locationId', requirePermission('product:update'), upsertVariantLocationProfile);

// Nested Image Routes
// Must be declared before the generic images route so it is not shadowed.
router.post('/:productId/images/upload-url', requirePermission('product:update'), imageController.createUploadUrl.bind(imageController));
router.post('/:productId/images', requirePermission('product:update'), imageController.create);
router.get('/:productId/images', requirePermission('product:view'), imageController.getByProduct);
router.patch('/images/:id', requirePermission('product:update'), imageController.update);
router.post('/images/:id/rotate', requirePermission('product:update'), imageController.rotate.bind(imageController));
router.delete('/images/:id', requirePermission('product:update'), imageController.delete); // Direct access for deletion since ID is globally unique

export default router;
