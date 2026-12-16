import { platformAdminService } from '../services/platform-admin.service';
import * as btqModules from '../services/boutique/modules';
import * as join from '../services/boutique/join';
import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { prisma } from '../lib/prisma';
import * as boutique from '../services/boutique';
import * as fabricUses from '../services/fabric-uses';
import * as extra from '../services/boutique/more';
import * as buying from '../services/boutique/buying';
import * as reports from '../services/boutique/reports';
import * as racks from '../services/boutique/shelves';
import { factorOf } from '../lib/units';
import type { Actor } from '../services/boutique';
import { respondWithError } from '../utils/respondWithError';
import * as customers from '../services/boutique/customers';
import * as removal from '../services/boutique/remove';
import * as barcodes from '../services/boutique/barcodes';
import { labelsFor } from '../services/boutique/labels';
import { priceCheck } from '../services/boutique/price-check';
import * as boutiqueOffers from '../services/boutique/offers';
import * as shopSettings from '../services/boutique/settings';
import * as boutiqueOrders from '../services/boutique/orders';
import * as boutiqueUpi from '../services/boutique/upi';
import * as buyMore from '../services/boutique/buying-more';
import * as retailMore from '../services/boutique/retail-more';
import * as btqPay from '../services/boutique/payments';
import * as cr from '../services/boutique/counts-returns';
import * as bulkPhotos from '../services/boutique/bulk-photos';
import * as reels from '../services/boutique/reels';
import * as btqPos from '../services/boutique/pos';
import * as btqCredit from '../services/boutique/credit';
import * as fabricWords from '../services/fabric-details';

/**
 * The boutique (CRM-B) on ScaleEzy Inventory: its items and their stock, nothing else (PLAN-boutique-sync.md §0).
 * Mounted at /api/v1/internal/boutique, behind verifyServiceToken and the per-service limit.
 *
 * The pass: an RS256 token signed with the boutique service's own key (registered in TRUSTED_SERVICES_KEYS), with
 *   scope       ["modules:boutique"]
 *   tenant      the boutique account it speaks for (CRM-B schema name)
 *   onBehalfOf  { userId, name, can }  the boutique person and what the boutique lets them do:
 *               products:write  add, change, archive items stock:write      receive, count, damage, sell, move
 *               products:delete delete items for good (17 Nov 2026)
 *               stitching:issue hold, cut and use cloth for orders, record waste and unused returns
 *               offers:write    make, change, switch on and off the shop's offers (20 Nov 2026)
 *               reels:write     make, change, switch on and off, delete reel links (20 Nov 2026)
 *               settings:write  change the shop's settings: details, GST, points, returns, payment keys (owner)
 *               orders:write    cancel, refund and pack online orders (20 Nov 2026)
 *               payments:take   ask for a payment for boutique work (Razorpay checkout or UPI QR); payments:refund to refund
 *   exp         at most 15 minutes after iat
 * The shop is found from the tenant (boutique_links); a pass can never name its own shop.
 *
 * Every change carries a request id (Idempotency-Key header, or requestId in the body). The same id again gets the
 * first answer and changes nothing.
 */
const router = Router();
const KNOWN_CAN = ['products:write', 'products:delete', 'stock:write', 'stitching:issue', 'stock:transfer', 'suppliers:write', 'reports:view', 'customers:write', 'offers:write', 'reels:write', 'settings:write', 'orders:write', 'payments:take', 'payments:refund'];
type Pass = { id: string; scopes: string[]; tenant?: string; clientId?: string; issuedAt?: number; expiresAt?: number; onBehalfOf?: { userId: string; name?: string; can?: string[] } };
/** What the service check and the boutique check put on the request (no `any`). */
type BoutiqueRequest = Request & { service?: Pass; boutiqueActor?: Actor };
const pass = (req: Request) => (req as BoutiqueRequest).service as Pass;
// `more`: what a refusal can add for a program to act on (a delete's `code`, `blockers`, `canForce`).
const fail = (res: Response, status: number, message: string, more?: Record<string, unknown>) => res.status(status).json({ success: false, message, ...(more ?? {}) });
const actorOf = (req: Request) => (req as BoutiqueRequest).boutiqueActor as Actor;
const requestIdOf = (req: Request) => req.get('Idempotency-Key') ?? req.body?.requestId;

router.use((req, res, next) => {
  const p = pass(req);
  if (!p?.scopes?.includes('modules:boutique')) return fail(res, 403, 'This service may not do that (needs modules:boutique).');
  if (typeof p.tenant !== 'string' || !p.tenant) return fail(res, 401, 'The pass must name the boutique account (tenant).');
  if (!p.expiresAt || !p.issuedAt || p.expiresAt - p.issuedAt > 15 * 60) return fail(res, 401, 'The pass must run out within 15 minutes of being signed (iat and exp).');
  const who = p.onBehalfOf;
  if (!who?.userId || typeof who.name !== 'string' || !who.name.trim()) return fail(res, 401, 'Say who this is: onBehalfOf needs userId and name.');
  if (!Array.isArray(who.can) || who.can.some(c => typeof c !== 'string')) return fail(res, 401, 'onBehalfOf.can must list what this person may do.');
  next();
});

/**
 * Each boutique its own share (16 Nov): every CRM-B boutique comes through one service, so one busy boutique (a
 * first import, a stuck loop) must not use up the others' calls. Per tenant, per minute.
 */
