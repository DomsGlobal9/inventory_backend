import * as phoneNotices from '../services/phone-notices';
import * as payLinks from '../services/pay-links';
import { Router, Request, Response, NextFunction } from 'express';
import { prisma } from '../lib/prisma';
import { loadIdentity } from '../lib/identityCache';
import { grants, holdsEverything } from '../config/permissions';
import { doorCheckins, AskedForSomeoneElse } from '../services/door-checkin';
import { customerCard } from '../services/customer-card';
import { customerGroups } from '../services/customer-groups';
import * as shopReviews from '../services/shop-reviews';
import { crmHandover } from '../services/crm-handover';
import { offersState, setOffersConsent, productPhotosOf } from '../services/campaigns';
import { productPhoto, mediaOfShop, templatesOfShop } from '../services/campaigns/media';
import { wishSettingsOf, pointsForCrm, setLevelRates, levelRatesOf, crmPoints } from '../services/loyalty/loyalty.service';
import * as crmExtras from '../services/crm-extras';
import { createPicks } from '../services/reel-links';
import { crmGroups } from '../services/crm-groups';
import * as crmReads from '../services/crm-reads';
import { pricesToday } from '../services/crm-reads/prices-today';
import * as crmRows from '../services/crm-reads/rows';
import * as crmFloor from '../services/crm-reads/floor';
import * as fittingRoom from '../services/fitting-room';
import { customerService } from '../services/customer.service';
import * as customerDelete from '../services/customer-delete';
import { pastPurchases } from '../services/past-purchases';
import { isAuditNoise } from '../services/audit-feed.service';
import { pruneAuditLogs } from '../services/security-log';
import { respondWithError } from '../utils/respondWithError';
import { badRequest } from '../utils/httpError';
import { crmShopOfTenant } from '../services/client-modules';
import { forCrm as bagForCrm } from '../services/online-shop/saved-bag';
import { customerSchema, customerUpdateSchema } from '../validations/customer.schema';

/**
 * What ScaleEzy CRM asks Inventory for one shop, mounted at /api/v1/internal/modules/crm (behind
 * verifyServiceToken and the per-service limit in internal-modules.routes). Every route needs the
 * modules:crm scope, and the shop must have CRM switched on.
 *
 * Inventory's own logic stays the one source: the suggestions are the Customer card's rules
 * (services/customer-card) and the groups are Settings → Customer groups (services/customer-groups),
 * called exactly as the app's routes call them -- same checks, same 409 while a live offer uses a group.
 *
 * Changes are made FOR a person: the service token carries clientId and onBehalfOf { userId }. That
 * person must be ACTIVE in this shop and hold the same permission the app asks for; the activity log
 * then names them, as if they had done it in Inventory.
 */
const router = Router();

type Service = { id: string; scopes: string[]; clientId?: string; onBehalfOf?: { userId: string } };
const service = (req: Request) => (req as any).service as Service;
const clientIdOf = (req: Request) => String(req.params.clientId);
const fail = (res: Response, status: number, message: string) => res.status(status).json({ success: false, message });

router.use((req, res, next) => service(req)?.scopes?.includes('modules:crm') ? next() : fail(res, 403, 'This service may not do that (needs modules:crm).'));

/**
 * Which shop is this boutique account? (10 Dec 2026: the Boutique app calls CRM by its account name only.) No shop is
 * named, so a key made for one shop may ask only about that shop. One answer for "not linked", "unlinked" and "does not
 * use CRM": CRM is not told about a shop it does not serve.
 */
router.get('/boutique-accounts/:tenant', async (req, res) => {
  try {
    const found = await crmShopOfTenant(String(req.params.tenant));
    const own = service(req).clientId;
    if (!found || (own && own !== found.clientId)) return fail(res, 404, 'No shop with CRM is linked to this boutique account.');
    res.set('Cache-Control', 'no-store').json({ success: true, data: found });
  } catch (error) { return respondWithError(res, error, { status: 500 }); }
});

