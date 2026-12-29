import { Router } from 'express';
import { refuseIfProfileMoved } from '../services/crm-handover';
import {
  createCustomer,
  getCustomerByPhone,
  getCustomers,
  getCustomerById,
  updateCustomer
} from '../controllers/customer.controller';
import { tenantMiddleware } from '../middleware/tenant.middleware';

import { requirePermission } from '../middleware/permission.middleware';
import { customerCard } from '../services/customer-card';
import { doorCheckins, AskedForSomeoneElse } from '../services/door-checkin';
import { counterLookups } from '../services/counter-lookups';
import { prisma } from '../lib/prisma';
import { respondWithError } from '../utils/respondWithError';
import { holdsEverything } from '../config/permissions';
import * as customerDelete from '../services/customer-delete';
import { pastPurchases } from '../services/past-purchases';
import * as customerImport from '../services/customer-import';

/** Taking an import back out deletes customers, so it is the owner's alone, as deleting one customer is. */
const ownerOnlyTakeBack = (req: any, res: any, next: any) => holdsEverything(req.user?.permissions, req.user?.roles)
  ? next()
  : res.status(403).json({ success: false, message: 'Only the shop owner can take an import back out.' });

import { forwardStaffEdit } from '../services/crm-identity/staff';

const router = Router();

router.use(tenantMiddleware);

// Customer ingestion endpoint
router.post('/', requirePermission('customer:create'), createCustomer);

router.get('/', requirePermission('customer:view'), getCustomers);

/*
 * Import customers from the shop's own Excel or CSV file (services/customer-import). The browser reads the file and
 * sends rows. Check writes nothing; import adds only what the check promised; taking an import back out is the
 * owner's, like deleting a customer, and is done in CRM once this shop deletes customers there.
 */
