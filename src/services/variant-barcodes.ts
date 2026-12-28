import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { generateUniqueCode } from '../utils/codeGenerator';

/**
 * Our own barcode, on every size and colour (28 Dec 2026). A piece added by hand always got one; a piece brought in by
 * a sheet did not, so its label could not be printed. The shop's old stickers go on working beside it: they hold the
 * SKU the sheet brought, and every scan looks at the barcode, the SKU and the item code.
 */
type Db = Prisma.TransactionClient | typeof prisma;

export const newVariantBarcode = (db: Db) =>
  generateUniqueCode('SVM', 8, async code => (await db.productVariant.count({ where: { barcode: code } })) > 0);

/** Pieces that came in without one get it now, oldest first. The change reaches the till and Shopify by itself. */
export async function fillMissingBarcodes(max = 5000, clientId?: string): Promise<number> {
  const without = await prisma.productVariant.findMany({
    where: { barcode: null, boutiqueDeletedAt: null, ...(clientId ? { clientId } : {}) },
    select: { id: true }, orderBy: { createdAt: 'asc' }, take: max
  });
  let given = 0;
  for (const v of without) {
    // Only where it is still empty: a second run beside this one never changes a barcode already printed.
    given += (await prisma.productVariant.updateMany({
      where: { id: v.id, barcode: null }, data: { barcode: await newVariantBarcode(prisma), barcodeType: 'INTERNAL_CODE128' }
    })).count;
  }
  return given;
}
