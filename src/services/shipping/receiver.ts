/**
 * Who a parcel goes to (9 Dec). An address chosen for this order (shipping/order-address.ts) is stored as
 * "Name · phone\nline\npincode": that person receives it -- a gift goes to them, and it is THEIR number the
 * courier rings -- so they are the parcel's name and phone. Any other address (typed at checkout, Shopify, an
 * old order) is the buyer's own: the buyer's name and phone.
 *
 * Used by our address slips (shipping/parcels.ts) and by what we send ScaleEzy Logistics to book the courier
 * (logistics/parcels.ts), so the two can never disagree. Messages to the customer (WhatsApp, CRM) still go to the
 * BUYER: they never read this.
 */
export type Receiver = { name: string | null; phone: string | null; address: string | null };

export function receiverOf(o: {
  shippingAddress?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  customer?: { name?: string | null; phone?: string | null } | null;
}): Receiver {
  const lines = String(o.shippingAddress || '').split('\n');
  const who = /^(.{2,80}) · (\+?[0-9 ]{7,16})$/.exec(lines[0] ?? '');
  if (who) return { name: who[1], phone: who[2], address: lines.slice(1).join('\n').trim() || null };
  return { name: o.customerName || o.customer?.name || null, phone: o.customerPhone || o.customer?.phone || null, address: o.shippingAddress?.trim() || null };
}
