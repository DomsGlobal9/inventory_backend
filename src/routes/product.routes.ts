import { Router } from 'express';
import { ownerOnly } from '../middleware/owner.middleware';
import { productController } from '../controllers/product.controller';
import { variantController } from '../controllers/variant.controller';
import { imageController } from '../controllers/image.controller';
import { tenantMiddleware } from '../middleware/tenant.middleware';
import { requirePermission } from '../middleware/permission.middleware';
import { upsertVariantLocationProfile } from '../controllers/variant-location.controller';
import { garmentTryOns } from '../services/garment-tryons';
import { respondWithError } from '../utils/respondWithError';
import { hsnGaps, saveHsnGaps } from '../services/hsn-gaps';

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
// Products with no HSN code or GST rate, with the usual code suggested (17 Dec 2026). Before /:id.
router.get('/hsn-gaps', requirePermission('product:update'), async (req, res) => {
  try { res.json({ success: true, data: await hsnGaps((req as any).clientId) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});
router.post('/hsn-gaps', requirePermission('product:update'), async (req, res) => {
  try { res.json({ success: true, data: await saveHsnGaps((req as any).clientId, req.body) }); }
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
// Many at once (9 Dec). Bin and Restore: the same permission as one product. Delete forever: the shop owner only.
router.post('/bulk-trash', requirePermission('product:delete'), productController.bulkTrash.bind(productController));
router.post('/bulk-restore', requirePermission('product:delete'), productController.bulkRestore.bind(productController));
router.post('/bulk-delete-forever', ownerOnly('Only the shop owner can delete products forever. Ask them, or move the products to the Trash.'), productController.bulkDeleteForever.bind(productController));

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
// On Google (PLAN-seo.md part 2): the product's Google title, description and what to fix.
router.get('/:productId/google', requirePermission('product:view'), async (req, res, next) => {
  try {
    const { googlePreview } = await import('../services/online-shop/seo');
    const out = await googlePreview((req as any).clientId, String(req.params.productId));
    if (!out) return res.status(404).json({ success: false, message: 'Product not found' });
    res.json({ success: true, data: out });
  } catch (e) { next(e); }
});
router.post('/:productId/images/upload-url', requirePermission('product:update'), imageController.createUploadUrl.bind(imageController));
router.post('/:productId/images', requirePermission('product:update'), imageController.create);
router.get('/:productId/images', requirePermission('product:view'), imageController.getByProduct);
router.patch('/images/:id', requirePermission('product:update'), imageController.update);
router.post('/images/:id/rotate', requirePermission('product:update'), imageController.rotate.bind(imageController));
router.post('/images/:id/part', requirePermission('product:update'), imageController.setPart.bind(imageController));
router.delete('/images/:id', requirePermission('product:update'), imageController.delete); // Direct access for deletion since ID is globally unique

export default router;