/** The shop named in the address: switched on for CRM, and the token's own shop when it names one. */
const shop = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const s = service(req);
    if (s.clientId && s.clientId !== clientIdOf(req)) return fail(res, 403, 'This token is for another shop.');
    const sub = await prisma.moduleSubscription.findUnique({ where: { clientId_module: { clientId: clientIdOf(req), module: 'crm' } }, select: { clientId: true } });
    if (!sub) return fail(res, 404, 'This shop has not switched CRM on.');
    next();
  } catch (error) { return respondWithError(res, error, { status: 500 }); }
};

/**
 * Who the change is for: onBehalfOf.userId, a person ACTIVE in this very shop with `permission`
 * (null = the owner only). Refused otherwise -- a change nobody can be named for is not made.
 */
// `permission`: one key, or several where any one is enough (an Inventory key and its CRM twin, 11 Nov);
// null = the shop's owner only.
const person = (permission: string | string[] | null) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const s = service(req);
    const userId = s.onBehalfOf?.userId;
    if (!userId || s.clientId !== clientIdOf(req)) return fail(res, 403, 'Say who this is for: the token needs clientId and onBehalfOf { userId } for this shop.');
    const u = await loadIdentity(userId);
    if (!u || u.clientId !== clientIdOf(req)) return fail(res, 403, 'That person is not in this shop.');
    if (u.status !== 'ACTIVE') return fail(res, 403, 'That person\'s account is switched off.');
    const owner = holdsEverything(u.permissions, u.roles);
    const anyOf = permission === null ? [] : Array.isArray(permission) ? permission : [permission];
    if (permission === null ? !owner : !(owner || anyOf.some(k => grants(u.permissions, k)))) {
      return fail(res, 403, permission === null ? 'Only the shop\'s owner can change this.' : `That person may not do this in Inventory (needs ${anyOf.join(' or ')}).`);
    }
    // Let in by a CRM twin (e.g. crm:customer:update for customer:update): for this one request the person
    // holds the Inventory key too, so a check inside the service (offers consent) answers as the route did.
    const twin = anyOf.length > 1 && !owner && !grants(u.permissions, anyOf[0]) ? [anyOf[0]] : [];
    (req as any).actor = { id: u.id, name: u.name, clientId: u.clientId, permissions: [...u.permissions, ...twin], roles: u.roles };
    next();
  } catch (error) { return respondWithError(res, error, { status: 500 }); }
};

/** The same row the app's activity logger writes for the matching Inventory route, naming the person. */
function logActivity(req: Request, action: string, entityType: string, entityId: string) {
  const clientId = clientIdOf(req);
  const userId = (req as any).actor?.id as string | undefined;
  if (!userId || isAuditNoise(entityType, action)) return;
  prisma.auditLog.create({ data: { clientId, userId, action, entityType, entityId: entityId || 'n/a', ipAddress: req.ip } })
    .then(() => pruneAuditLogs(clientId))
    .catch(err => console.error('internal-crm: failed to record activity', err));
}

const act = (fn: (req: Request) => Promise<unknown>, audit?: (req: Request, data: any) => [action: string, entityId: string], entityType = 'CUSTOMER_GROUP', unexpected = 400) =>
  async (req: Request, res: Response) => {
    try {
      const data = await fn(req);
      if (audit) { const [action, id] = audit(req, data); logActivity(req, action, entityType, id); }
      res.json({ success: true, data });
    } catch (error) { return respondWithError(res, error, { status: unexpected }); }
  };
const key = (req: Request) => String(req.params.key ?? '').trim().toLowerCase();

// ---- Notices on phones (29 Dec 2026, services/phone-notices) ----------------------------------------
// { key, kind, title, body, screen, id?, userIds }: CRM decides who; only those with CRM in their role, on phones signed in
// now and not switched off by them, get it. The same key again is the same notice. on:false = not set up on this server.
router.post('/shops/:clientId/phone-notices', shop, act(req => phoneNotices.fromCrm(clientIdOf(req), req.body)));

// ---- Locations and the Customer card's suggestions ------------------------------------------------

router.get('/shops/:clientId/locations', shop, async (req, res) => {
  try {
    const rows = await prisma.stockLocation.findMany({ where: { clientId: clientIdOf(req), active: true }, orderBy: { name: 'asc' }, select: { id: true, name: true } });
    res.json({ success: true, data: rows });
  } catch (error) { return respondWithError(res, error, { status: 500 }); }
});