router.post('/import/check', requirePermission('customer:create'), async (req, res) => {
  try { res.json({ success: true, data: await customerImport.checkForScreen((req as any).clientId, req.body?.rows) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});
router.post('/import', requirePermission('customer:create'), async (req, res) => {
  try {
    const u = (req as any).user ?? {};
    const by = { id: String(u.id ?? ''), name: String(u.name || u.email || 'Someone') };
    res.status(201).json({ success: true, data: await customerImport.apply((req as any).clientId, by, req.body?.fileName, req.body?.rows, req.body?.expected) });
  } catch (error) { return respondWithError(res, error, { status: 500 }); }
});
router.get('/imports', requirePermission('customer:create'), async (req, res) => {
  try { res.json({ success: true, data: await customerImport.list((req as any).clientId) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});
router.get('/imports/:source/take-back', ownerOnlyTakeBack, async (req, res) => {
  try { await refuseIfProfileMoved((req as any).clientId); res.json({ success: true, data: await customerImport.takeBackPreview((req as any).clientId, req.params.source) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});
router.post('/imports/:source/take-back', ownerOnlyTakeBack, async (req, res) => {
  try { await refuseIfProfileMoved((req as any).clientId); res.json({ success: true, data: await customerImport.takeBack((req as any).clientId, req.params.source) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});
// The Customer card: who this number is, their sizes and colours, and what in this store fits them.
router.get('/card', requirePermission('customer:view'), async (req, res) => {
  try {
    const locationId = typeof req.query.locationId === 'string' && req.query.locationId ? req.query.locationId : undefined;
    const clientId = (req as any).clientId;
    const card = await customerCard.lookup(clientId, req.query.phone, locationId);
    res.json({ success: true, data: card });
    // The counter history for CRM, after the answer has gone: it must never slow or fail the card.
    if (card.customer) {
      const userId = (req as any).user?.id ?? null;
      void (async () => {
        const name = userId ? (await prisma.user.findFirst({ where: { id: userId, clientId }, select: { name: true } }).catch(() => null))?.name ?? null : null;
        await counterLookups.record(clientId, { id: userId, name }, card, locationId);
      })();
    }
  } catch (error) { return respondWithError(res, error, { status: 500 }); }
});
// Door QR check-in: who is in this store now, "I'll take them", and the QR for the door.
router.get('/checkins', requirePermission('customer:view'), async (req, res) => {
  try { res.json({ success: true, data: await doorCheckins.list((req as any).clientId, req.query.locationId) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});
/** The person acting, by name, and whether they are the owner (who may pass on or finish anybody's customer). */
async function floorActor(req: any) {
  const user = req.user;
  const name = user?.id ? (await prisma.user.findFirst({ where: { id: user.id, clientId: req.clientId }, select: { name: true } }))?.name ?? null : null;
  return { id: user?.id ?? null, name, owner: holdsEverything(user?.permissions, user?.roles) };
}
router.post('/checkins/:id/take', requirePermission('customer:view'), async (req, res) => {
  try {
    res.json({ success: true, data: await doorCheckins.take((req as any).clientId, String(req.params.id), await floorActor(req), req.body?.anyway === true) });
  } catch (error) {
    // "They asked for Lakshmi": the name goes with the refusal, for "take them anyway?".
    if (error instanceof AskedForSomeoneElse) return res.status(409).json({ success: false, message: error.message, askedFor: error.askedFor });
    return respondWithError(res, error, { status: 500 });
  }
});
router.post('/checkins/:id/ask', requirePermission('customer:view'), async (req, res) => {
  try { res.json({ success: true, data: await doorCheckins.askFor((req as any).clientId, String(req.params.id), req.body?.userId ?? null) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});
router.post('/checkins/:id/pass', requirePermission('customer:view'), async (req, res) => {
  try { res.json({ success: true, data: await doorCheckins.pass((req as any).clientId, String(req.params.id), req.body?.userId, await floorActor(req)) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});
router.post('/checkins/:id/done', requirePermission('customer:view'), async (req, res) => {
  try { res.json({ success: true, data: await doorCheckins.done((req as any).clientId, String(req.params.id), await floorActor(req)) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});
router.get('/door-qr', requirePermission('customer:view'), async (req, res) => {
  try { res.json({ success: true, data: await doorCheckins.doorQr((req as any).clientId, req.query.locationId) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});
/*
 * Deleting a customer: the shop owner only (services/customer-delete). Removed for good when they have no
 * money history; their personal details erased, bills kept, when they do.
 */
const ownerOnly = (req: any, res: any, next: any) => holdsEverything(req.user?.permissions, req.user?.roles)
  ? next()
  : res.status(403).json({ success: false, message: 'Only the shop owner can delete a customer.' });
router.get('/:id/delete-preview', ownerOnly, async (req, res) => {
  try { await refuseIfProfileMoved((req as any).clientId); res.json({ success: true, data: await customerDelete.preview((req as any).clientId, String(req.params.id)) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});
router.delete('/:id', ownerOnly, async (req, res) => {
  try {
    await refuseIfProfileMoved((req as any).clientId);
    res.locals.onceNoAnswer = true;
    const result = await customerDelete.deleteCustomer((req as any).clientId, String(req.params.id), req.body?.confirm);
    res.locals.auditAction = result.mode === 'REMOVE' ? 'CUSTOMER_DELETED' : 'CUSTOMER_ERASED';
    res.locals.auditEntityId = String(req.params.id);
    res.json({ success: true, data: result });
  } catch (error) { return respondWithError(res, error, { status: 500 }); }
});

router.post('/:id/notes', requirePermission('customer:update'), async (req, res) => {
  try {
    res.status(201).json({ success: true, data: await customerCard.addNote((req as any).clientId, String(req.params.id),req.body?.note, (req as any).user?.id ?? null) });
  } catch (error) { return respondWithError(res, error, { status: 500 }); }
});
// What they bought before the shop came to ScaleEzy: read only, and never a sales order (services/past-purchases).
router.get('/:id/past-purchases', requirePermission('customer:view'), async (req, res) => {
  try { res.json({ success: true, data: await pastPurchases.forCustomer((req as any).clientId, String(req.params.id)) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});
// Before /:id, which would otherwise take "by-phone" as a customer id.
router.get('/by-phone/:phone', requirePermission('customer:view'), getCustomerByPhone);
router.get('/:id', requirePermission('customer:view'), getCustomerById);
// Birthday and anniversary are CRM's to change once the shop moved them (the rest of the edit is not).
router.patch('/:id', requirePermission('customer:update'), async (req, res, next) => {
  try {
    if (req.body && ('birthday' in req.body || 'anniversary' in req.body)) await refuseIfProfileMoved((req as any).clientId);
    // A shop whose customers ScaleEzy CRM owns: who they are is changed in CRM first (services/crm-identity).
    const user = (req as any).user;
    await forwardStaffEdit((req as any).clientId, String(req.params.id), req.body ?? {}, { id: user?.id, name: user?.name ?? null });
    next();
  } catch (error) { return respondWithError(res, error, { status: 500 }); }
}, updateCustomer);

export default router;
