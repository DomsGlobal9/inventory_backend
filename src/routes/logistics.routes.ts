import { Router, Request, Response } from 'express';
import { tenantMiddleware } from '../middleware/tenant.middleware';
import { requirePermission } from '../middleware/permission.middleware';
import * as parcels from '../services/logistics/parcels';
import { storeStates } from '../services/logistics/stores';
import * as shipping from '../services/logistics/shipping';
import { prisma } from '../lib/prisma';
import { respondWithError } from '../utils/respondWithError';

/**
 * Packing for ScaleEzy Logistics (services/logistics/parcels): whether the shop is on Logistics, its
 * box sizes, packing an order, and the parcels the packing screen waits on for a label. All of it
 * needs dispatch:create, like Settings → Couriers: packing IS sending the order out.
 */
const router = Router();
router.use(tenantMiddleware);

const act = (fn: (req: Request) => Promise<unknown>, status = 200) => async (req: Request, res: Response) => {
  try {
    res.status(status).json({ success: true, data: await fn(req) });
  } catch (error: any) {
    return respondWithError(res, error, { status: 400 });
  }
};
const cid = (req: Request) => (req as any).clientId as string;

router.get('/', requirePermission('dispatch:create'), act(async req => ({ on: await parcels.isOn(cid(req)), boxes: await parcels.boxes(cid(req)), openParcels: await parcels.openParcels(cid(req)), screens: await shipping.screensOn(cid(req)) })));
// The shop's own switch (3 Nov). Whoever manages the stores decides how they ship.
router.put('/on', requirePermission('admin:locations'), act(req => parcels.setOn(cid(req), req.body?.on, { id: (req as any).user?.id ?? null })));
// Where each store stands with the couriers, for the page where stores are kept (11 Dec 2026).
router.get('/stores', requirePermission('admin:locations'), act(async req => { const on = await shipping.screensOn(cid(req)); return { on, stores: on ? await storeStates(cid(req)) : null }; }));
router.put('/boxes', requirePermission('dispatch:create'), act(req => parcels.saveBoxes(cid(req), req.body?.boxes)));
router.get('/parcels', requirePermission('dispatch:create'), act(req => parcels.forOrders(cid(req), typeof req.query.orderIds === 'string' ? req.query.orderIds.split(',') : [])));
router.post('/parcels', requirePermission('dispatch:create'), act(async req => {
  const userId = (req as any).user?.id ?? null;
  const name = userId ? (await prisma.user.findFirst({ where: { id: userId, clientId: cid(req) }, select: { name: true } }))?.name ?? null : null;
  return parcels.pack(cid(req), { id: userId, name }, req.body);
}, 201));

/*
 * Shipping (11 Dec 2026, PLAN-logistics.md 14). Who may what:
 *   dispatch:create            the parcels: prices, booking and everything done to one
 *   shipping:wallet_view       the balance, every line, weight charges, cash on delivery
 *   shipping:wallet_recharge   putting money in, questioning a charge
 */
const PACK = requirePermission('dispatch:create'), SEE = requirePermission('shipping:wallet_view'), PAY = requirePermission('shipping:wallet_recharge');
const by = (req: Request) => ({ id: (req as any).user?.id ?? null, name: (req as any).user?.name ?? null });
const pid = (req: Request) => String(req.params.id);

router.get('/shipping/summary', PACK, act(req => shipping.summary(cid(req))));
router.get('/shipping/parcels', PACK, act(req => shipping.list(cid(req), req.query)));
router.get('/shipping/parcels/:id', PACK, act(req => shipping.one(cid(req), pid(req))));
router.get('/shipping/parcels/:id/prices', PACK, act(req => shipping.prices(cid(req), pid(req))));
router.post('/shipping/parcels/:id/book', PACK, act(req => shipping.book(cid(req), pid(req), req.body, by(req))));
router.post('/shipping/parcels/:id/cancel', PACK, act(req => shipping.cancel(cid(req), pid(req), by(req))));
router.post('/shipping/parcels/:id/book-again', PACK, act(req => shipping.bookAgain(cid(req), pid(req))));
router.post('/shipping/parcels/:id/accept-price', PACK, act(req => shipping.acceptPrice(cid(req), pid(req))));
router.post('/shipping/parcels/:id/pickup', PACK, act(req => shipping.askPickup(cid(req), pid(req))));
router.post('/shipping/parcels/:id/failed-delivery', PACK, act(req => shipping.failedDelivery(cid(req), pid(req), req.body, by(req))));
router.post('/shipping/parcels/:id/paid', PACK, act(req => shipping.paidToShop(cid(req), pid(req), by(req))));
router.get('/shipping/parcels/:id/:what(label|manifest)', PACK, async (req, res) => {
  try {
    const what = req.params.what as 'label' | 'manifest';
    const file = await shipping.document(cid(req), pid(req), what);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${what}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(file);
  } catch (error: any) { return respondWithError(res, error, { status: 400 }); }
});

router.get('/wallet', SEE, act(req => shipping.wallet(cid(req))));
router.get('/wallet/entries', SEE, act(req => shipping.entries(cid(req), req.query.before)));
router.get('/wallet/payments', SEE, act(req => shipping.payments(cid(req))));
router.get('/wallet/weight-charges', SEE, act(req => shipping.weightCharges(cid(req))));
router.get('/wallet/cod', SEE, act(req => shipping.cod(cid(req))));
router.post('/wallet/recharges', PAY, act(req => shipping.startRecharge(cid(req), req.body, by(req)), 201));
router.post('/wallet/recharges/:id/verify', PAY, act(req => shipping.verifyRecharge(cid(req), pid(req), req.body)));
router.post('/wallet/recharges/:id/check', PAY, act(req => shipping.checkRecharge(cid(req), pid(req))));
router.post('/wallet/bank-payments', PAY, act(req => shipping.bankPayment(cid(req), req.body, by(req)), 201));
router.post('/wallet/weight-charges/:id/dispute', PAY, act(req => shipping.disputeWeight(cid(req), pid(req), req.body, by(req))));

export default router;