router.get('/shops/:clientId/customers/:customerId/suggestions', shop, async (req, res) => {
  try {
    const clientId = clientIdOf(req);
    const locationId = typeof req.query.locationId === 'string' && req.query.locationId ? req.query.locationId : undefined;
    if (locationId && !(await prisma.stockLocation.findFirst({ where: { id: locationId, clientId }, select: { id: true } }))) {
      return fail(res, 404, 'That store is not this shop\'s.');
    }
    const data = await customerCard.suggestionsFor(clientId, String(req.params.customerId), locationId);
    if (!data) return fail(res, 404, 'That customer is not this shop\'s.');
    res.json({ success: true, data });
  } catch (error) { return respondWithError(res, error, { status: 500 }); }
});

// ---- Customer groups: the same service functions as routes/customer-groups.routes.ts --------------

const cid = clientIdOf;
const readable = async (req: Request, res: Response, next: NextFunction) =>
  // Reading needs no person; when one is named, they must still be able to see customers.
  service(req).onBehalfOf ? person(['customer:view', 'crm:customer:view'])(req, res, next) : next();

// ---- Customer groups are CRM's (18 Nov 2026): CRM writes Inventory's read-only copy -----------------
// System to system: CRM's key for this shop, no person (the change was made by someone in CRM, logged there).
// The first PUT makes the shop's groups CRM's; from then Inventory's own group screens refuse changes.
router.get('/shops/:clientId/groups/projection', shop, act(req => crmGroups.state(cid(req))));
router.put('/shops/:clientId/groups/projection', shop, act(req => crmGroups.put(cid(req), req.body), () => ['PROJECTION', 'all'], 'CUSTOMER_GROUP'));
router.patch('/shops/:clientId/groups/projection/customers/:customerId', shop,
  act(req => crmGroups.patch(cid(req), String(req.params.customerId), req.body), req => ['PROJECTION', String(req.params.customerId)], 'CUSTOMER_GROUP'));

router.get('/shops/:clientId/groups', shop, readable, act(req => customerGroups.list(cid(req))));
router.post('/shops/:clientId/groups', shop, person(['customer:manage_groups', 'crm:lists']), act(req => customerGroups.create(cid(req), req.body?.name), req => ['CREATED', 'n/a']));
router.post('/shops/:clientId/groups/members', shop, person(['customer:update', 'crm:lists']), act(req => customerGroups.addMembers(cid(req), req.body?.group, req.body?.customerIds), () => ['MEMBERS', 'members']));
router.get('/shops/:clientId/groups/:key/members', shop, readable, act(req => customerGroups.members(cid(req), key(req))));
router.delete('/shops/:clientId/groups/:key/members/:customerId', shop, person(['customer:update', 'crm:lists']), act(req => customerGroups.removeMember(cid(req), key(req), String(req.params.customerId)), req => ['MEMBERS', key(req)]));
router.post('/shops/:clientId/groups/:key/rename', shop, person(['customer:manage_groups', 'crm:lists']), act(req => customerGroups.rename(cid(req), key(req), req.body?.name), req => ['RENAME', key(req)]));
router.post('/shops/:clientId/groups/:key/merge', shop, person(['customer:manage_groups', 'crm:lists']), act(req => customerGroups.rename(cid(req), key(req), req.body?.into, { merge: true }), req => ['MERGE', key(req)]));
router.patch('/shops/:clientId/groups/:key/rules', shop, person(['customer:manage_groups', 'crm:lists']), act(req => customerGroups.setRules(cid(req), key(req), req.body), req => ['RULES', key(req)]));
router.delete('/shops/:clientId/groups/:key', shop, person(['customer:manage_groups', 'crm:lists']), act(req => customerGroups.remove(cid(req), key(req)), req => ['DELETED', key(req)]));

// ---- A customer's offers answer, birthday and anniversary, and deleting them (moved.profile) --------
// The same service functions as the app (campaign.routes consent, customer.routes PATCH and DELETE), with
// the same checks and words. They work whether or not the shop has moved these to CRM, so CRM can build
// and test its screens first and then turn moved.profile on.

