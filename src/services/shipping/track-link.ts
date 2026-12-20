import crypto from 'crypto';
import { prisma } from '../../lib/prisma';
import { getShopSettings } from '../../lib/clientSettings';
import { whatsappConfigured } from '../whatsapp/client';
import { shopBaseUrl } from '../online-shop/shop.service';
import { PICKUP_NAME } from './parcels';

/**
 * OUR TRACKING PAGE FOR EVERY ORDER THE SHOP SENDS (owner, 18 Dec 2026).
 *
 * "Our tracking link, not Shiprocket's": the customer is sent the shop's own page on the shop address -- the online
 * shop's order page for an online order, /t/<token> for an order made in the app -- never a courier partner's page.
 * That page shows the stage, the tracking number and, for a courier the shop typed in, a Track button.
 *
 * Who sends the WhatsApp (owner's choice, 18 Dec): a shop WITHOUT ScaleEzy Logistics -- Inventory, from the shop's own
 * number, when the parcel is marked sent and again when it is marked delivered. A shop WITH Logistics -- CRM, as
 * before, reading this link from the dispatch row (`track_link`) instead of the partner's. Never both.
 */

const tokenOf = () => crypto.randomBytes(24).toString('base64url');

/** The order's page for its customer, made the first time it is asked for. Null when no shop address is set up. */
export async function trackLinkFor(clientId: string, salesOrderId: string, db: any = prisma): Promise<string | null> {
  const base = shopBaseUrl();
  if (!base) return null;
  const root = base.replace(/\/+$/, '');
  // Only this shop's own order: a token made for another shop's order id would block that shop's link for ever.
  if (!(await db.salesOrder.findFirst({ where: { id: salesOrderId, clientId }, select: { id: true } }))) return null;
  const online = await db.onlineShopOrder.findUnique({ where: { salesOrderId }, select: { token: true, clientId: true } });
  if (online && online.clientId === clientId) {
    const shop = await db.onlineShop.findUnique({ where: { clientId }, select: { slug: true } });
    if (shop?.slug) return `${root}/${shop.slug}/order/${online.token}`;
  }
  const had = await db.orderTrackLink.findUnique({ where: { salesOrderId }, select: { token: true, clientId: true } });
  if (had) return had.clientId === clientId ? `${root}/t/${had.token}` : null;
  const made = await db.orderTrackLink.upsert({
    where: { salesOrderId },
    create: { clientId, salesOrderId, token: tokenOf() },
    update: {},
    select: { token: true }
  });
  return `${root}/t/${made.token}`;
}

/** The link written on a new dispatch, so the order page, the message and CRM's feed all carry the same one. */
export async function stampTrackLink(clientId: string, dispatchId: string, salesOrderId: string) {
  try {
    const link = await trackLinkFor(clientId, salesOrderId);
    if (link) await prisma.dispatch.update({ where: { id: dispatchId }, data: { trackLink: link } });
    return link;
  } catch (e) {
    // The parcel is sent either way; the link is made again the next time it is asked for.
    console.warn('[shipping] tracking link not made:', (e as Error)?.message);
    return null;
  }
}

export type NoticeResult = 'sent' | 'no-phone' | 'not-set-up' | 'failed' | 'skipped';

/**
 * "On its way" / "delivered", to the customer on WhatsApp from the shop's own number. Only for a parcel the shop sent
 * itself (a Logistics parcel is CRM's to tell), never for a hand-over at the counter, at most once per parcel per step.
 * Sent after the parcel is saved: WhatsApp being down must never stop an order going out.
 */
export async function sendParcelNotice(clientId: string, dispatchId: string, step: 'SENT' | 'DELIVERED'): Promise<NoticeResult> {
  try {
    const d = await prisma.dispatch.findFirst({
      where: { id: dispatchId, clientId },
      select: {
        id: true, salesOrderId: true, courierName: true, trackingNumber: true, trackLink: true, notifiedAt: true, status: true,
        salesOrder: { select: { orderNumber: true, customerName: true, customerPhone: true, customer: { select: { name: true, phone: true } } } }
      }
    });
    if (!d || d.status === 'CANCELLED' || !d.courierName || d.courierName === PICKUP_NAME) return 'skipped';
    if (await prisma.logisticsParcel.findFirst({ where: { clientId, dispatchId }, select: { id: true } })) return 'skipped';
    // "Delivered" follows only a parcel whose customer was told it was coming (the shop ticked the box then).
    if (step === 'DELIVERED' && !d.notifiedAt) return 'skipped';
    const o = d.salesOrder;
    const phone = (o.customerPhone || o.customer?.phone || '').replace(/\D/g, '');
    if (phone.length < 10) return 'no-phone';
    if (!whatsappConfigured()) return 'not-set-up';

    const link = d.trackLink ?? await stampTrackLink(clientId, d.id, d.salesOrderId);
    // The name the customer knows the shop by (20 Dec 2026): the online shop's own name first, as the order message
    // ("Local Test Shop has your order") uses -- the business name alone made one order read like two shops.
    const [settings, online] = await Promise.all([
      getShopSettings(clientId).catch(() => null),
      prisma.onlineShop.findUnique({ where: { clientId }, select: { displayName: true } }).catch(() => null)
    ]);
    const shop = online?.displayName?.trim() || settings?.businessName?.trim() || 'the shop';
    const first = (o.customerName || o.customer?.name || '').trim().split(/\s+/)[0] || '';
    const own = /^own delivery$/i.test(d.courierName);
    const number = own ? null : d.trackingNumber;
    const words = step === 'SENT'
      ? [
          `Hello${first ? ` ${first}` : ''}, your order ${o.orderNumber} from ${shop} is on its way${own ? ' with our delivery person' : ''}.`,
          '',
          ...(number ? [`Tracking number: ${number}`] : []),
          ...(link ? [`See where it is: ${link}`] : [])
        ]
      : [`Your order ${o.orderNumber} has been delivered. Thank you for shopping with ${shop}!`];
    while (words[words.length - 1] === '') words.pop();

    const { sendShopText } = await import('../whatsapp/service');
    await sendShopText({
      clientId,
      to: phone,
      text: words.join('\n'),
      kind: 'ORDER_UPDATE',
      referenceId: d.salesOrderId,
      // One message per parcel per step, however often it is pressed or retried.
      idempotencyKey: `SHOP:PARCEL:${step}:${d.id}`,
      sentBy: null,
      linkPreview: false
    });
    if (step === 'SENT') await prisma.dispatch.update({ where: { id: d.id }, data: { notifiedAt: new Date() } });
    return 'sent';
  } catch (e) {
    // Not linked, the customer said STOP, WhatsApp down: the parcel stands; the order page still has the link.
    console.warn(`[shipping] ${step === 'SENT' ? 'on its way' : 'delivered'} message not sent:`, (e as Error)?.message);
    return 'failed';
  }
}
