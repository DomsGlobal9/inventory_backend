/**
 * Who may hear about offers on WhatsApp.
 *
 * A campaign reaches only customers the shop has recorded as agreeing -- ticked at the counter, or
 * on the customer's page -- and never anyone who replied STOP. Who recorded the yes, and when, is
 * kept: under the DPDP Act the shop must be able to show that the customer agreed.
 *
 * STOP is the customer's own word and outranks everything here. The WhatsApp Service keeps it for
 * ever and sends nothing more from the shop's number to them -- not even a bill -- so no screen in
 * this app turns it back on.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { badRequest, forbidden, notFound } from '../../utils/httpError';
import { grants, holdsEverything } from '../../config/permissions';

type Tx = Prisma.TransactionClient;
export type Actor = { id: string; clientId: string; permissions?: string[]; roles?: string[] };
const may = (a: Actor, key: string) => holdsEverything(a.permissions, a.roles) || grants(a.permissions ?? [], key);

/**
 * Who recorded a yes ticked on the ScaleEzy POS till (12 Nov 2026). Stored in whatsapp_offers_by,
 * which otherwise holds a team member's id; read back as "POS till".
 */
export const POS_TILL_CONSENT = 'pos:till';

/**
 * Record a yes, inside the caller's transaction. A customer who replied STOP stays stopped, a
 * customer who already agreed keeps the first record of it, and nobody without a phone can agree
 * (there is nothing to send to). `at`: when they said it -- a till bill can arrive late, and the
 * record must show the moment at the counter, not the moment it reached Inventory.
 */
export async function recordOffersConsent(tx: Tx, clientId: string, customerId: string, byUserId: string | null, at: Date = new Date()) {
  return tx.customer.updateMany({
    where: { id: customerId, clientId, whatsappOffers: false, whatsappStoppedAt: null, phone: { not: null } },
    data: { whatsappOffers: true, whatsappOffersAt: at, whatsappOffersBy: byUserId }
  });
}

/** A yes that came from ScaleEzy CRM. */
export const CRM_CONSENT = 'crm';

/**
 * CRM's yes, when Inventory takes or updates its copy of a CRM customer (21 Dec 2026: a yes ticked at the till while
 * she was only in CRM never reached Inventory). Dated yeses only. A STOP always wins, and so does anything recorded
 * here at the same time or later, so an older yes never undoes a newer no.
 */
export async function recordCrmConsent(tx: Tx, clientId: string, customerId: string, offers: { agreed?: unknown; at?: unknown; by?: unknown } | null | undefined, now = new Date()) {
  if (offers?.agreed !== true || typeof offers.at !== 'string') return { count: 0 };
  const at = new Date(offers.at);
  if (Number.isNaN(at.getTime()) || at.getTime() > now.getTime() + 5 * 60_000) return { count: 0 };
  return tx.customer.updateMany({
    where: { id: customerId, clientId, whatsappOffers: false, whatsappStoppedAt: null, phone: { not: null }, OR: [{ whatsappOffersAt: null }, { whatsappOffersAt: { lt: at } }] },
    data: { whatsappOffers: true, whatsappOffersAt: at, whatsappOffersBy: offers.by === POS_TILL_CONSENT ? POS_TILL_CONSENT : CRM_CONSENT }
  });
}

/** Yes or no from the customer's page. */
export async function setOffersConsent(actor: Actor, customerId: string, agreed: unknown) {
  if (!may(actor, 'customer:update')) throw forbidden('Changing a customer is not part of your role.');
  if (typeof agreed !== 'boolean') throw badRequest('Say whether the customer agreed.');
  const c = await prisma.customer.findFirst({
    where: { id: customerId, clientId: actor.clientId, deletedAt: null },
    select: { id: true, whatsappStoppedAt: true, phone: true }
  });
  if (!c) throw notFound('Customer not found');
  if (agreed && c.whatsappStoppedAt) {
    throw badRequest('This customer replied STOP on WhatsApp, so nothing can be sent to them from your number any more.');
  }
  if (agreed && !c.phone) throw badRequest('Add a phone number for this customer first.');
  await prisma.customer.update({
    where: { id: c.id },
    data: agreed
      ? { whatsappOffers: true, whatsappOffersAt: new Date(), whatsappOffersBy: actor.id }
      : { whatsappOffers: false, whatsappOffersAt: new Date(), whatsappOffersBy: actor.id }
  });
  return offersState(actor.clientId, c.id);
}

/**
 * Many customers at once, for a shop that has always asked its customers and wants its list in.
 * The person must confirm that these customers agreed; the confirmation is kept as their user id
 * on every customer marked.
 */
export async function markManyAgreed(actor: Actor, input: { customerIds?: unknown; confirmed?: unknown }) {
  if (!may(actor, 'campaign:send')) throw forbidden('Sending campaigns is not part of your role.');
  if (input.confirmed !== true) throw badRequest('Confirm that these customers agreed to hear about offers on WhatsApp.');
  const ids = Array.isArray(input.customerIds) ? input.customerIds.filter((v): v is string => typeof v === 'string') : [];
  if (ids.length === 0) throw badRequest('Choose the customers who agreed.');
  if (ids.length > 5000) throw badRequest('Mark at most 5,000 customers at a time.');
  const r = await prisma.customer.updateMany({
    where: { id: { in: ids }, clientId: actor.clientId, deletedAt: null, whatsappOffers: false, whatsappStoppedAt: null, phone: { not: null } },
    data: { whatsappOffers: true, whatsappOffersAt: new Date(), whatsappOffersBy: actor.id }
  });
  return { marked: r.count, skipped: ids.length - r.count };
}

export async function offersState(clientId: string, customerId: string) {
  const c = await prisma.customer.findFirst({
    where: { id: customerId, clientId },
    select: { whatsappOffers: true, whatsappOffersAt: true, whatsappOffersBy: true, whatsappStoppedAt: true, birthday: true, anniversary: true }
  });
  if (!c) throw notFound('Customer not found');
  const by = c.whatsappOffersBy && ![POS_TILL_CONSENT, CRM_CONSENT].includes(c.whatsappOffersBy)
    ? await prisma.user.findFirst({ where: { id: c.whatsappOffersBy }, select: { name: true } }).catch(() => null)
    : null;
  return {
    agreed: c.whatsappOffers && !c.whatsappStoppedAt,
    changedAt: c.whatsappOffersAt,
    changedBy: c.whatsappOffersBy === POS_TILL_CONSENT ? 'POS till' : c.whatsappOffersBy === CRM_CONSENT ? 'ScaleEzy CRM' : by?.name ?? null,
    stoppedAt: c.whatsappStoppedAt,
    birthday: c.birthday,
    anniversary: c.anniversary
  };
}

/**
 * STOP from the service: the number in digits ("919848022338"). Every live customer of that shop
 * with that number stops getting offers.
 */
export async function markStopped(clientId: string, digits: string) {
  const clean = digits.replace(/\D/g, '');
  if (clean.length < 8) return 0;
  const r = await prisma.customer.updateMany({
    where: { clientId, phone: `+${clean}`, whatsappStoppedAt: null },
    data: { whatsappStoppedAt: new Date(), whatsappOffers: false }
  });
  return r.count;
}