const customerIdOf = (req: Request) => String(req.params.customerId);
const actorOf = (req: Request) => (req as any).actor as { id: string; clientId: string; permissions?: string[]; roles?: string[] };

// ---- Reviews and private feedback (services/shop-reviews): managed here, shown on the shop ----------
// Reply and hide. Never the customer's own words: a shop that could rewrite a review could write its own.
const actorName = (req: Request) => String((req as any).actor?.name ?? 'Store');
router.get('/shops/:clientId/reviews/stats', shop, readable, act(req => shopReviews.crm.stats(clientIdOf(req))));
router.get('/shops/:clientId/reviews/hide-reasons', shop, readable, act(async () => shopReviews.crm.hideReasons()));
router.get('/shops/:clientId/reviews', shop, readable, act(req => shopReviews.crm.list(clientIdOf(req), req.query)));
router.post('/shops/:clientId/reviews/:id/reply', shop, person(['customer:update', 'crm:reviews']),
  act(req => shopReviews.crm.reply(clientIdOf(req), req.params.id, req.body?.text, actorName(req)), req => ['REPLY_REVIEW', String(req.params.id)], 'ShopReview'));
router.delete('/shops/:clientId/reviews/:id/reply', shop, person(['customer:update', 'crm:reviews']),
  act(req => shopReviews.crm.removeReply(clientIdOf(req), req.params.id), req => ['REMOVE_REVIEW_REPLY', String(req.params.id)], 'ShopReview'));
router.post('/shops/:clientId/reviews/:id/hide', shop, person(['customer:update', 'crm:reviews']),
  act(req => shopReviews.crm.hide(clientIdOf(req), req.params.id, req.body?.reason, actorName(req)), req => ['HIDE_REVIEW', String(req.params.id)], 'ShopReview'));
router.post('/shops/:clientId/reviews/:id/unhide', shop, person(['customer:update', 'crm:reviews']),
  act(req => shopReviews.crm.unhide(clientIdOf(req), req.params.id), req => ['UNHIDE_REVIEW', String(req.params.id)], 'ShopReview'));
router.get('/shops/:clientId/orders/:salesOrderId/review-link', shop, readable, act(req => shopReviews.crm.reviewLink(clientIdOf(req), req.params.salesOrderId)));
router.get('/shops/:clientId/feedback', shop, readable, act(req => shopReviews.crm.feedback(clientIdOf(req), req.query)));
router.post('/shops/:clientId/feedback/:id/handled', shop, person(['customer:update', 'crm:reviews']),
  act(req => shopReviews.crm.setFeedbackHandled(clientIdOf(req), req.params.id, req.body?.handled !== false, actorName(req)), req => ['HANDLE_FEEDBACK', String(req.params.id)], 'ShopOrderFeedback'));

// ---- Bills from before ScaleEzy (services/past-purchases). Inventory holds them; billedOn null = date not known. ----
// One customer's bills and buying pattern, worked out by the same rules the Inventory page uses.
router.get('/shops/:clientId/customers/:customerId/past-purchases', shop, readable, act(req => pastPurchases.forCustomer(cid(req), customerIdOf(req))));
// Every past bill, to catch up: pass the last `next` as ?after=. New ones and deletes also come on the feed.
router.get('/shops/:clientId/past-purchases', shop, readable, act(req => pastPurchases.page(cid(req), req.query)));
// The pattern of every customer with past bills, a page at a time: for filters, instead of one call per customer.
router.get('/shops/:clientId/past-purchases/patterns', shop, readable, act(req => pastPurchases.patterns(cid(req), req.query)));

router.get('/shops/:clientId/customers/:customerId/offers', shop, readable,
  act(req => offersState(cid(req), customerIdOf(req))));
router.put('/shops/:clientId/customers/:customerId/offers', shop, person(['customer:update', 'crm:customer:update']),
  act(req => setOffersConsent(actorOf(req), customerIdOf(req), req.body?.agreed), req => ['UPDATED', customerIdOf(req)], 'CUSTOMER'));

