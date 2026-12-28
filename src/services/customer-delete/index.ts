import { forgetNumberRows, forgetPhotos } from '../shop-reviews';
import { forgetBagOf } from '../online-shop/saved-bag';
import { forgetPieceBacksOf } from '../piece-backs';
import { noteErasures } from '../customer-erasures';
import { prisma } from '../../lib/prisma';
import { badRequest, conflict, notFound } from '../../utils/httpError';

/**
 * Deleting a customer (owner only, 29 Oct 2026).
 *
 * A customer with NO money history -- no bill, no points or credit movement, no offer used -- is
 * REMOVED for good: the row, their addresses, and everything tied to their number (try-ons, hearts,
 * door check-ins, counter look-ups, phone codes, online shop sign-ins, campaign sends).
 *
 * A customer WITH bills cannot be removed: the bills point at them, and GST law keeps invoices for
 * eight years. They are ERASED instead: the personal details on the customer go (name -> "Removed
 * customer", phone, email, addresses, birthday, anniversary, notes, groups, GSTIN, company), WhatsApp
 * offers are switched off, the same number-tied records are removed, and the row is marked deleted so it
 * leaves every list and the number is free to come back as somebody new. The bills themselves are not
 * touched -- they are the tax record, kept as they were printed.
 *
 * Refused while money is still owed or goods are still to go: store credit to pay out, or an order not
 * yet sent. The database triggers tell CRM (customer.updated / customer.deleted).
 */

const OPEN_ORDER = ['DRAFT', 'CONFIRMED', 'PARTIALLY_DISPATCHED'] as const;

async function load(clientId: string, id: string) {
  const c = await prisma.customer.findFirst({
    where: { id, clientId, deletedAt: null },
    select: { id: true, name: true, phone: true, loyaltyPoints: true, storeCreditPaise: true }
  });
  if (!c) throw notFound('That customer was not found.');
  const [bills, pastBills, open, points, credit, offers] = await Promise.all([
    prisma.salesOrder.count({ where: { clientId, customerId: id } }),
    // The shop's own earlier records, a copy: they do not keep a customer from being removed, and they go with them.
    prisma.pastPurchase.count({ where: { clientId, customerId: id } }),
    prisma.salesOrder.findFirst({ where: { clientId, customerId: id, deletedAt: null, status: { in: [...OPEN_ORDER] } }, select: { orderNumber: true } }),
    prisma.loyaltyEntry.count({ where: { customerId: id } }),
    prisma.storeCreditEntry.count({ where: { customerId: id } }),
    prisma.offerRedemption.count({ where: { customerId: id } })
  ]);
  const last4 = (c.phone ?? '').replace(/\D/g, '').slice(-4) || null;
  const blocked = c.storeCreditPaise > 0
    ? `${c.name} has ₹${(c.storeCreditPaise / 100).toLocaleString('en-IN')} store credit. Pay it out, or let them use it, first.`
    : open ? `${c.name} has an order still to go out (${open.orderNumber}). Send it or cancel it first.`
    : null;
  return { c, last4, mode: (bills || points || credit || offers ? 'ERASE' : 'REMOVE') as 'ERASE' | 'REMOVE', bills, pastBills, blocked };
}

/** What deleting would do, for the confirmation box. */
export async function preview(clientId: string, id: string) {
  const { c, last4, mode, bills, pastBills, blocked } = await load(clientId, id);
  return { name: c.name, phoneLast4: last4, mode, bills, pastBills, loyaltyPoints: c.loyaltyPoints, blocked };
}

/** Delete (remove or erase). `confirm` must be the last 4 digits of their number, or their name when they have none. */
export async function deleteCustomer(clientId: string, id: string, confirmRaw: unknown) {
  const { c, last4, mode, blocked } = await load(clientId, id);
  if (blocked) throw conflict(blocked);
  const confirm = String(confirmRaw ?? '').trim();
  const expected = last4 ?? c.name.trim();
  if (!confirm || confirm.toLowerCase() !== expected.toLowerCase()) {
    throw badRequest(last4 ? 'Type the last 4 digits of their number to confirm.' : 'Type their name to confirm.');
  }
  await removeOrErase(clientId, id, c.phone, mode);
  return { mode, name: c.name };
}

/** What a deleted customer's row keeps of the person: nothing. */
const FORGOTTEN = {
  name: 'Removed customer', companyName: null, phone: null, email: null, gstNumber: null,
  billingAddress: null, shippingAddress: null, notes: null, tags: [], birthday: null, anniversary: null
};

