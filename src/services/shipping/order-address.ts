import { prisma } from '../../lib/prisma';
import { normalisePhone } from '../../lib/phone';
import { badRequest, conflict, notFound } from '../../utils/httpError';

/**
 * WHERE ONE ORDER GOES (owner 9 Dec: "a customer with many addresses -- one order to one, another order to another --
 * with Logistics on or off").
 *
 * The address is copied onto the order as text (as online checkout does), so choosing or typing one here never
 * changes the customer's own address or any other order. It can be changed until the order leaves the shop -- a
 * dispatch made, or packed for ScaleEzy Logistics (which makes the dispatch); after that it is locked, because the
 * parcel already carries the old one. A gift: the receiver's name and phone go on the address's first line.
 * Saving it to the customer's address book is optional and uses the same rules as the online checkout.
 */
const PINCODE = /^[1-9][0-9]{5}$/;
const MOST = 8;
const text = (raw: unknown, max: number) => (typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '').slice(0, max);
const asText = (a: { name: string; phone: string; line: string; pincode: string }) => `${a.name} · ${a.phone}\n${a.line}\n${a.pincode}`;

async function orderOf(clientId: string, orderId: string) {
  const o = await prisma.salesOrder.findFirst({
    where: { id: orderId, clientId },
    select: {
      id: true, customerId: true, customerName: true, customerPhone: true, shippingAddress: true, status: true,
      dispatches: { where: { status: { not: 'CANCELLED' } }, select: { id: true }, take: 1 }
    }
  });
  if (!o) throw notFound('That order could not be found.');
  return o;
}

/** The order's address now, whether it may still change, and the customer's saved addresses to choose from. */
export async function forOrder(clientId: string, orderId: string) {
  const o = await orderOf(clientId, orderId);
  const saved = o.customerId
    ? await prisma.customerAddress.findMany({
        where: { clientId, customerId: o.customerId, deletedAt: null },
        orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
        select: { id: true, label: true, name: true, phone: true, line: true, pincode: true, isDefault: true }
      })
    : [];
  return {
    shippingAddress: o.shippingAddress,
    locked: o.dispatches.length > 0,
    // An address with no PIN code (an old one typed freely) is flagged before anything is sent.
    incomplete: !!o.shippingAddress && !/\b[1-9][0-9]{5}\b/.test(o.shippingAddress),
    saved
  };
}

/** Deliver this order to a saved address ({ addressId }) or a new one ({ name, phone, line, pincode, label?, save? }). */
export async function setForOrder(clientId: string, orderId: string, body: any) {
  const o = await orderOf(clientId, orderId);
  if (o.dispatches.length) throw conflict('This order has left the shop, so its address can no longer change. Change it with the courier.');
  if (o.status === 'CANCELLED') throw conflict('This order was cancelled.');

  let a: { name: string; phone: string; line: string; pincode: string };
  if (typeof body?.addressId === 'string' && body.addressId) {
    if (!o.customerId) throw badRequest('This order has no customer with saved addresses.');
    const row = await prisma.customerAddress.findFirst({
      where: { id: body.addressId, clientId, customerId: o.customerId, deletedAt: null },
      select: { name: true, phone: true, line: true, pincode: true }
    });
    if (!row) throw notFound('That address could not be found for this customer.');
    a = row;
  } else {
    const name = text(body?.name, 80);
    if (name.length < 2) throw badRequest('Who is this order going to?');
    const reach = normalisePhone(text(body?.phone, 20) || o.customerPhone || '');
    if (!reach.ok) throw badRequest('That phone number does not look right.');
    const line = typeof body?.line === 'string' ? body.line.trim().slice(0, 500) : '';
    if (line.length < 10) throw badRequest('Write out the full address, with the house, the street and the area.');
    const pincode = String(body?.pincode ?? '').replace(/\D/g, '');
    if (!PINCODE.test(pincode)) throw badRequest('That PIN code does not look right. It is six digits.');
    a = { name, phone: reach.value, line, pincode };
    // Kept in the customer's address book too, when asked -- never overwriting another address.
    if (body?.save === true && o.customerId) {
      const howMany = await prisma.customerAddress.count({ where: { clientId, customerId: o.customerId, deletedAt: null } });
      if (howMany < MOST) {
        await prisma.customerAddress.create({ data: { clientId, customerId: o.customerId, label: text(body?.label, 24) || null, ...a, isDefault: howMany === 0 } });
      }
    }
  }
  const saved = await prisma.salesOrder.update({ where: { id: o.id }, data: { shippingAddress: asText(a) }, select: { shippingAddress: true } });
  return { shippingAddress: saved.shippingAddress, locked: false };
}