// A new customer added by a salesperson on CRM's floor ({ name, phone, birthday?, offers? }), so the till
// finds them by number at once. The app's own create (customerService.createCustomer): one number, one
// customer -- a number someone already has is refused 409 PHONE_TAKEN, naming who, for CRM to open them.
// `offers: true` = they said yes to WhatsApp offers in the shop; saved only when the person may change
// offers, and said back either way, so CRM never claims a yes it could not record.
// Either key: Inventory's own, or CRM's (a role given only the CRM box, 11 Nov).
router.post('/shops/:clientId/customers', shop, person(['customer:create', 'crm:customer:create']), act(async req => {
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const parsed = customerSchema.safeParse({ name: body.name, phone: body.phone, birthday: body.birthday ?? null });
  if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'Check the name and number.');
  const c = await customerService.createCustomer(cid(req), parsed.data);
  let offers: 'saved' | 'not_asked' | string = 'not_asked';
  if (body.offers === true) {
    // Recording the answer is changing the customer: Inventory's customer:update, or CRM's crm:customer:update.
    const a = actorOf(req);
    const held = a.permissions ?? [];
    const mayRecord = grants(held, 'customer:update') || grants(held, 'crm:customer:update');
    const consentActor = mayRecord && !grants(held, 'customer:update') ? { ...a, permissions: [...held, 'customer:update'] } : a;
    try { await setOffersConsent(consentActor, c.id, true); offers = 'saved'; }
    catch (e: any) { offers = String(e?.message ?? 'Their answer about offers could not be saved.'); }
  }
  return { id: c.id, customerCode: c.customerCode, name: c.name, phone: c.phone, offers };
}, (req, data) => ['CREATED', String(data?.id ?? '')], 'CUSTOMER'));
// A door arrival closed on CRM's Shop floor (12 Nov): { as: 'LEFT' | 'MISTAKE' | 'DONE' } (DONE: served, needs someone with them). Inventory stops waiting
// for them, so no bell or "sorry for the wait" goes out after it. Reopen undoes it within 2 minutes.
const floorActorOf = (req: Request) => {
  const a = actorOf(req);
  return { id: a.id, name: actorName(req), owner: holdsEverything(a.permissions ?? [], a.roles ?? []) };
};
// The door QR for one store, for CRM's Shop floor to show and print (12 Nov: Inventory's own Door QR
// screen is gone). Same answer as before: shop, store, message, WhatsApp link -- or why there is none yet.
router.get('/shops/:clientId/door-qr', shop, readable, act(req => doorCheckins.doorQr(cid(req), req.query.locationId)));
// Taken on CRM's Shop floor ("I'll take this"): Inventory stops waiting for them -- no bell, no "sorry for the
// wait" -- and a bell already rung is settled. { anyway: true } takes someone who asked for another person.
router.post('/shops/:clientId/checkins/:checkinId/take', shop, person(['customer:view', 'crm:sales']), async (req, res) => {
  try {
    const a = floorActorOf(req);
    const data = await doorCheckins.take(cid(req), String(req.params.checkinId), a, req.body?.anyway === true);
    logActivity(req, 'TAKE_CHECKIN', 'StoreCheckin', String(req.params.checkinId));
    res.json({ success: true, data });
  } catch (error) {
    if (error instanceof AskedForSomeoneElse) return res.status(409).json({ success: false, message: error.message, code: 'ASKED_FOR', askedFor: error.askedFor });
    return respondWithError(res, error, { status: 400 });
  }
});
// "Remove: started by mistake": nobody is with them again, waiting from now. The person who took them, or the owner.
router.post('/shops/:clientId/checkins/:checkinId/untake', shop, person(['customer:view', 'crm:sales']),
  act(req => doorCheckins.untake(cid(req), String(req.params.checkinId), floorActorOf(req)), req => ['UNTAKE_CHECKIN', String(req.params.checkinId)], 'StoreCheckin'));
router.post('/shops/:clientId/checkins/:checkinId/close', shop, person(['customer:view', 'crm:sales']),
  act(req => doorCheckins.close(cid(req), String(req.params.checkinId), req.body?.as, floorActorOf(req)), req => ['CLOSE_CHECKIN', String(req.params.checkinId)], 'StoreCheckin'));