/**
 * The delete itself, after the checks. Also used when ScaleEzy CRM removes a customer it owns
 * (services/crm-identity): the same erase, the bills kept, the till told.
 */
export async function removeOrErase(clientId: string, id: string, phone: string | null, mode: 'ERASE' | 'REMOVE') {
  let reviewPhotos: Awaited<ReturnType<typeof forgetNumberRows>> = [];
  await prisma.$transaction(async (tx) => {
    // For the POS till to erase its own copy: the number they had, noted now (it is gone from the row next).
    await noteErasures(tx, clientId, [phone]);
    // Tied to the number: what they looked at and tried on, their phone code, door check-ins, look-ups.
    if (phone) {
      await tx.shopProductView.deleteMany({ where: { clientId, phone } });
      await tx.fittingRoom.deleteMany({ where: { clientId, phone } });
      reviewPhotos = await forgetNumberRows(tx, clientId, phone);
      await tx.onlineShopPhoneCode.deleteMany({ where: { clientId, phone } });
      // Signed in to the online shop on any phone: signed out, and the sign-ins gone with the number.
      await tx.onlineShopSession.deleteMany({ where: { clientId, phone } });
      // Their online-shop bag kept for them (and any yes to a bag reminder): gone too; CRM hears why.
      await forgetBagOf(tx, clientId, phone);
    }
    // Back-in-stock lines for them (services/piece-backs): gone too; CRM hears piece_back.deleted.
    await forgetPieceBacksOf(tx, clientId, phone, id);
    // By customer, and by number: a check-in from before they were a customer carries only the number.
    await tx.storeCheckin.deleteMany({ where: { clientId, OR: [{ customerId: id }, ...(phone ? [{ phone }] : [])] } });
    await tx.counterLookup.deleteMany({ where: { clientId, customerId: id } });
    await tx.customerAddress.deleteMany({ where: { customerId: id } });
    // Bills from before ScaleEzy name what this person bought. An erased customer's row stays, so they must go by hand.
    await tx.pastPurchase.deleteMany({ where: { clientId, customerId: id } });
    // Links that are not records of them: cleared.
    await tx.pricingQuote.updateMany({ where: { customerId: id }, data: { customerId: null } });
    await tx.posHold.updateMany({ where: { customerId: id }, data: { customerId: null } });

    if (mode === 'REMOVE') {
      await tx.campaignRecipient.deleteMany({ where: { customerId: id } });
      await tx.customer.delete({ where: { id } });
    } else {
      await tx.customer.update({
        where: { id },
        data: {
          ...FORGOTTEN,
          whatsappOffers: false, whatsappOffersAt: null, whatsappOffersBy: null,
          // Points are left as the ledger says (the balance must match its history); a deleted customer
          // cannot spend them, so they go with the customer.
          externalCustomerId: null, deletedAt: new Date()
        }
      });
    }
    // Copies CRM joined into this customer are the same person, kept off the lists with their old name and number
    // (crm-identity/merges): a real delete forgets those too (21 Dec 2026). Already-deleted rows only.
    const joined = await tx.crmCustomerMerge.findMany({ where: { clientId, keptId: id, undoneAt: null }, select: { droppedId: true } });
    if (joined.length) {
      await tx.customer.updateMany({
        where: { clientId, id: { in: joined.map(j => j.droppedId) }, deletedAt: { not: null } },
        data: { ...FORGOTTEN, whatsappOffers: false, whatsappOffersAt: null, whatsappOffersBy: null, externalCustomerId: null }
      });
    }
  }, { timeout: 30000, maxWait: 15000 }); // a long history on a busy moment took over the usual 5 seconds (28 Dec 2026)
  void forgetPhotos(reviewPhotos);
}

/**
 * ScaleEzy CRM removed a customer it owns: Inventory erases its copy the same way (or removes it, with no
 * money history). Not done while money is owed or goods are still to go -- the reason is returned instead,
 * and the copy stays until the shop sorts it out.
 */
export async function removeForCrm(clientId: string, id: string): Promise<{ done: true; mode: 'ERASE' | 'REMOVE' } | { done: false; why: string }> {
  const { c, mode, blocked } = await load(clientId, id);
  if (blocked) return { done: false, why: blocked };
  await removeOrErase(clientId, id, c.phone, mode);
  return { done: true, mode };
}
