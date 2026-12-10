import { Router, Request, Response, NextFunction } from 'express';
import { tenantMiddleware } from '../middleware/tenant.middleware';
import { requirePermission } from '../middleware/permission.middleware';
import { lowStockAtOf, setProductLowStock, setShopLowStock } from '../services/low-stock.service';

/**
 * Low stock warnings (10 Dec 2026).
 *   GET   /api/v1/low-stock                 { at }: the shop's number, 0 = never
 *   PATCH /api/v1/low-stock                 { at } -> products still on the old number move with it
 *   PATCH /api/v1/low-stock/products/:id    { at } for one product; { at: null } = the shop's number again
 */
const router = Router();
router.use(tenantMiddleware);
const answer = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
  try { res.json({ success: true, data: await fn(req) }); } catch (e) { next(e); }
};
const shop = (req: Request) => (req as any).clientId as string;
router.get('/', requirePermission('product:view'), answer(async req => ({ at: await lowStockAtOf(shop(req)) })));
router.patch('/', requirePermission('product:update'), answer(req => setShopLowStock(shop(req), req.body?.at)));
router.patch('/products/:id', requirePermission('product:update'), answer(req => setProductLowStock(shop(req), String(req.params.id), req.body?.at)));
export default router;