router.post('/shops/:clientId/checkins/:checkinId/reopen', shop, person(['customer:view', 'crm:sales']),
  act(req => doorCheckins.reopen(cid(req), String(req.params.checkinId), floorActorOf(req)), req => ['REOPEN_CHECKIN', String(req.params.checkinId)], 'StoreCheckin'));
// { birthday?, anniversary? }: "MM-DD" (a year is dropped), or null to clear. Only what is sent changes.
router.put('/shops/:clientId/customers/:customerId/dates', shop, person(['customer:update', 'crm:customer:update']), act(async req => {
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const change: { birthday?: unknown; anniversary?: unknown } = {};
  if ('birthday' in body) change.birthday = body.birthday;
  if ('anniversary' in body) change.anniversary = body.anniversary;
  if (!Object.keys(change).length) throw badRequest('Send a birthday or an anniversary to change: month and day, like 08-14, or empty to clear it.');
  const c = await customerService.updateCustomer(cid(req), customerIdOf(req), change);
  return { birthday: c.birthday, anniversary: c.anniversary };
}, req => ['UPDATED', customerIdOf(req)], 'CUSTOMER'));
// The rest of a customer's details, edited on CRM's customer page (21 Dec 2026, owner: everything about a customer is
// changed in CRM): { companyName?, gstNumber?, billingAddress?, shippingAddress? }, null or "" to clear. Only what is sent
// changes; the same checks and words as Inventory's own form. Name, number, email and dates are CRM's own and come by its feed.
const crmDetails = customerUpdateSchema.pick({ companyName: true, gstNumber: true, billingAddress: true, shippingAddress: true });
router.put('/shops/:clientId/customers/:customerId/details', shop, person(['customer:update', 'crm:customer:update']), act(async req => {
  const parsed = crmDetails.safeParse((req.body && typeof req.body === 'object') ? req.body : {});
  if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'Check the details and try again.');
  const tidy = (v: string | null | undefined) => (v === undefined ? undefined : (v ?? '').trim() || null);
  const change = {
    companyName: tidy(parsed.data.companyName), gstNumber: parsed.data.gstNumber,
    billingAddress: tidy(parsed.data.billingAddress), shippingAddress: tidy(parsed.data.shippingAddress)
  };
  if (Object.values(change).every(v => v === undefined)) throw badRequest('Send a company name, a GSTIN or an address to change.');
  if ([change.billingAddress, change.shippingAddress].some(a => a && a.length > 500)) throw badRequest('Keep an address under 500 characters.');
  if (change.companyName && change.companyName.length > 120) throw badRequest('Keep the company name under 120 characters.');
  const c = await customerService.updateCustomer(cid(req), customerIdOf(req), change);
  return { companyName: c.companyName, gstNumber: c.gstNumber, billingAddress: c.billingAddress, shippingAddress: c.shippingAddress };
}, req => ['UPDATED', customerIdOf(req)], 'CUSTOMER'));
// The owner only, as in the app; confirm = the last 4 digits of their number, or their name without one.
router.get('/shops/:clientId/customers/:customerId/delete-preview', shop, person(null),
  act(req => customerDelete.preview(cid(req), customerIdOf(req))));
router.delete('/shops/:clientId/customers/:customerId', shop, person(null),
  act(req => customerDelete.deleteCustomer(cid(req), customerIdOf(req), req.body?.confirm),
    (req, data) => [data?.mode === 'REMOVE' ? 'CUSTOMER_DELETED' : 'CUSTOMER_ERASED', customerIdOf(req)], 'CUSTOMER'));

// ---- The hand-over switch ---------------------------------------------------------------------------

