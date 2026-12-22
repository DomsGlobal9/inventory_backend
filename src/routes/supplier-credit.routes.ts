import { Router, Request, Response } from 'express';
import { tenantMiddleware } from '../middleware/tenant.middleware';
import { requirePermission } from '../middleware/permission.middleware';
import { prisma } from '../lib/prisma';
import * as credit from '../services/supplier-credit';
import { respondWithError } from '../utils/respondWithError';
import { grants, holdsEverything } from '../config/permissions';
import { shareNewWithBoutique } from '../services/boutique';

/**
 * Suppliers on credit -- sale or return (PLAN-supplier-credit.md, 30 Nov 2026), for Inventory's own screens:
 * /api/v1/supplier-credit. Looking needs supplier:view; receiving, paying, settling and changing a supplier's terms need
 * supplier:update. The boutique app reaches the same service through /internal/boutique/credit-deliveries.
 */
const router = Router();
router.use(tenantMiddleware);

const actor = (req: Request): credit.Actor => {
  const u = (req as any).user ?? {};
  // New products from "Receive on credit" (22 Dec 2026) need product:create, as on Add product.
  const mayAddProducts = holdsEverything(u.permissions, u.roles) || grants(u.permissions || [], 'product:create');
  return { clientId: (req as any).clientId as string, userId: u.id ?? u.userId ?? null, name: u.name ?? null, mayAddProducts };
};
const read = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
  try { res.json({ success: true, data: await fn(req) }); } catch (e: any) { return respondWithError(res, e, { status: 400 }); }
};
/** One transaction per write: everything it does happens, or none of it. Then the delivery as it is now. */
const write = (fn: (tx: any, a: credit.Actor, req: Request) => Promise<{ id: string; warnings?: string[]; [k: string]: unknown }>, status = 200) =>
  async (req: Request, res: Response) => {
    try {
      const a = actor(req);
      const r = await prisma.$transaction(tx => fn(tx, a, req), { timeout: 120_000, maxWait: 20_000 });
      // New products made with the delivery reach the boutique app, as "Add many" does (after the commit: it reads them).
      const made = Array.isArray(r.newProductIds) ? r.newProductIds as string[] : [];
      for (const pid of made) await shareNewWithBoutique(a.clientId, pid);
      const delivery = await credit.getDelivery(a, r.id);
      res.status(r.repeat ? 200 : status).json({ success: true, data: { ...delivery, warnings: r.warnings ?? [], ...(r.repeat ? { repeat: true } : {}) } });
    } catch (e: any) { return respondWithError(res, e, { status: 400 }); }
  };
const id = (req: Request) => String(req.params.id);

router.get('/summary', requirePermission('supplier:view'), read(req => credit.shopSummary(actor(req))));
router.get('/deliveries', requirePermission('supplier:view'), read(req => credit.listDeliveries(actor(req), req.query as any)));
router.post('/deliveries', requirePermission('supplier:update'), write((tx, a, req) => credit.receive(tx, a, req.body ?? {}), 201));
router.get('/deliveries/:id', requirePermission('supplier:view'), read(req => credit.getDelivery(actor(req), id(req))));
router.get('/deliveries/:id/sales', requirePermission('supplier:view'), read(req => credit.salesOf(actor(req), id(req))));
router.get('/deliveries/:id/statement', requirePermission('supplier:view'), read(req => credit.statementOf(actor(req), id(req))));
router.post('/deliveries/:id/lines', requirePermission('supplier:update'), write((tx, a, req) => credit.addLines(tx, a, id(req), req.body?.lines)));
router.post('/deliveries/:id/extend', requirePermission('supplier:update'), write((tx, a, req) => credit.extend(tx, a, id(req), req.body ?? {})));
router.post('/deliveries/:id/lost', requirePermission('supplier:update'), write((tx, a, req) => credit.recordLoss(tx, a, id(req), req.body ?? {})));
router.post('/deliveries/:id/payments', requirePermission('supplier:update'), write((tx, a, req) => credit.pay(tx, a, id(req), req.body ?? {})));
router.post('/deliveries/:id/settle', requirePermission('supplier:update'), write((tx, a, req) => credit.settle(tx, a, id(req), req.body ?? {})));
router.post('/deliveries/:id/cancel', requirePermission('supplier:update'), write((tx, a, req) => credit.cancel(tx, a, id(req), req.body ?? {})));
router.get('/suppliers/:id', requirePermission('supplier:view'), read(req => credit.supplierCredit(actor(req), id(req))));
router.put('/suppliers/:id/terms', requirePermission('supplier:update'), read(req => credit.setTerms(actor(req), id(req), req.body ?? {})));
router.get('/customers/:id/purchases', requirePermission('customer:view'), read(req => credit.customerPurchases(actor(req), id(req))));

export default router;
