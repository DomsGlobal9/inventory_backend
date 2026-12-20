import { prisma } from '../../lib/prisma';
import { pricingQuoteService, windowOfferFor, type PublicOffer } from '../pricing';

/**
 * A piece's price today after the shop's running offers, for CRM (20 Dec 2026, CRM gap #64: Show them said ₹19,000
 * while the shop's own offer made it ₹17,100). Worked out by the same matcher the online shop window uses
 * (pricing/shopfront windowOfferFor), so CRM never computes offers itself and the two can never disagree.
 *
 * Automatic offers only: a code-only offer is not today's price for everyone. `channel` is POS (the counter, default)
 * or ONLINE; offers aimed at one channel are counted only there. One store's offers (the one asked, else the shop's
 * first active store), as at the till.
 */
export async function pricesToday(clientId: string, q: { variantIds?: unknown; channel?: unknown; locationId?: unknown }) {
  const ids = String(q.variantIds ?? '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 200);
  if (!ids.length) return { prices: [] };
  const channel = String(q.channel ?? 'POS').toUpperCase() === 'ONLINE' ? 'ONLINE' : 'POS';
  const locationId = typeof q.locationId === 'string' && q.locationId
    ? q.locationId
    : (await prisma.stockLocation.findFirst({ where: { clientId, active: true }, orderBy: { createdAt: 'asc' }, select: { id: true } }))?.id;
  const variants = await prisma.productVariant.findMany({
    where: { clientId, id: { in: ids } },
    select: { id: true, variantCode: true, sellingPrice: true, product: { select: { productCode: true, category: true, dressType: true, basePrice: true } } }
  });
  let offers: PublicOffer[] = [];
  if (locationId) {
    try { offers = (await pricingQuoteService.publicOffers(clientId, channel, locationId)) as PublicOffer[]; }
    catch (err) { console.error('[crm prices-today] offers could not be read:', (err as Error)?.message); }
  }
  return {
    channel, locationId: locationId ?? null,
    prices: variants.map(v => {
      const price = Number(v.sellingPrice ?? v.product.basePrice ?? 0);
      const offer = price > 0 ? windowOfferFor(offers, {
        productCode: v.product.productCode, variantCode: v.variantCode, category: v.product.category, dressType: (v.product as any).dressType ?? null, price
      }) : null;
      return {
        variantId: v.id,
        price,
        priceToday: offer ? Math.max(0, Math.round((price - offer.saves) * 100) / 100) : price,
        offer: offer ? { name: offer.name, kind: offer.kind, value: offer.value, saves: offer.saves } : null
      };
    })
  };
}