// ---- Pictures for CRM's messages -------------------------------------------------------------------
// CRM prepares and stores its pictures itself (19 Nov 2026: Inventory's POST campaign-media and
// campaign-media/from-product are gone). It reads the product photos to choose from, one checked photo
// to fetch, and (once, at its takeover) the pictures this shop already had. For a person who may send messages.
const mayPicture = person(['campaign:send', 'crm:messages:send']);
// The two retired routes answer in words (410), not with the sign-in refusal an unknown path falls through to.
const retired = (_req: Request, res: Response) => res.status(410).json({ success: false, message: 'Pictures for messages are made in ScaleEzy CRM now. Inventory no longer makes them.' });
router.post('/shops/:clientId/campaign-media', shop, retired);
router.post('/shops/:clientId/campaign-media/from-product', shop, retired);
router.get('/shops/:clientId/product-photos', shop, mayPicture, act(req => productPhotosOf(cid(req), req.query.q)));
// 18 Nov 2026: CRM prepares and stores pictures itself. It asks for one product photo, checked here (this
// shop's, not archived or in the bin, in our storage), and fetches the address on its own. And it copies,
// once, the pictures and wish settings this shop already has, so its drafts and wishes keep working.
router.get('/shops/:clientId/product-photos/:imageId', shop, mayPicture, act(req => productPhoto(cid(req), req.params.imageId)));
router.get('/shops/:clientId/campaign-media', shop, readable, act(req => mediaOfShop(cid(req))));
router.get('/shops/:clientId/wish-settings', shop, readable, act(req => wishSettingsOf(cid(req))));
// The campaign templates the shop saved before the move, for CRM to copy once (read only).
router.get('/shops/:clientId/campaign-templates', shop, readable, act(req => templatesOfShop(cid(req))));
// Points stay Inventory's: CRM's birthday wish reads the total and this year's gift (read only, up to 200).
router.get('/shops/:clientId/customers/points', shop, readable, act(req => pointsForCrm(cid(req), req.query.ids)));
// Customer levels (20 Nov 2026): a points rate per CRM group; a customer earns at the best rate of their groups.
router.get('/shops/:clientId/loyalty/level-rates', shop, act(req => levelRatesOf(cid(req))));
router.put('/shops/:clientId/loyalty/level-rates', shop, act(req => setLevelRates(cid(req), req.body, 'ScaleEzy CRM'), () => ['LEVEL_RATES', 'all'], 'LOYALTY'));
// Send picks (20 Nov 2026): pieces in stock at a store (optionally in a size), and a private picks link for one customer.
// Bag reminders (4 Dec 2026): a signed-in shopper's saved bag, priced and stock-checked now, with the link to it. CRM
// sends the reminder (only to those who ticked); the feed's "bag" rows say when a bag changed or became an order.
router.get('/shops/:clientId/bags/:bagId', shop, readable, act(req => bagForCrm(cid(req), String(req.params.bagId))));
router.get('/shops/:clientId/picks', shop, readable, act(req => crmExtras.picks(cid(req), req.query as any)));
router.post('/shops/:clientId/picks/link', shop, act(req => createPicks(cid(req), req.body), (req, data) => ['PICKS_LINK', String(data?.code ?? '')], 'REEL_LINK'));
// Money owed (20 Nov 2026): what customers still owe, and where each bill can be paid (till, shop, online).
// C7 online: a link for the customer to pay what is due on one order through the shop's own Razorpay (20 Nov 2026).
router.post('/shops/:clientId/customers/dues/:orderId/pay-link', shop, act(req => payLinks.make(cid(req), String(req.params.orderId), 'ScaleEzy CRM')));
router.get('/shops/:clientId/customers/dues', shop, readable, act(req => req.query.ids === undefined ? crmExtras.duesPage(cid(req), req.query as any) : crmExtras.dues(cid(req), req.query.ids)));
// No ids: everyone who owes, a page at a time ({ customers, next }; ?after=<next>&limit=1..500), for the reminder schedule.
// Bring a friend (20 Nov 2026): points with a reason, once per idempotencyKey.
router.post('/shops/:clientId/customers/:customerId/points', shop, act(req => crmPoints(cid(req), customerIdOf(req), req.body), req => ['POINTS', customerIdOf(req)], 'CUSTOMER'));
// The shop, its online shop and its new pieces, so CRM's messages never read Inventory's tables.
router.get('/shops/:clientId/profile', shop, readable, act(req => crmReads.profile(cid(req))));

