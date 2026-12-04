import { prisma } from '../../lib/prisma';
import { normalisePhone } from '../../lib/phone';

/**
 * Kept apart from saved-bag.ts on purpose: checkout calls this, and saved-bag.ts prices bags through checkout -- one
 * file holding both would be an import loop.
 */
/**
 * An order was placed with this number in this shop: what was in the bag became that order, and there is nothing to
 * remind about. Never throws -- the order is already there.
 */
export async function ordered(clientId: string, phoneRaw: string, salesOrderId: string) {
  try {
    const n = normalisePhone(phoneRaw);
    if (!n.ok) return;
    await prisma.shopBag.updateMany({
      where: { clientId, phone: n.value, orderedAt: null },
      data: { orderedAt: new Date(), salesOrderId, lines: [], lineCount: 0 }
    });
  } catch (e: any) { console.error('[shop bag] could not mark ordered', clientId, e?.message); }
}