export const BOUTIQUE_PER_MINUTE = Number(process.env.BOUTIQUE_TENANT_RATE_LIMIT_MAX) > 0 ? Number(process.env.BOUTIQUE_TENANT_RATE_LIMIT_MAX) : 1500;
router.use(rateLimit({
  windowMs: 60 * 1000,
  max: BOUTIQUE_PER_MINUTE,
  keyGenerator: (req) => `boutique-tenant:${String(pass(req).tenant).trim().toLowerCase()}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests from this boutique in one minute. Wait a few seconds and send it again with the same request id.' }
}));

/**
 * Is ScaleEzy Inventory up, right now? For CRM-B to check before an order screen that needs us (and for a status
 * page). Needs a valid pass but no linked shop. Answers 200 with the database reached, or 503.
 */
router.get('/status', async (_req, res) => {
  const started = Date.now();
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ success: true, data: { up: true, database: 'connected', answeredInMs: Date.now() - started, time: new Date().toISOString(), build: process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? null, perMinuteLimit: BOUTIQUE_PER_MINUTE } });
  } catch {
    res.status(503).json({ success: false, message: 'ScaleEzy Inventory cannot reach its database just now. Try again in a minute.' });
  }
});

/** Link this boutique account to a shop (new boutique-only shop, or an existing one with the owner's code). */
router.post('/link', async (req, res) => {
  try {
    const p = pass(req);
    // Who may ask for which modules is checked before anything is made.
    (await import('../services/boutique/modules')).checkLinkAsk(p as any, req.body ?? {});
    const r = await boutique.link({ tenant: p.tenant, shopName: req.body?.shopName, linkCode: req.body?.linkCode });
    // One-switch onboarding (26 Nov 2026): the client is recorded with its modules; POS and CRM asked for are told.
    const mods = await (await import('../services/boutique/modules')).afterLink(p as any, r, req.body ?? {});
    res.status(r.linked === 'new' ? 201 : 200).json({ success: true, data: { ...r, ...mods } });
  } catch (e: any) { if (e?.statusCode) return fail(res, e.statusCode, e.message); return respondWithError(res, e, { status: 500 }); }
});

/*
 * A boutique-only client asks to join ScaleEzy Inventory (16 Nov). Before the "linked shop" gate: a client can ask
 * whether or not it was ever linked. The account comes from the pass, never the body; ScaleEzy accepts or declines in
 * the Platform Console.
 */
const joinFail = (res: Response, e: any) => (e instanceof join.JoinError
  ? fail(res, e.statusCode, e.message)
  : respondWithError(res, e, { status: 500 }));
// No longer asked (26 Nov 2026, the owner): a boutique's clients are the Boutique app's own, never ScaleEzy's
// Inventory clients; they use ScaleEzy underneath. POS and CRM are switched by the Boutique app itself (PUT /modules).
// Reading (GET) and withdrawing (DELETE) an old request still work.
router.post('/join-request', (_req, res) => {
  res.status(410).json({ success: false, code: 'USE_MODULES', message: 'Boutique clients do not join ScaleEzy Inventory: they stay yours and run on ScaleEzy already. Switch ScaleEzy POS or CRM for this boutique with PUT /modules.' });
});
void join.ask; // kept for the history it reads; nothing calls it now
router.get('/join-request', async (req, res) => {
  try { res.json({ success: true, data: await join.statusFor(pass(req).tenant) }); } catch (e) { joinFail(res, e); }
});
router.delete('/join-request', async (req, res) => {
  try { res.json({ success: true, data: await join.cancel(pass(req).tenant) }); } catch (e) { joinFail(res, e); }
});

/** Everything else: the linked shop, and the person. */
router.use(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const p = pass(req);
    const clientId = await boutique.linkedShop(p.tenant!);
    if (p.clientId && p.clientId !== clientId) return fail(res, 403, 'This pass is for another shop.');
    if (await platformAdminService.isClientSuspended(clientId)) return fail(res, 403, 'ScaleEzy has paused this shop. Contact ScaleEzy.');
    (req as BoutiqueRequest).boutiqueActor = { clientId, name: p.onBehalfOf!.name!.trim().slice(0, 80), can: p.onBehalfOf!.can!.filter(c => KNOWN_CAN.includes(c)) } satisfies Actor;
    next();
  } catch (e: any) { if (e?.statusCode) return fail(res, e.statusCode, e.message); return respondWithError(res, e, { status: 500 }); }
});

const read = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
  try { res.json({ success: true, data: await fn(req) }); }
  catch (e: any) { if (e?.statusCode) return fail(res, e.statusCode, e.message); return respondWithError(res, e, { status: 500 }); }
};
const write = (fn: (tx: boutique.Db, actor: Actor, req: Request) => Promise<{ status: number; answer: unknown }>) => async (req: Request, res: Response) => {
  try {
    const a = actorOf(req);
    const r = await boutique.once(a.clientId, requestIdOf(req), tx => fn(tx, a, req), boutique.fingerprintOf(req.method, req.path, req.body));
    res.status(r.status).set('Idempotent-Replay', r.repeat ? 'true' : 'false').json(r.answer);
  } catch (e: any) { if (e?.statusCode) return fail(res, e.statusCode, e.message, e.details); return respondWithError(res, e, { status: 500 }); }
};

// ── reading ──────────────────────────────────────────────────────────────────────────────────────
router.get('/stores', read(req => extra.listStores(actorOf(req), req.query as any)));
router.get('/stores/:id/items', read(req => extra.itemsAt(actorOf(req), String(req.params.id), req.query as any)));
router.get('/items', read(req => boutique.listItems(actorOf(req), req.query as any)));
// Fixed paths before /items/:itemCode, so they are not read as item codes.
router.get('/items/next-code', read(req => extra.nextCode(actorOf(req), req.query.prefix)));
router.get('/items/groups', read(req => extra.itemGroups(actorOf(req))));
// What the shop changed in ScaleEzy on the boutique's items (27 Nov 2026): both sides may change them.
router.get('/items/changed', read(req => extra.itemsChanged(actorOf(req), req.query as any)));
router.post('/items/lookup', read(req => extra.lookupItems(actorOf(req), req.body?.itemCodes)));
router.get('/alerts', read(req => extra.alerts(actorOf(req))));
router.get('/movements', read(req => extra.listMovements(actorOf(req), req.query as any)));
router.get('/changes', read(req => extra.changes(actorOf(req), req.query as any)));
router.post('/availability', read(req => extra.availability(actorOf(req), req.body ?? {})));
router.post('/photos', read(req => extra.photoUploads(actorOf(req), req.body ?? {})));
// Barcodes and labels (20 Nov 2026): what a scanner read -> the item; every item without a barcode gets one; a
// sheet of 50 x 25 mm labels as a PDF for the label printer.
router.get('/items/scan', read(req => barcodes.scan(actorOf(req), req.query.code)));
router.post('/items/barcodes/fill', write((tx, a) => barcodes.fillMissing(tx, a)));
// The exact total of a counter bill before it is made: offers, GST, round-off (nothing saved; the bill is POS's).
router.post('/price-check', read(req => priceCheck(actorOf(req), req.body ?? {})));
router.post('/labels', async (req, res) => {
  try {
    const pdf = await labelsFor(actorOf(req), req.body ?? {});
    res.status(200).set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="labels.pdf"', 'Cache-Control': 'no-store' }).send(pdf);
  } catch (e: any) { if (e?.statusCode) return fail(res, e.statusCode, e.message); return respondWithError(res, e, { status: 500 }); }
});
// ── fabric placements: what a fabric can be used for (2 Dec 2026, moved from CRM-B; services/fabric-uses) ───────
// Garment + section + slot from the shared list (GET /placements/options). Kept per item (colour) by its id: a new
// item code or an archived colour keeps them; erasing the item erases them. Writes only for a shop that sells fabrics.
// Every item row of GET /items carries its `placements` too (CRM-B's fabric picker), and ?hasPlacements=1 filters.
const fabricItem = async (clientId: string, itemCode: string, tx: any = prisma) => {
  // The boutique's own code first (a live item, not one deleted and kept for its records), then our colour code.
  const v = await tx.productVariant.findFirst({ where: { clientId, boutiqueRef: itemCode, boutiqueDeletedAt: null }, select: { id: true } })
    ?? await tx.productVariant.findFirst({ where: { clientId, variantCode: itemCode, boutiqueDeletedAt: null }, select: { id: true } });
  if (!v) throw Object.assign(new Error(`No item ${itemCode} in this shop.`), { statusCode: 404 });
  return v.id as string;
};
const mayPlace = (a: Actor) => { if (!a.can.includes('products:write')) throw Object.assign(new Error('This person may not change items (needs products:write).'), { statusCode: 403 }); };
const ok = (data: unknown, status = 200) => ({ status, answer: { success: true, data } });
const code = (req: any) => String(req.params.itemCode);
router.get('/placements/options', read(async () => fabricUses.options()));
// The kind types (a Border is Temple, Korvai...) and a fabric's details (material, weave, zari...), for pickers (16 Dec 2026).
router.get('/fabric-details/options', read(async req => fabricWords.options(actorOf(req).clientId, ['1', 'true'].includes(String(req.query.all)))));
// The shop's own words (16 Dec 2026): add one, rename one or switch it off / on (hidden), remove one of its own.
// A ready-made word is never removed, only switched off. { list: 'border' | ... | 'kindType', kind?: 'BORDER', ... }
const wordsMay = (a: Actor) => { if (!a.can.includes('products:write')) throw Object.assign(new Error('This person may not change the shop\'s lists.'), { statusCode: 403 }); };
const wordsDo = (fn: (tx: boutique.Db, a: Actor, req: Request) => Promise<unknown>, status = 200) => write(async (tx, a, req) => {
  wordsMay(a);
  try { return ok(await fn(tx, a, req), status); }
  catch (e) { if (e instanceof fabricWords.WordError) throw Object.assign(new Error(e.message), { statusCode: e.statusCode }); throw e; }
});
router.post('/fabric-details/words', wordsDo((tx, a, req) => fabricWords.addWord(tx, a.clientId, req.body ?? {}), 201));
router.patch('/fabric-details/words', wordsDo((tx, a, req) => fabricWords.changeWord(tx, a.clientId, req.body ?? {})));
router.delete('/fabric-details/words', wordsDo((tx, a, req) => fabricWords.removeWord(tx, a.clientId, req.body ?? {})));
router.get('/items/:itemCode/placements', read(async req => {
  const a = actorOf(req);
  return fabricUses.forItem(prisma, a.clientId, await fabricItem(a.clientId, code(req)));
}));
router.post('/items/:itemCode/placements', write(async (tx, a, req) => {
  mayPlace(a); return ok(await fabricUses.addToItem(tx, a.clientId, await fabricItem(a.clientId, code(req), tx), req.body?.placements, a.name), 201);
}));
router.put('/items/:itemCode/placements', write(async (tx, a, req) => {
  mayPlace(a); return ok(await fabricUses.replaceItem(tx, a.clientId, await fabricItem(a.clientId, code(req), tx), req.body?.placements, a.name));
}));
router.patch('/items/:itemCode/placements/:placementId', write(async (tx, a, req) => {
  mayPlace(a); return ok(await fabricUses.updateOne(tx, a.clientId, await fabricItem(a.clientId, code(req), tx), String(req.params.placementId), req.body ?? {}));
}));
router.delete('/items/:itemCode/placements/:placementId', write(async (tx, a, req) => {
  mayPlace(a); return ok(await fabricUses.removeOne(tx, a.clientId, await fabricItem(a.clientId, code(req), tx), String(req.params.placementId)));
}));
router.delete('/items/:itemCode/placements', write(async (tx, a, req) => {
  mayPlace(a); return ok(await fabricUses.removeAll(tx, a.clientId, await fabricItem(a.clientId, code(req), tx)));
}));

router.get('/items/:itemCode', read(async req => {
  const r = await boutique.listItems(actorOf(req), { itemCode: req.params.itemCode, limit: 1 });
  if (!r.items.length) throw Object.assign(new Error(`No item ${req.params.itemCode} in this shop.`), { statusCode: 404 });
  return r.items[0];
}));
router.get('/items/:itemCode/history', read(req => boutique.history(actorOf(req), String(req.params.itemCode), Number(req.query.limit) || 50)));

router.post('/stores', write((tx, a, req) => boutique.addStore(tx, a, req.body ?? {})));
router.put('/stores/:id', write((tx, a, req) => extra.updateStore(tx, a, String(req.params.id), req.body ?? {})));
router.delete('/stores/:id', write((tx, a, req) => extra.removeStore(tx, a, String(req.params.id))));

// ── items ────────────────────────────────────────────────────────────────────────────────────────
// Photos from our own storage are checked first (this shop's, uploaded, at most 10 MB), outside the transaction.
router.put('/items/:itemCode', async (req, res, next) => {
  try { await extra.checkOwnPhotos(actorOf(req).clientId, req.body?.imageUrls); next(); }
  catch (e: any) { if (e?.statusCode) return fail(res, e.statusCode, e.message); return respondWithError(res, e, { status: 500 }); }
}, write((tx, a, req) => withOpening(tx, a, { ...(req.body ?? {}), itemCode: req.params.itemCode })));
/*
 * Delete and archive (17 Nov 2026). DELETE used to archive; the boutique asked for a real delete, so it deletes now
 * (products:delete) and archiving has its own calls. `force` may come in the address (?force=true: many HTTP
 * libraries send no body with DELETE) or in the body.
 */
const forced = (req: Request) => ['true', '1'].includes(String(req.query.force ?? '').toLowerCase()) || req.body?.force === true;
router.post('/items/delete', write((tx, a, req) => removal.deleteItems(tx, a, req.body ?? {})));
router.post('/items/archive', write((tx, a, req) => removal.archiveItems(tx, a, req.body ?? {})));
router.post('/items/:itemCode/archive', write((tx, a, req) => boutique.archiveItem(tx, a, String(req.params.itemCode))));
router.post('/items/:itemCode/restore', write((tx, a, req) => removal.restoreItem(tx, a, String(req.params.itemCode))));
router.delete('/items/:itemCode', write((tx, a, req) => removal.deleteItem(tx, a, String(req.params.itemCode), { force: forced(req) })));

/**
 * Many items at once (a first load, up to 200). Each row lands or is refused on its own; a row's id is the
 * request id plus its place, so sending the same batch again changes nothing.
 */
router.post('/items/import', async (req, res) => {
  try {
    const a = actorOf(req);
    const base = String(requestIdOf(req) ?? '');
    if (!/^[A-Za-z0-9._:-]{8,90}$/.test(base)) return fail(res, 400, 'Give the import a request id (8 to 90 letters, numbers, dots, dashes or colons).');
    const items = Array.isArray(req.body?.items) ? req.body.items : null;
    if (!items || !items.length || items.length > 200) return fail(res, 400, 'Send 1 to 200 items as "items".');
    const results: { row: number; itemCode: unknown; ok: boolean; message?: string }[] = [];
    for (let i = 0; i < items.length; i++) {
      const row = items[i] && typeof items[i] === 'object' ? { ...items[i], itemCode: String(items[i].itemCode ?? '').trim() } : {};
      try {
        await extra.checkOwnPhotos(a.clientId, row.imageUrls);
        const r = await boutique.once(a.clientId, `${base}:${i}`, tx => withOpening(tx, a, row), boutique.fingerprintOf('POST', '/items/import#row', row));
        results.push({ row: i + 1, itemCode: row.itemCode, ok: (r.answer as any)?.success === true });
      } catch (e: any) {
        // A refusal says why; anything else is still only this row's failure -- the rest of the batch goes on.
        if (!e?.statusCode) console.error('[boutique import] row failed', e);
        results.push({ row: i + 1, itemCode: row.itemCode, ok: false, message: e?.statusCode ? e.message : 'This row could not be saved just now. Send it again.' });
      }
    }
    res.json({ success: true, data: { added: results.filter(r => r.ok).length, refused: results.filter(r => !r.ok).length, results } });
  } catch (e: any) { if (e?.statusCode) return fail(res, e.statusCode, e.message); return respondWithError(res, e, { status: 500 }); }
});

/**
 * An item, and for a NEW item its opening stock (openingStock: [{ quantity, locationId? }]) in the same step, so an
 * item never exists without the stock it was created with. For an item that already exists the opening stock is
 * not added again (a second import of the same list) and the answer says so.
 */
async function withOpening(tx: boutique.Db, a: Actor, rowIn: any) {
  // The code as it is kept: " ABC-1" and "ABC-1" are one item, for the supplier and the opening stock too.
  const row = { ...(rowIn ?? {}), itemCode: String(rowIn?.itemCode ?? '').trim() };
  const r = await boutique.upsertItem(tx, a, row);
  // supplierId: the item's supplier (null clears it); left out keeps it.
  if (row?.supplierId !== undefined) await buying.setItemSupplier(tx, a, String(row.itemCode), row.supplierId);
  const opening = row?.openingStock;
  if (opening == null) return r;
  if (!Array.isArray(opening) || opening.length > 20) throw Object.assign(new Error('openingStock is a list of up to 20 { quantity, locationId }.'), { statusCode: 400 });
  if (r.status !== 201) return { ...r, answer: { ...(r.answer as any), data: { ...(r.answer as any).data, openingStock: 'not added: the item already existed' } } };
  // A line of 0 (nothing there yet) is simply nothing to add, not a refusal of the item.
  for (const o of opening) if (Number(o?.quantity) !== 0) await boutique.move(tx, a, { itemCode: row.itemCode, kind: 'OPENING_STOCK', quantity: o?.quantity, locationId: o?.locationId });
  // Read inside this transaction: the stock just added is not committed yet.
  const v = await tx.productVariant.findFirst({ where: { clientId: a.clientId, boutiqueRef: String(row.itemCode) }, include: { product: { select: { soldBy: true } } } });
  const sum = await tx.inventoryStock.aggregate({ where: { variantId: v!.id }, _sum: { quantity: true } });
  return { ...r, answer: { ...(r.answer as any), data: { ...(r.answer as any).data, stock: (sum._sum.quantity ?? 0) / factorOf(v!.product.soldBy as any) } } };
}

// ── stock ────────────────────────────────────────────────────────────────────────────────────────
router.post('/movements', write((tx, a, req) => boutique.move(tx, a, req.body ?? {})));
router.post('/counts', write((tx, a, req) => boutique.count(tx, a, req.body ?? {})));
router.post('/transfers', write((tx, a, req) => boutique.transfer(tx, a, req.body ?? {})));

// ── cloth held for a stitching order ─────────────────────────────────────────────────────────────
router.post('/holds', write((tx, a, req) => boutique.reserve(tx, a, req.body ?? {})));
router.post('/holds/order', write((tx, a, req) => extra.holdOrder(tx, a, req.body ?? {})));
router.post('/holds/release-order', write((tx, a, req) => extra.releaseOrder(tx, a, req.body ?? {})));
router.post('/holds/:id/release', write((tx, a, req) => boutique.release(tx, a, { reservationId: req.params.id, quantity: req.body?.quantity })));
router.post('/holds/:id/issue', write((tx, a, req) => boutique.issueHeld(tx, a, { reservationId: req.params.id, quantity: req.body?.quantity, releaseRest: req.body?.releaseRest })));
router.get('/holds', read(async req => {
  const a = actorOf(req);
  const orderRef = req.query.orderRef ? String(req.query.orderRef) : undefined;
  const all = req.query.all === '1' || req.query.all === 'true';
  const limit = Math.min(500, Math.max(1, Number.parseInt(String(req.query.limit ?? '200'), 10) || 200));
  const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
  const rows = await prisma.boutiqueReservation.findMany({ where: { clientId: a.clientId, ...(orderRef ? { orderRef } : {}), ...(all ? {} : { status: 'ACTIVE' }) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit });
  const variants = await prisma.productVariant.findMany({ where: { id: { in: rows.map(r => r.variantId) } }, include: { product: { select: { soldBy: true, title: true } } } });
  const byId = new Map(variants.map(v => [v.id, v]));
  return rows.map(r => { const v = byId.get(r.variantId); const f = factorOf((v?.product.soldBy ?? 'PIECE') as any); return { reservationId: r.id, itemCode: boutique.codeOf(v?.boutiqueRef), ...(boutique.wasDeleted(v?.boutiqueRef) ? { itemDeleted: true } : {}), name: v?.product.title, orderRef: r.orderRef, quantity: r.quantity / f, status: r.status, by: r.actorName, at: r.createdAt }; });
}));

// ── suppliers and purchase orders (CRM-B checklist section 4) ─────────────────────────────────────
// ── customers (17 Nov 2026): the boutique's people on ScaleEzy's one customer list (no measurements: CRM-B's alone) ──
// Before /customers/:id so "removed" and "bulk" are never read as ids.
router.get('/customers/removed', read(req => customers.removedSince(actorOf(req), req.query as any)));
router.post('/customers/bulk', write((tx, a, req) => customers.linkMany(tx, a, req.body ?? {})));
router.post('/customers', write((tx, a, req) => customers.link(tx, a, req.body ?? {})));
router.get('/customers/:boutiqueCustomerId', read(req => customers.getOne(actorOf(req), req.params.boutiqueCustomerId)));
router.delete('/customers/:boutiqueCustomerId', write((tx, a, req) => customers.unlink(tx, a, req.params.boutiqueCustomerId)));

router.get('/suppliers', read(req => buying.listSuppliers(actorOf(req), req.query as any)));
router.get('/suppliers/performance', read(req => {
  const a = actorOf(req);
  if (!a.can.includes('suppliers:write') && !a.can.includes('reports:view')) throw Object.assign(new Error('This person may not see supplier performance.'), { statusCode: 403 });
  return buying.supplierPerformance(a, req.query.supplierId ? String(req.query.supplierId) : undefined);
}));
router.post('/suppliers', write((tx, a, req) => buying.addSupplier(tx, a, req.body ?? {})));
router.put('/suppliers/:id', write((tx, a, req) => buying.changeSupplier(tx, a, String(req.params.id), req.body ?? {})));

// ── suppliers on credit: sale or return (PLAN-supplier-credit.md, 30 Nov 2026) ─────────────────────────────
// The same service Inventory's screens use (services/supplier-credit). Reads: any pass; writes: suppliers:write.
const cid = (req: Request) => String(req.params.id);
router.get('/credit-deliveries', read(req => btqCredit.list(actorOf(req), req.query)));
router.get('/credit-deliveries/summary', read(req => btqCredit.summary(actorOf(req))));
router.get('/credit-deliveries/changes', read(req => btqCredit.changes(actorOf(req), req.query)));
router.post('/credit-deliveries', write(async (tx, a, req) => btqCredit.answer(tx, a, await btqCredit.receive(tx, a, req.body ?? {}))));
router.get('/credit-deliveries/:id', read(req => btqCredit.one(actorOf(req), cid(req))));
router.get('/credit-deliveries/:id/sales', read(req => btqCredit.sales(actorOf(req), cid(req))));
router.get('/credit-deliveries/:id/statement', read(req => btqCredit.statement(actorOf(req), cid(req))));
router.post('/credit-deliveries/:id/lines', write(async (tx, a, req) => btqCredit.answer(tx, a, await btqCredit.addLines(tx, a, cid(req), req.body ?? {}))));
router.post('/credit-deliveries/:id/extend', write(async (tx, a, req) => btqCredit.answer(tx, a, await btqCredit.extend(tx, a, cid(req), req.body ?? {}))));
router.post('/credit-deliveries/:id/lost', write(async (tx, a, req) => btqCredit.answer(tx, a, await btqCredit.lost(tx, a, cid(req), req.body ?? {}))));
router.post('/credit-deliveries/:id/payments', write(async (tx, a, req) => btqCredit.answer(tx, a, await btqCredit.pay(tx, a, cid(req), req.body ?? {}))));
router.post('/credit-deliveries/:id/settle', write(async (tx, a, req) => btqCredit.answer(tx, a, await btqCredit.settle(tx, a, cid(req), req.body ?? {}))));
router.post('/credit-deliveries/:id/cancel', write(async (tx, a, req) => btqCredit.answer(tx, a, await btqCredit.cancel(tx, a, cid(req), req.body ?? {}))));
router.get('/suppliers/:id/credit', read(req => btqCredit.supplier(actorOf(req), cid(req))));
router.get('/customers/:id/credit-purchases', read(req => btqCredit.customerPurchases(actorOf(req), cid(req))));
router.get('/purchase-orders', read(req => buying.listOrders(actorOf(req), req.query as any)));
router.get('/purchase-orders/:id', read(req => buying.getOrder(actorOf(req), String(req.params.id))));
/**
 * Purchase orders run on the shop's own purchase-order code, which keeps its own transactions; the request ledger
 * (once) still holds the id, so a retry gets the first answer and makes no second order or receipt.
 */
const viaLedger = (fn: (a: Actor, req: Request, key: string) => Promise<unknown>, status = 200) => async (req: Request, res: Response) => {
  try {
    const a = actorOf(req);
    const key = String(requestIdOf(req) ?? '');
    const r = await boutique.onceOutside(a.clientId, key, boutique.fingerprintOf(req.method, req.path, req.body), async () => ({ status, answer: { success: true, data: await fn(a, req, key) } }));
    res.status(r.status).set('Idempotent-Replay', r.repeat ? 'true' : 'false').json(r.answer);
  } catch (e: any) { if (e?.statusCode) return fail(res, e.statusCode, e.message); return respondWithError(res, e, { status: 500 }); }
};
router.post('/purchase-orders', viaLedger((a, req) => buying.createOrder(a, req.body ?? {}), 201));
router.put('/purchase-orders/:id', viaLedger((a, req) => buying.changeOrder(a, String(req.params.id), req.body ?? {})));
router.post('/purchase-orders/:id/receive', viaLedger((a, req, key) => buying.receiveOrder(a, String(req.params.id), req.body ?? {}, key)));
// ── offers and shop settings (20 Nov 2026, PLAN-boutique-backend.md part 3) ─────────────────────────────
// The same offer engine and settings as Inventory's screens. Offers: offers:write to change. Settings: settings:write.
router.get('/offers', read(req => boutiqueOffers.list(actorOf(req), req.query as any)));
router.get('/offers/choices', read(req => boutiqueOffers.choices(actorOf(req))));
router.get('/offers/find', read(req => boutiqueOffers.find(actorOf(req), req.query as any)));
router.get('/offers/:id', read(req => boutiqueOffers.getOne(actorOf(req), String(req.params.id))));
router.post('/offers/:id/copy', viaLedger((a, req) => boutiqueOffers.copy(a, String(req.params.id)), 201));
// The offer on the shop's Shopify store (as Inventory's offer screen): see, put on, take off, push ours again, accept theirs.
router.get('/offers/:id/shopify', read(req => boutiqueOffers.shopify(actorOf(req), String(req.params.id))));
router.post('/offers/:id/shopify', viaLedger((a, req) => boutiqueOffers.shopifyOn(a, String(req.params.id))));
router.delete('/offers/:id/shopify', viaLedger((a, req) => boutiqueOffers.shopifyOff(a, String(req.params.id))));
router.post('/offers/:id/shopify/push', viaLedger((a, req) => boutiqueOffers.shopifyPush(a, String(req.params.id))));
router.post('/offers/:id/shopify/accept', viaLedger((a, req) => boutiqueOffers.shopifyAccept(a, String(req.params.id))));
router.get('/offers/:id/codes', read(req => boutiqueOffers.listCodes(actorOf(req), String(req.params.id), req.query as any)));
router.post('/offers', viaLedger((a, req) => boutiqueOffers.create(a, req.body ?? {}), 201));
router.put('/offers/:id', viaLedger((a, req) => boutiqueOffers.change(a, String(req.params.id), req.body ?? {})));
router.post('/offers/:id/status', viaLedger((a, req) => boutiqueOffers.setStatus(a, String(req.params.id), req.body?.status)));
router.post('/offers/:id/codes', viaLedger((a, req) => boutiqueOffers.makeCodes(a, String(req.params.id), req.body ?? {}), 201));
const apiBase = (req: Request) => (process.env.PUBLIC_API_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
router.get('/settings', read(req => shopSettings.read(actorOf(req), apiBase(req))));
router.put('/settings/shop', viaLedger((a, req) => shopSettings.saveShop(a, req.body ?? {})));
router.put('/settings/what-you-sell', viaLedger((a, req) => shopSettings.saveSells(a, req.body ?? {})));
router.put('/settings/points', viaLedger((a, req) => shopSettings.savePoints(a, req.body ?? {})));
// Gift vouchers and the logo (25 Nov 2026): a boutique-run shop has no Inventory login to set them in. settings:write.
router.get('/settings/vouchers', read(req => shopSettings.vouchersView(actorOf(req).clientId)));
router.put('/settings/vouchers', viaLedger((a, req) => shopSettings.saveVouchers(a, req.body ?? {})));
router.post('/settings/logo/upload-url', viaLedger((a, req) => shopSettings.logoUploadUrl(a, req.body ?? {})));
router.put('/settings/logo', viaLedger((a, req) => shopSettings.saveLogo(a, req.body ?? {})));
router.delete('/settings/logo', viaLedger((a) => shopSettings.removeLogo(a)));
// The POS switch (25 Nov 2026): POS on or off for the boutique's shop, through Inventory (settings:write).
// One-switch onboarding (26 Nov 2026): the shop's modules and how each is connected; switch POS or CRM (settings:write).
router.get('/modules', read(req => btqModules.view(actorOf(req))));
router.put('/modules', viaLedger((a, req) => btqModules.change(a, req.body ?? {})));
router.get('/settings/pos', read(req => btqPos.state(actorOf(req))));
router.put('/settings/pos', viaLedger((a, req) => btqPos.set(a, req.body ?? {})));
router.post('/settings/pos/owner-link', viaLedger((a, req) => btqPos.ownerLink(a, req.body ?? {})));
// Reel links (20 Nov 2026, #17): one link per Instagram reel with only the pieces it shows. reels:write to change.
router.get('/reel-links/overview', read(req => reels.overview(actorOf(req))));
router.get('/reel-links', read(req => reels.list(actorOf(req))));
router.get('/reel-links/:id', read(req => reels.getOne(actorOf(req), String(req.params.id))));
router.post('/reel-links', viaLedger((a, req) => reels.create(a, req.body ?? {}), 201));
router.put('/reel-links/:id', viaLedger((a, req) => reels.change(a, String(req.params.id), req.body ?? {})));
router.post('/reel-links/:id/on', viaLedger((a, req) => reels.setOn(a, String(req.params.id), true)));
router.post('/reel-links/:id/off', viaLedger((a, req) => reels.setOn(a, String(req.params.id), false)));
router.delete('/reel-links/:id', viaLedger((a, req) => reels.remove(a, String(req.params.id))));
router.put('/settings/offers',viaLedger((a, req) => shopSettings.saveOffers(a, req.body ?? {})));
router.put('/settings/returns', viaLedger((a, req) => shopSettings.saveReturns(a, req.body ?? {})));
router.put('/settings/payments', viaLedger((a, req) => shopSettings.savePayments(a, req.body ?? {}, apiBase(req))));
router.post('/settings/payments/check', viaLedger((a, req) => shopSettings.checkPayments(a, apiBase(req))));
router.delete('/settings/payments', viaLedger((a, req) => shopSettings.removePayments(a, apiBase(req))));
// Pay by UPI in the boutique's online shop (30 Nov 2026): the same code as Inventory's Payments settings and Orders panel.
router.get('/settings/upi', read(req => boutiqueUpi.settings(actorOf(req))));
router.put('/settings/upi', viaLedger((a, req) => boutiqueUpi.saveSettings(a, req.body ?? {})));
router.get('/upi-payments', read(req => boutiqueUpi.list(actorOf(req), req.query as any)));
router.post('/upi-payments/:id/received', viaLedger((a, req) => boutiqueUpi.received(a, String(req.params.id))));
router.post('/upi-payments/:id/not-received', viaLedger((a, req) => boutiqueUpi.notReceived(a, String(req.params.id))));
// ── the online shop and its orders (20 Nov 2026, PLAN-shop-api.md): the app's shop runs on Shop API v1 ──────
router.get('/online-shop', read(req => boutiqueOrders.whichShop(actorOf(req))));
router.get('/orders', read(req => boutiqueOrders.list(actorOf(req), req.query as any)));
router.get('/orders/:orderNumber', read(req => boutiqueOrders.getOne(actorOf(req), String(req.params.orderNumber))));
router.post('/orders/:orderNumber/cancel', viaLedger((a, req) => boutiqueOrders.cancel(a, String(req.params.orderNumber))));
router.post('/orders/:orderNumber/refund', viaLedger((a, req, key) => boutiqueOrders.refund(a, String(req.params.orderNumber), req.body ?? {}, key)));
router.post('/orders/:orderNumber/pack', viaLedger((a, req) => boutiqueOrders.pack(a, String(req.params.orderNumber), req.body ?? {})));
// ── buying in full (20 Nov 2026, PLAN-boutique-backend.md part 5): the same services as Inventory's Buying screens ──
router.get('/suppliers/:id/items', read(req => buyMore.supplierItems(actorOf(req), String(req.params.id), req.query.search)));
router.get('/items/:itemCode/suppliers', read(req => buyMore.itemSuppliers(actorOf(req), String(req.params.itemCode))));
router.post('/supplier-items', viaLedger((a, req) => buyMore.linkSupplierItem(a, req.body ?? {}), 201));
router.post('/supplier-items/:id/preferred', viaLedger((a, req) => buyMore.setPreferred(a, String(req.params.id))));
router.delete('/supplier-items/:id', viaLedger((a, req) => buyMore.unlinkSupplierItem(a, String(req.params.id))));
router.delete('/suppliers/:id', viaLedger((a, req) => buyMore.removeSupplier(a, String(req.params.id))));
router.get('/reorder', read(req => buyMore.reorderSuggestions(actorOf(req), req.query.storeId)));
router.post('/reorder/draft-orders', viaLedger((a, req) => buyMore.reorderDrafts(a, req.body ?? {}), 201));
router.post('/purchase-orders/:id/status', viaLedger((a, req) => buyMore.orderStatus(a, String(req.params.id), req.body?.status)));
router.put('/purchase-orders/:id/deliver-to', viaLedger((a, req) => buyMore.deliverTo(a, String(req.params.id), req.body?.storeId)));
router.post('/purchase-orders/:id/email', viaLedger((a, req) => buyMore.emailOrder(a, String(req.params.id))));
// ── more retail services (20 Nov 2026, PLAN-boutique-backend.md part 6) ─────────────────────────────────────
router.get('/reports/sales', read(req => retailMore.sales(actorOf(req), req.query as any)));
router.get('/reports/stock-value', read(req => retailMore.stockValue(actorOf(req))));
router.get('/reports/stock-on-hand', read(req => retailMore.stockOnHand(actorOf(req), req.query as any)));
router.get('/reports/running-low', read(req => retailMore.runningLow(actorOf(req), req.query as any)));
router.get('/websites', read(req => retailMore.websites(actorOf(req))));
router.post('/websites', viaLedger((a, req) => retailMore.addWebsite(a, req.body ?? {}), 201));
router.delete('/websites/:id', viaLedger((a, req) => retailMore.removeWebsite(a, String(req.params.id))));
router.get('/shopify', read(req => retailMore.shopifyStatus(actorOf(req))));
router.post('/shopify/connect-link', viaLedger((a, req) => retailMore.shopifyConnectLink(a, req.body ?? {})));
router.get('/settings/daybook-whatsapp', read(req => retailMore.dayBookSending(actorOf(req))));
router.put('/settings/daybook-whatsapp', viaLedger((a, req) => retailMore.saveDayBookSending(a, req.body ?? {})));
// ── boutique payments (20 Nov 2026): money for boutique work through the shop's own Razorpay ─────────────────────
router.post('/payments', viaLedger((a, req) => btqPay.ask(a, req.body ?? {}), 201));
router.get('/payments', read(req => btqPay.list(actorOf(req), req.query as any)));
router.get('/payments/:id', read(req => btqPay.getOne(actorOf(req), String(req.params.id))));
router.post('/payments/:id/check', read(req => btqPay.check(actorOf(req), String(req.params.id))));
router.post('/payments/:id/cancel', viaLedger((a, req) => btqPay.cancel(a, String(req.params.id))));
router.post('/payments/:id/refund', viaLedger((a, req, key) => btqPay.refund(a, String(req.params.id), req.body ?? {}, key)));
// ── stock count sessions and returns of online orders (20 Nov 2026) ──────────────────────────────────────────
router.get('/stock-counts', read(req => cr.counts(actorOf(req))));
router.get('/stock-counts/:id', read(req => cr.count(actorOf(req), String(req.params.id))));
router.post('/stock-counts', viaLedger((a, req) => cr.newCount(a, req.body ?? {}), 201));
router.post('/stock-counts/:id/start', viaLedger((a, req) => cr.startCount(a, String(req.params.id))));
router.put('/stock-counts/:id/items', viaLedger((a, req) => cr.countItem(a, String(req.params.id), req.body ?? {})));
router.post('/stock-counts/:id/complete', viaLedger((a, req) => cr.completeCount(a, String(req.params.id))));
router.post('/stock-counts/:id/cancel', viaLedger((a, req) => cr.cancelCount(a, String(req.params.id))));
router.get('/returns', read(req => cr.returns(actorOf(req), req.query as any)));
router.get('/returns/:id', read(req => cr.getReturn(actorOf(req), String(req.params.id))));
router.post('/orders/:orderNumber/returns', viaLedger((a, req) => cr.askReturn(a, String(req.params.orderNumber), req.body ?? {}), 201));
router.post('/returns/:id/receive', viaLedger((a, req) => cr.receiveReturn(a, String(req.params.id))));
router.post('/returns/:id/inspect', viaLedger((a, req) => cr.inspectReturn(a, String(req.params.id), req.body ?? {})));
router.post('/returns/:id/complete', viaLedger((a, req) => cr.completeReturn(a, String(req.params.id))));
router.post('/returns/:id/reject', viaLedger((a, req) => cr.rejectReturn(a, String(req.params.id))));
// ── photos for many items at once (20 Nov 2026): match file names to items; a photo from a link ──────────────
router.post('/photos/match', read(req => bulkPhotos.match(actorOf(req), req.body ?? {})));
router.post('/photos/from-link', viaLedger((a, req) => bulkPhotos.fromLink(a, req.body ?? {})));
// ── reports (CRM-B checklist section 9): each needs reports:view ───────────────────────────────────
router.get('/reports/purchase-spend', read(req => { reports.mustReport(actorOf(req)); return buying.purchaseSpend(actorOf(req), req.query as any); }));
router.get('/reports/stock-summary', read(req => reports.stockSummary(actorOf(req), req.query as any)));
router.get('/reports/low-stock', read(req => reports.lowStock(actorOf(req))));
router.get('/reports/consumption', read(req => reports.consumption(actorOf(req), req.query as any)));
router.get('/reports/loss-rates', read(req => reports.lossRates(actorOf(req), req.query as any)));
router.get('/reports/cost-per-order', read(req => reports.costPerOrder(actorOf(req), req.query as any)));
router.get('/reports/order-usage', read(req => reports.orderUsage(actorOf(req), String(req.query.orderRef ?? ''))));
router.get('/reports/movement-summary', read(req => reports.movementSummary(actorOf(req), req.query as any)));
router.get('/reports/daybook', read(req => reports.daybook(actorOf(req), req.query as any)));
router.get('/reports/supplier-performance', read(req => { reports.mustReport(actorOf(req)); return buying.supplierPerformance(actorOf(req)); }));

// ── racks and shelves (CRM-B checklist section 3) ─────────────────────────────────────────────────
router.get('/stores/:id/spots', read(req => racks.tree(actorOf(req), String(req.params.id))));
router.get('/stores/:id/labels', read(req => racks.labels(actorOf(req), String(req.params.id), req.query.spotIds ? String(req.query.spotIds).split(',') : undefined)));
router.get('/stores/:id/not-shelved', read(req => racks.notShelved(actorOf(req), String(req.params.id), req.query.page)));
router.get('/stores/:id/count-queue', read(req => racks.countQueue(actorOf(req), String(req.params.id))));
router.get('/spots/scan', read(req => racks.scan(actorOf(req), req.query.code, req.query.locationId ? String(req.query.locationId) : undefined)));
router.get('/spots/:spotId', read(req => racks.onSpot(actorOf(req), String(req.params.spotId))));
router.get('/spots/:spotId/history', read(req => racks.spotHistory(actorOf(req), String(req.params.spotId))));
router.get('/where', read(req => racks.find(actorOf(req), req.query.search, req.query.locationId ? String(req.query.locationId) : undefined)));
router.get('/items/:itemCode/where', read(req => racks.whereIs(actorOf(req), String(req.params.itemCode), req.query.locationId ? String(req.query.locationId) : undefined)));
router.get('/shelf-problems', read(req => racks.problems(actorOf(req), req.query as any)));
// Shelf changes run on the shelves' own code and transactions; the request ledger still makes a retry land once.
router.post('/stores/:id/spots', viaLedger((a, req) => racks.addSpot(a, String(req.params.id), req.body ?? {}), 201));
router.post('/stores/:id/spots/bulk', viaLedger((a, req) => racks.addSpots(a, String(req.params.id), req.body ?? {})));
router.put('/spots/:spotId', viaLedger((a, req) => racks.changeSpot(a, String(req.params.spotId), req.body ?? {})));
router.delete('/spots/:spotId', viaLedger((a, req) => racks.removeSpot(a, String(req.params.spotId))));
router.post('/shelf-moves', viaLedger((a, req) => racks.moveOnShelves(a, req.body ?? {})));
router.post('/shelf-moves/whole-shelf', viaLedger((a, req) => racks.moveWholeShelf(a, req.body ?? {})));
router.post('/spots/:spotId/count', viaLedger((a, req) => racks.countShelf(a, String(req.params.spotId), req.body ?? {})));
router.post('/shelf-problems/:id/fix', viaLedger((a, req) => racks.fixProblem(a, String(req.params.id), req.body ?? {})));

export default router;