// ---- CRM reads Inventory only through APIs (22 Dec 2026, D:\villy\crm\PLAN-api-only.md) ---------------------------
// A: rows by ids ({rows, gone}) or paged after a cursor ({rows, next}). B: the team. C: the Shop floor's pieces and hearts.
router.get('/shops/:clientId/rows/:table', shop, readable, act(req => req.query.ids !== undefined
  ? crmRows.byIds(cid(req), String(req.params.table), req.query.ids)
  : crmRows.page(cid(req), String(req.params.table), req.query as any)));
router.get('/shops/:clientId/team', shop, readable, act(req => crmFloor.team(cid(req))));
router.get('/shops/:clientId/stores/:locationId/pieces', shop, readable, act(req => crmFloor.storePieces(cid(req), String(req.params.locationId), req.query as any)));
router.get('/shops/:clientId/pieces', shop, readable, act(req => crmFloor.piecesById(cid(req), req.query as any)));
router.get('/shops/:clientId/customers/hearts', shop, readable, act(req => crmFloor.hearts(cid(req), req.query as any)));
// The fitting room (28 Dec 2026): the pieces picked on a visit, opened together in Try-On on the customer's phone, and what
// they tried on and liked there. One per visit (ref): asked again, the link stays and its pieces change. 409 in words when
// the shop has no try-ons left.
router.get('/shops/:clientId/fitting-rooms/available', shop, readable, act(req => fittingRoom.available(cid(req)), undefined, undefined, 500));
router.post('/shops/:clientId/fitting-rooms', shop, readable, act(req => fittingRoom.open(cid(req), req.body), undefined, undefined, 500));
router.get('/shops/:clientId/fitting-rooms/:code', shop, readable, act(req => fittingRoom.state(cid(req), req.params.code), undefined, undefined, 500));
router.get('/shops/:clientId/shop-link', shop, readable, act(req => crmReads.shopLink(cid(req))));
router.get('/shops/:clientId/shop-link/products', shop, readable,
  act(req => (req.query.variantIds !== undefined || req.query.productIds !== undefined) ? crmReads.linksForIds(cid(req), req.query) : crmReads.linksFor(cid(req), req.query.codes)));
router.get('/shops/:clientId/offers/aimed', shop, readable, act(req => crmReads.offersAimed(cid(req))));
// A piece's price today after the running offers (CRM #64, 20 Dec 2026): ?variantIds=a,b&channel=POS|ONLINE&locationId=
router.get('/shops/:clientId/prices-today', shop, readable, act(req => pricesToday(cid(req), req.query as any)));
router.get('/shops/:clientId/new-arrivals', shop, readable, act(req => crmReads.newArrivals(cid(req), req.query)));
router.get('/shops/:clientId/product-likes', shop, readable, act(req => crmReads.productLikes(cid(req), req.query.productIds)));
// Saved pieces of one customer (15 Dec 2026, the tag wishlist): ?phone=<E.164>, newest first, at most 20, last 180 days.
router.get('/shops/:clientId/customers/saved-pieces', shop, readable, act(req => crmReads.savedPieces(cid(req), req.query.phone), undefined, undefined, 500));
// (An unexpected failure is a 500 here, not 400: CRM reads a 400 as its own bad request. Words for a bad number stay 400.)
router.get('/shops/:clientId/products/:productId/photos', shop, readable, act(req => crmReads.photosOf(cid(req), String(req.params.productId))));

router.get('/shops/:clientId/moved', shop, async (req, res) => {
  try { res.json({ success: true, data: await crmHandover.get(clientIdOf(req)) }); }
  catch (error) { return respondWithError(res, error, { status: 500 }); }
});

// The owner decides what moves; campaigns and wishes keep their safety rules (services/crm-handover).
router.put('/shops/:clientId/moved', shop, person(null), async (req, res) => {
  try {
    const moved = await crmHandover.set(clientIdOf(req), req.body);
    logActivity(req, 'UPDATED', 'CRM_HANDOVER', clientIdOf(req));
    res.json({ success: true, data: moved });
  } catch (error) { return respondWithError(res, error, { status: 400 }); }
});

export default router;
