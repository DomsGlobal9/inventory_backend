import { Router } from 'express';
import { transferStock, listTransfers } from '../controllers/inventory-transfer.controller';
import { tenantMiddleware } from '../middleware/tenant.middleware';
import { requirePermission } from '../middleware/permission.middleware';

const router = Router();

router.use(tenantMiddleware);

router.get('/', requirePermission('inventory:view'), listTransfers);
router.post('/', requirePermission('inventory:transfer'), transferStock);

export default router;
