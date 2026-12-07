import { Router } from 'express';
import { searchController } from '../controllers/search.controller';
import { tenantMiddleware } from '../middleware/tenant.middleware';
import { requirePermission } from '../middleware/permission.middleware';
import { suggest } from '../services/search-suggest.service';

const router = Router();

router.use(tenantMiddleware);

router.get('/', requirePermission('product:view'), searchController.search.bind(searchController));

// Suggestions as you type (7 Dec 2026): customers, bills, suppliers, purchase orders and products in one list. Each kind
// is checked against the person's own permissions inside, so the route itself needs only a signed-in shop member.
router.get('/suggest', async (req, res, next) => {
  try {
    const user = (req as any).user ?? {};
    const data = await suggest({ clientId: (req as any).clientId, permissions: user.permissions, roles: user.roles }, req.query.q);
    res.set('Cache-Control', 'no-store').json({ success: true, data });
  } catch (e) { next(e); }
});

export default router;
