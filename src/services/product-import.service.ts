import { lowStockAtOf } from './low-stock.service';
import crypto from 'crypto';
import { isTestOrigin } from './product-photos';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { readColorMetadata } from '../lib/catalogMetadata';
import { grants } from '../config/permissions';
import { inventoryMutationService } from './inventory-mutation.service';
import { InventoryAlertService } from './inventory-alert.service';
import { isWholePaise } from '../validations/money';
import { generateSequentialCode } from '../utils/codeGenerator';
import { guardProductPrice, guardVariantPrice } from './boutique/price-lock';
import { noColourTargets } from './product-photos';
import { factorOf } from '../lib/units';
import { newVariantBarcode } from './variant-barcodes';
import { literal } from '../utils/likeText';

/**
 * Creating and updating a whole catalogue from one file.
 *
 * The file is parsed in the browser -- the same place the existing bulk update parses its
 * CSV -- and arrives here as rows. That keeps one import pipeline for both .xlsx and .csv:
 * whichever the merchant used, the difference is gone before it reaches this service.
 *
 * Two ideas carry the whole design:
 *
 *   Nothing is written until it has been previewed. plan() answers "what would happen"
 *   with no writes at all, and apply() refuses to run against a file that differs from the
 *   one that was previewed. A merchant whose import timed out will upload the same file
 *   again -- that must be safe, and it must be visibly safe, which is why the plan reports
 *   what is UNCHANGED as well as what is new.
 *
 *   A blank cell means "leave this alone", never "erase it". Somebody who deletes a column
 *   from their spreadsheet because they do not care about it must not thereby wipe it from
 *   every product they touch.
 */

export interface ImportRow {
  rowNumber: number;
  // Identity
  productCode?: string;  // existing product, from an export
  productKey?: string;   // groups rows of a NEW product; never stored
  sku?: string;          // variant identity within the product; what the shop's old stickers hold, so kept exactly
  /** The sheet had no ProductKey (another software's export): the browser made one up from the name or the SKU. */
  autoKey?: boolean;
  // Product fields
  title?: string;
  description?: string;
  category?: string;
  dressType?: string;
  fabric?: string;
  craft?: string;
  /** Occasions, comma separated ("Wedding, Festival") -- the shop's own list (2 Dec 2026, Add many). */
  occasion?: string;
  brand?: string;
  basePrice?: number;
  // Variant fields
  size?: string;
  color?: string;
  quantity?: number;
  costPrice?: number;
  sellingPrice?: number;
  reorderLevel?: number;
  locationCode?: string;
  /**
   * The Photos / Photo1..n columns: web links to photos already online, fetched after the import, OR (2 Dec 2026) the
   * file names of photos the owner drops in with the sheet (KS-104-1.jpg), uploaded from their computer after it.
   */
  photos?: string[];
}

/** How many photos one row may name (a saree is usually 3-6 photos: front, pallu, border, blouse...). */
const MAX_PHOTO_LINKS = 10;
/** Most photos kept for one product colour; more are left out and the owner is told how many. */
const MAX_PHOTOS_PER_SET = 20;
/** A photo's file name, no folder: what a computer or phone calls the photo. */
const PHOTO_FILE = /^[^/\\:*?"<>|]{1,200}\.(jpe?g|png|webp)$/i;
export const isPhotoFileName = (s: string) => PHOTO_FILE.test(s) && !/^https?:/i.test(s);

export interface ImportIssue {
  rowNumber: number;
  message: string;
}

export interface ImportPlan {
  summary: {
    newProducts: number;
    newVariants: number;
    updatedProducts: number;
    updatedVariants: number;
    unchangedVariants: number;
  };
  errors: ImportIssue[];
  warnings: ImportIssue[];
  /** Where the new stock goes, by name (18 Dec 2026): the screen says it before anything is saved. */
  stockTo?: string[];
  /** Binds an apply to the exact rows that were previewed. */
  fingerprint: string;
  canApply: boolean;
}

/** What Excel leaves of a long number (8.90123E+12): the real digits are gone, so no old sticker could ever match. */
const CUT_BY_EXCEL = /^\d+([.,]\d+)?E\+?\d+$/i;
const skuKey = (s: string) => s.trim().toLowerCase();

const CATEGORIES = ['WOMEN', 'MEN', 'KIDS', 'UNISEX'];
const MAX_ROWS = 2000;

/** Same ceiling and same reasoning as the bulk update: one file must not become everyone's outage. */
export const IMPORT_ROW_LIMIT = MAX_ROWS;

class ProductImportService {

  /**
   * A stable fingerprint of the rows, so apply() can prove it is applying what was shown.
   *
   * Row order is included deliberately: re-ordering a file changes which row number an error
   * refers to, and a report that points at the wrong line is worse than no report.
   */
  fingerprintOf(rows: ImportRow[]): string {
    return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 32);
  }

  /**
   * The merchant's key, reduced to one spelling.
   *
   * "Kanchi" and "kanchi" are the same product to the person who typed them, and Excel
   * helpfully capitalises the first letter of a column when it feels like it. Matching on
   * the raw string meant a re-import could produce a duplicate of the very product it
   * created -- which is the failure this key exists to prevent.
   */
  private normaliseKey(v: string | undefined): string | undefined {
    const t = (v ?? '').trim().toLowerCase();
    return t || undefined;
  }

  /**
   * A sheet from another software names pieces by SKU only. A SKU this shop already has says which product the row is
   * about, so the same export brought in again updates it instead of being refused or adding a second one. Only for
   * rows whose key we made up: a key the shop typed itself keeps its meaning.
   */
  private async nameKnownRows(clientId: string, rows: ImportRow[]): Promise<ImportRow[]> {
    const auto = rows.filter(r => r.autoKey && !r.productCode?.trim() && r.sku?.trim());
    if (!auto.length) return rows;
    const known = await prisma.productVariant.findMany({
      where: { clientId, sku: { in: auto.map(r => r.sku!.trim()), mode: 'insensitive' }, product: { trashedAt: null } },
      select: { sku: true, product: { select: { productCode: true } } }
    });
    const codeOfSku = new Map(known.map(v => [skuKey(v.sku), v.product.productCode]));
    const codesOfKey = new Map<string, Set<string>>();
    for (const r of auto) {
      const code = codeOfSku.get(skuKey(r.sku!)), key = this.normaliseKey(r.productKey);
      if (code && key) codesOfKey.set(key, (codesOfKey.get(key) ?? new Set()).add(code));
    }
    return rows.map(r => {
      if (!r.autoKey || r.productCode?.trim()) return r;
      const own = r.sku?.trim() ? codeOfSku.get(skuKey(r.sku)) : undefined;
      const group = codesOfKey.get(this.normaliseKey(r.productKey) ?? '');
      const code = own ?? (group?.size === 1 ? [...group][0] : undefined);
      return code ? { ...r, productCode: code } : r;
    });
  }

  /** Text that has to fit on a screen and in a report. */
  private readonly MAX_TEXT = 200;

  private num(v: unknown): number | undefined {
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }

  /**
   * What this file would do. Reads only.
   */
  /**
   * Where a row's opening stock goes (18 Dec 2026). It went to the first active place by CODE, so a shop with a godown
   * ("GODOWN" sorts before "MAIN-STORE") had every added product's stock land there while the screen said Main Store.
   * Now: the store or godown the row names (its "location" column, by code or name); else the one the person is working
   * in; else the shop's first store (the oldest; a godown only when there is no store).
   */
  private async stockPlaces(clientId: string) {
    return prisma.stockLocation.findMany({ where: { clientId, active: true }, orderBy: [{ createdAt: 'asc' }], select: { id: true, code: true, name: true, type: true } });
  }
  private placeFor(row: ImportRow, places: { id: string; code: string; name: string; type: unknown }[], chosenId?: string | null) {
    const named = String(row.locationCode ?? '').trim().toLowerCase();
    if (named) return places.find(p => p.code.toLowerCase() === named || p.name.trim().toLowerCase() === named) ?? null;
    return places.find(p => p.id === chosenId) ?? places.find(p => String(p.type) === 'STORE') ?? places[0] ?? null;
  }

  /**
   * What the prices in the file mean for products already here (28 Dec 2026: a new price was ignored without a word,
   * because only a piece's own SellingPrice was compared). Worked out once, for the preview and the write alike.
   *   - Another software's sheet: the price on a row is the price of that piece. The product's own price moves only when
   *     every piece of it is in the sheet at one price, so a piece the sheet does not name never changes.
   *   - Our own sheet: BasePrice is the product's price, and the pieces that were following it move with it, as when the
   *     price is edited on the product itself. A piece priced on its own keeps its price.
   */
  private async settlePrices(clientId: string, rows: ImportRow[]) {
    const price = (v: unknown) => { const n = this.num(v); return n !== undefined && n > 0 ? Math.round(n * 100) / 100 : undefined; };
    /** Product id -> its new price as a shopper reads it (per metre for cloth). */
    const bases = new Map<string, number>();
    /** Variant id -> what a customer paid for it and will pay. */
    const repriced = new Map<string, { title: string; from: number; to: number }>();
    const notes: ImportIssue[] = [];
    if (!rows.some(r => price(r.basePrice) !== undefined || price(r.sellingPrice) !== undefined)) return { rows, bases, repriced, notes };

    const codes = new Set<string>(), keys = new Set<string>();
    for (const r of rows) {
      const code = r.productCode?.trim(), key = this.normaliseKey(r.productKey);
      if (code) codes.add(code); else if (key) keys.add(key);
    }
    const products = await prisma.product.findMany({
      where: { clientId, OR: [{ productCode: { in: [...codes] } }, { importKey: { in: [...keys] }, trashedAt: null }] },
      select: { id: true, productCode: true, importKey: true, title: true, basePrice: true, soldBy: true, variants: { select: { id: true, sku: true, sellingPrice: true } } }
    });
    if (!products.length) return { rows, bases, repriced, notes };
    const byCode = new Map(products.map(p => [p.productCode, p]));
    const byKey = new Map(products.filter(p => p.importKey).map(p => [p.importKey!, p]));

    const out = rows.map(r => ({ ...r }));
    const groups = new Map<string, { p: (typeof products)[number]; mine: ImportRow[] }>();
    for (const r of out) {
      const code = r.productCode?.trim();
      const p = code ? byCode.get(code) : byKey.get(this.normaliseKey(r.productKey) ?? '');
      if (!p) continue;
      if (!groups.has(p.id)) groups.set(p.id, { p, mine: [] });
      groups.get(p.id)!.mine.push(r);
    }
    for (const { p, mine } of groups.values()) {
      const f = factorOf(p.soldBy);
      const shown = (v: unknown) => Math.round(Number(v) * f * 100) / 100;
      const base = shown(p.basePrice);
      const nowOf = (v: { sellingPrice: unknown }) => (v.sellingPrice === null ? base : shown(v.sellingPrice));
      const pieces = new Map(p.variants.map(v => [skuKey(v.sku), v]));
      const pieceOf = (r: ImportRow) => pieces.get(skuKey(r.sku?.trim() || this.buildSku(p.productCode, r.color, r.size)));

      if (mine.every(r => r.autoKey)) {
        const asked = mine.map(r => price(r.sellingPrice) ?? price(r.basePrice));
        mine.forEach((r, i) => {
          const to = asked[i], v = pieceOf(r), from = v ? nowOf(v) : base;
          if (to === undefined) return;
          r.sellingPrice = to === from ? undefined : to;
          if (v && to !== from) repriced.set(v.id, { title: p.title, from, to });
        });
        const inSheet = new Set(mine.map(r => pieceOf(r)?.id).filter(Boolean));
        if (asked[0] !== undefined && asked[0] !== base && new Set(asked).size === 1 && inSheet.size === p.variants.length) bases.set(p.id, asked[0]);
        continue;
      }

      const asked = [...new Set(mine.map(r => price(r.basePrice)).filter((n): n is number => n !== undefined && n !== base))];
      if (asked.length) {
        const to = asked[0];
        if (asked.length > 1) notes.push({ rowNumber: mine.find(r => price(r.basePrice) === asked[1])!.rowNumber, message: `"${p.title}" has more than one new BasePrice in this file. ₹${to} is used. To price one size or colour on its own, use SellingPrice.` });
        bases.set(p.id, to);
        const named = new Map(mine.map(r => [pieceOf(r)?.id, r]));
        let follow = 0;
        for (const v of p.variants) {
          const r = named.get(v.id), own = r ? price(r.sellingPrice) : undefined;
          if (nowOf(v) !== base || (own !== undefined && own !== base)) continue;
          if (r) r.sellingPrice = v.sellingPrice === null ? undefined : to;
          repriced.set(v.id, { title: p.title, from: base, to });
          follow++;
        }
        if (!follow) notes.push({ rowNumber: mine[0].rowNumber, message: `The BasePrice of "${p.title}" becomes ₹${to}, but each of its sizes and colours has its own SellingPrice, and that is what customers pay. To change it, change SellingPrice.` });
      }
      for (const r of mine) {
        const v = pieceOf(r), to = price(r.sellingPrice);
        if (v && to !== undefined && to !== nowOf(v)) repriced.set(v.id, { title: p.title, from: nowOf(v), to });
      }
    }
    return { rows: out, bases, repriced, notes };
  }

  async plan(clientId: string, sent: ImportRow[], heldPermissions: string[], chosenLocationId?: string | null): Promise<ImportPlan> {
    const { rows, bases, repriced, notes } = await this.settlePrices(clientId, await this.nameKnownRows(clientId, sent));
    const errors: ImportIssue[] = [];
    const warnings: ImportIssue[] = [...notes];
    const places = await this.stockPlaces(clientId);
    if (chosenLocationId && !places.some(p => p.id === chosenLocationId)) {
      errors.push({ rowNumber: 0, message: 'The store chosen at the top is not one of this shop\'s open stores. Choose the store again.' });
    }
    const stockTo = new Set<string>();
    const sendStock = (row: ImportRow, i = 0) => {
      const place = this.placeFor(row, places, chosenLocationId);
      if (!place) errors.push({ rowNumber: row.rowNumber ?? i + 2, message: row.locationCode?.trim() ? `"${row.locationCode.trim()}" is not one of your stores or godowns. Use its name or code, or leave it empty.` : 'This shop has no stock location, so its stock has nowhere to go.' });
      else stockTo.add(place.name);
    };
    rows.forEach((row, i) => {
      const qty = this.num(row.quantity);
      if (row.productCode || qty === undefined || qty <= 0) return;
      sendStock(row, i);
    });

    if (rows.length === 0) {
      return {
        summary: { newProducts: 0, newVariants: 0, updatedProducts: 0, updatedVariants: 0, unchangedVariants: 0 },
        errors: [{ rowNumber: 0, message: 'The file has no rows.' }],
        warnings: [], fingerprint: this.fingerprintOf(sent), canApply: false
      };
    }
    if (rows.length > MAX_ROWS) {
      return {
        summary: { newProducts: 0, newVariants: 0, updatedProducts: 0, updatedVariants: 0, unchangedVariants: 0 },
        errors: [{ rowNumber: 0, message: `This file has ${rows.length} rows. Split it into batches of ${MAX_ROWS} or fewer.` }],
        warnings: [], fingerprint: this.fingerprintOf(sent), canApply: false
      };
    }

    // ── Permissions, asked once of the whole file ────────────────────────────
    //
    // Refused whole rather than filtered quietly, exactly as the bulk update does: an import
    // that silently drops the columns you were not allowed to set leaves you believing a
    // file was applied that was not. The comment on that endpoint records why this matters
    // -- a CSV was once a way round the cost permission.
    const touchesPrice = rows.some(r => this.num(r.sellingPrice) !== undefined || this.num(r.basePrice) !== undefined);
    const touchesCost = rows.some(r => this.num(r.costPrice) !== undefined);
    const createsAnything = rows.some(r => !r.productCode);
    const addsPhotos = rows.some(r => Array.isArray(r.photos) && r.photos.some(u => String(u ?? '').trim()));

    if (createsAnything && !grants(heldPermissions, 'product:create')) {
      errors.push({ rowNumber: 0, message: 'This file creates new products. You do not have permission to add products.' });
    }
    if (touchesPrice && !grants(heldPermissions, 'product:update')) {
      errors.push({ rowNumber: 0, message: 'This file sets selling prices. You do not have permission to change product details and prices.' });
    }
    if (touchesCost && !grants(heldPermissions, 'cost:manage')) {
      errors.push({ rowNumber: 0, message: 'This file sets cost prices. You do not have permission to change costs.' });
    }
    if (addsPhotos && !grants(heldPermissions, 'product:update')) {
      errors.push({ rowNumber: 0, message: 'This file adds photos. You do not have permission to change products.' });
    }
    if (errors.length) {
      return {
        summary: { newProducts: 0, newVariants: 0, updatedProducts: 0, updatedVariants: 0, unchangedVariants: 0 },
        errors, warnings, fingerprint: this.fingerprintOf(sent), canApply: false
      };
    }

    // ── Group rows into products ────────────────────────────────────────────
    const groups = new Map<string, { key: string; isExisting: boolean; resolvedCode?: string; rows: ImportRow[] }>();
    for (const row of rows) {
      const code = row.productCode?.trim();
      const key = this.normaliseKey(row.productKey);
      if (code) {
        const id = `code:${code}`;
        if (!groups.has(id)) groups.set(id, { key: code, isExisting: true, rows: [] });
        groups.get(id)!.rows.push(row);
      } else if (key) {
        const id = `key:${key}`;
        if (!groups.has(id)) groups.set(id, { key, isExisting: false, rows: [] });
        groups.get(id)!.rows.push(row);
      } else {
        errors.push({
          rowNumber: row.rowNumber,
          message: 'No ProductCode and no ProductKey, so there is no way to tell which product this row belongs to.'
        });
      }
    }

    // ── Look up everything this file refers to ──────────────────────────────
    const codes = [...groups.values()].filter(g => g.isExisting).map(g => g.key);
    const existingProducts = codes.length
      ? await prisma.product.findMany({
          where: { clientId, productCode: { in: codes } },
          select: { id: true, productCode: true, title: true, basePrice: true, soldBy: true }
        })
      : [];
    const productByCode = new Map<string, { id: string; productCode: string; title: string; basePrice: any; soldBy?: unknown }>(existingProducts.map(p => [p.productCode, p]));

    /*
     * A ProductKey that has been imported before is not new.
     *
     * Without this the importer could not recognise its own work: the same file uploaded
     * twice reported "2 new products" the second time, because the rows carry the
     * merchant's key and the products carry a generated code. Storing the key on import is
     * what closes that, and it is the whole basis of the promise that re-running a file is
     * safe.
     */
    const keys = [...groups.values()].filter(g => !g.isExisting).map(g => g.key);
    const byImportKey = keys.length
      ? await prisma.product.findMany({
          // Not a product in the bin (2 Dec 2026): the same sheet imported after binning used to "update" the binned
          // product -- nothing appeared, and the shop could not tell why. A binned product is gone; the rows are new.
          where: { clientId, importKey: { in: keys }, trashedAt: null },
          select: { id: true, productCode: true, importKey: true, soldBy: true }
        })
      : [];
    const productByImportKey = new Map(byImportKey.map(p => [p.importKey!, p]));

    // Re-label: a key we have seen before behaves exactly like a known product code.
    for (const group of groups.values()) {
      if (!group.isExisting && productByImportKey.has(group.key)) {
        const found = productByImportKey.get(group.key)!;
        group.isExisting = true;
        group.resolvedCode = found.productCode;
        productByCode.set(found.productCode, { id: found.id, productCode: found.productCode, title: '', basePrice: null as any, soldBy: found.soldBy });
      }
    }

    // Explicit SKUs from the file, plus the ones a blank cell will resolve to for products
    // we already know about.
    const derived: string[] = [];
    for (const group of groups.values()) {
      const known = group.isExisting ? productByCode.get(group.resolvedCode ?? group.key) : undefined;
      if (!known) continue;
      for (const r of group.rows) {
        if (!r.sku?.trim()) derived.push(this.buildSku(known.productCode, r.color, r.size));
      }
    }
    const skus = [...rows.map(r => r.sku?.trim()).filter(Boolean) as string[], ...derived];
    const existingVariants = skus.length
      ? await prisma.productVariant.findMany({
          // Ignoring case: a scan does, so KS-104 and ks-104 must never become two pieces.
          where: { clientId, sku: { in: skus, mode: 'insensitive' } },
          select: { id: true, sku: true, productId: true, size: true, colorName: true, sellingPrice: true, costPrice: true, reorderLevel: true, product: { select: { priceOwner: true, soldBy: true, title: true, productCode: true, trashedAt: true } } }
        })
      : [];
    const variantBySku = new Map(existingVariants.map(v => [skuKey(v.sku), v]));
    // A SKU that is another piece's barcode or item code here: a scan of it would find two pieces.
    const typed = skus.filter(Boolean);
    const otherCodes = typed.length ? await prisma.productVariant.findMany({
      where: { clientId, OR: [{ barcode: { in: typed, mode: 'insensitive' } }, { variantCode: { in: typed, mode: 'insensitive' } }] },
      select: { sku: true, barcode: true, variantCode: true, product: { select: { title: true } } }
    }) : [];
    const ownerOfCode = new Map(otherCodes.flatMap(v => [v.barcode, v.variantCode].filter(Boolean).map(c => [skuKey(c!), v] as const)));

    let newProducts = 0, newVariants = 0, updatedVariants = 0, unchangedVariants = 0;
    const touchedExistingProducts = new Set<string>();
    const seenSkus = new Set<string>();

    /*
     * The names this shop already uses, so the file can say "you already have one of these".
     *
     * Scoped to this client, like every other lookup here. Fetched once rather than per group:
     * a file of 300 products would otherwise be 300 queries to answer a warning.
     */
    const existingTitles = new Set(
      (await prisma.product.findMany({
        where: { clientId, trashedAt: null },
        select: { title: true }
      })).map(p => this.normaliseKey(p.title)!).filter(Boolean)
    );
    /** Titles this file itself creates, so two new products with one name are caught too. */
    const newTitles = new Map<string, string>();

    for (const group of groups.values()) {
      const product = group.isExisting ? productByCode.get(group.resolvedCode ?? group.key) : undefined;
      /*
       * Within one product, size + colour IS the variant.
       *
       * A blank SKU is derived from productCode-COLOUR-SIZE, so two rows of the same product
       * with the same size and no colour resolve to the same SKU -- and [clientId, sku] is
       * unique, so the second insert would fail at apply time. The preview said "2 new
       * variants, ready to import", which is the one thing it must never do: promise
       * something that will not happen.
       *
       * Checked on the pair rather than on the derived SKU so it reads as what it is, and so
       * it holds for rows that supply a size and colour but no SKU under an existing product
       * too.
       */
      const seenPairs = new Set<string>();

      if (group.isExisting && !product) {
        // Deliberately an error, not a create. A typo in a product code must not quietly
        // produce a second product -- the merchant would end up with two of everything and
        // no obvious moment where it happened.
        for (const r of group.rows) {
          errors.push({ rowNumber: r.rowNumber, message: `ProductCode ${group.key} does not exist. Check the code, or leave it blank and use a ProductKey to create a new product.` });
        }
        continue;
      }

      if (!group.isExisting) {
        const withTitle = group.rows.find(r => r.title?.trim());
        const withCategory = group.rows.find(r => r.category?.trim());
        const withPrice = group.rows.find(r => this.num(r.basePrice) !== undefined);
        if (!withTitle) {
          errors.push({ rowNumber: group.rows[0].rowNumber, message: `New product "${group.key}" has no Title on any of its rows.` });
          continue;
        }
        if (!withCategory || !CATEGORIES.includes(withCategory.category!.trim().toUpperCase())) {
          errors.push({ rowNumber: group.rows[0].rowNumber, message: `New product "${group.key}" needs a Category, one of: ${CATEGORIES.join(', ')}.` });
          continue;
        }
        if (!withPrice) {
          errors.push({ rowNumber: group.rows[0].rowNumber, message: `New product "${withTitle.title!.trim()}" has no price (BasePrice) on any of its rows.` });
          continue;
        }

        /*
         * A name that is already taken.
         *
         * The title is NOT identity here -- ProductKey is -- and that is the right model: a
         * shop can genuinely stock two different "Red Silk Saree". But it is also exactly what
         * happens when somebody forgets to put the ProductCode on rows meant to UPDATE an
         * existing product: the file quietly creates a second one, and the shopkeeper has two
         * of everything with no moment where it went wrong.
         *
         * So: a warning, never an error. The merchant is told and decides.
         */
        const title = withTitle.title!.trim();
        const titleKey = this.normaliseKey(title)!;
        const clash = newTitles.get(titleKey);
        if (clash) {
          warnings.push({
            rowNumber: withTitle.rowNumber,
            message: `"${title}" is created twice by this file, under ProductKey "${clash}" and "${group.key}". If these are the same saree, give both rows one ProductKey.`
          });
        } else if (existingTitles.has(titleKey)) {
          warnings.push({
            rowNumber: withTitle.rowNumber,
            message: `You already have a product called "${title}". This adds a second one. To update the one you have, export it and use its ProductCode.`
          });
        }
        newTitles.set(titleKey, group.key);

        newProducts++;
      }

      for (const row of group.rows) {
        if (!row.sku?.trim()) {
          const pair = `${(row.size || '').trim().toLowerCase()}|${(row.color || '').trim().toLowerCase()}`;
          if (seenPairs.has(pair)) {
            const describe = [row.size?.trim(), row.color?.trim()].filter(Boolean).join(' / ') || 'no size and no colour';
            errors.push({
              rowNumber: row.rowNumber,
              message: `This product already has a "${describe}" row in this file. Give the rows different sizes or colours, or set an SKU on each.`
            });
            continue;
          }
          seenPairs.add(pair);
        }

        /*
         * A blank SKU still names a specific variant.
         *
         * apply() derives it as productCode-COLOUR-SIZE, so for a product we already know,
         * the plan can derive exactly the same string and discover that the variant exists.
         * Without this the preview reported "2 new variants" for a file it would in fact
         * have updated -- the import was safe, but the report was not honest about it, and
         * a report nobody can trust is worse than no report.
         *
         * Only for known products: a brand-new one has no code yet, and everything under it
         * genuinely is new.
         */
        const sku = row.sku?.trim()
          || (product ? this.buildSku(product.productCode, row.color, row.size) : undefined);

        if (row.sku && CUT_BY_EXCEL.test(row.sku.trim())) {
          errors.push({ rowNumber: row.rowNumber, message: `Excel has cut this SKU short: "${row.sku.trim()}". Your old stickers would not scan. In Excel, select the SKU column, choose Format Cells > Text, type the full number again, and save.` });
          continue;
        }

        if (sku && seenSkus.has(skuKey(sku))) {
          errors.push({ rowNumber: row.rowNumber, message: `SKU ${sku} appears more than once in this file.` });
          continue;
        }
        if (sku) seenSkus.add(skuKey(sku));

        const existing = sku ? variantBySku.get(skuKey(sku)) : undefined;
        const twin = row.sku?.trim() ? ownerOfCode.get(skuKey(row.sku)) : undefined;
        if (twin && skuKey(twin.sku) !== skuKey(row.sku!)) {
          warnings.push({ rowNumber: row.rowNumber, message: `SKU ${sku} is also the barcode or item code of "${twin.product.title}". Scanning it will show both, to pick from.` });
        }

        if (existing) {
          if (product && existing.productId !== product.id) {
            errors.push({ rowNumber: row.rowNumber, message: `SKU ${sku} already belongs to a different product${existing.product.title ? ` ("${existing.product.title}")` : ''}.` });
            continue;
          }
          if (!product && existing.product.trashedAt) {
            errors.push({ rowNumber: row.rowNumber, message: `SKU ${sku} is on "${existing.product.title}", which is in the Recycle Bin. Restore it there, or delete it forever, then choose this file again.` });
            continue;
          }
          if (!product) {
            errors.push({ rowNumber: row.rowNumber, message: `SKU ${sku} already exists, on "${existing.product.title}". To update that product, put its ProductCode (${existing.product.productCode}) on this row. If this is another piece, give it its own SKU.` });
            continue;
          }
          /*
           * Quantity is OPENING stock, and an existing variant has already opened.
           *
           * If every run posted the quantity again, re-uploading a file would not duplicate
           * products -- it would silently double the stock, which is worse, because nothing
           * on screen contradicts it until somebody counts the shelf. Changing the stock of
           * variants that already exist is what Import Updates is for, and it says so.
           */
          // A boutique item's price may be changed by file too (27 Nov 2026); the boutique app is told when it is applied.
          // Prices in the file are what a shopper reads: per METRE for cloth, stored per cm (2 Dec 2026). Compared so.
          const f = factorOf((existing as any).product?.soldBy);
          const shown = (v: unknown) => Math.round(Number(v ?? NaN) * f * 100) / 100;
          const changes = repriced.has(existing.id) ||
            (this.num(row.sellingPrice) !== undefined && shown(existing.sellingPrice) !== this.num(row.sellingPrice)) ||
            (this.num(row.costPrice) !== undefined && shown(existing.costPrice) !== this.num(row.costPrice)) ||
            (this.num(row.reorderLevel) !== undefined && existing.reorderLevel !== this.num(row.reorderLevel));
          if (changes) { updatedVariants++; touchedExistingProducts.add(existing.productId); }
          else unchangedVariants++;

          if (this.num(row.quantity) !== undefined && this.num(row.quantity)! > 0) {
            warnings.push({
              rowNumber: row.rowNumber,
              message: `${sku} already exists, so its Quantity is ignored — importing it again would add the stock a second time. Use Import Updates to change stock.`
            });
          }
        } else {
          if (!row.size?.trim() && !row.color?.trim()) {
            errors.push({ rowNumber: row.rowNumber, message: 'A new variant needs at least a Size or a Colour.' });
            continue;
          }
          newVariants++;
          // A new size or colour of a product already here brings stock too: its store is checked the same way.
          if (row.productCode && (this.num(row.quantity) ?? 0) > 0) sendStock(row);
          if (product) touchedExistingProducts.add(product.id);
        }

        // ── Text that is too long to be a name ──────────────────────────────
        //
        // Postgres text has no limit, so a pasted paragraph is stored happily and then
        // breaks every screen that renders it. Caught here rather than discovered later
        // on a product card.
        for (const [label, value] of [
          ['Title', row.title], ['Color', row.color], ['Size', row.size],
          ['DressType', row.dressType], ['Fabric', row.fabric], ['Brand', row.brand], ['SKU', row.sku]
        ] as const) {
          if (typeof value === 'string' && value.trim().length > this.MAX_TEXT) {
            errors.push({ rowNumber: row.rowNumber, message: `${label} is ${value.trim().length} characters. Keep it under ${this.MAX_TEXT}.` });
          }
        }

        // ── Photo links: checked now, fetched after the import ──────────────
        //
        // Only the shape is checked here (a web link, https). Whether the picture is really there is
        // only known when it is fetched, one by one after the import, each with its own result.
        if (row.photos !== undefined && row.photos !== null) {
          const links = Array.isArray(row.photos) ? row.photos.map(u => String(u ?? '').trim()).filter(Boolean) : null;
          if (!links) errors.push({ rowNumber: row.rowNumber, message: 'Photos must be web links or photo file names.' });
          else {
            if (links.length > MAX_PHOTO_LINKS) errors.push({ rowNumber: row.rowNumber, message: `${links.length} photos on one row. Keep it to ${MAX_PHOTO_LINKS}.` });
            for (const link of links) {
              let ok = isPhotoFileName(link);
              if (!ok) { try { const u = new URL(link); ok = u.protocol === 'https:' || isTestOrigin(u); } catch { /* not a link */ } }
              if (!ok && /\.(heic|heif)$/i.test(link)) { errors.push({ rowNumber: row.rowNumber, message: `"${link.slice(0, 60)}" is an iPhone HEIC photo. Share it as a JPEG (or set the camera to "Most Compatible"), and put the .jpg name here.` }); break; }
              if (!ok) { errors.push({ rowNumber: row.rowNumber, message: `"${link.slice(0, 60)}" is not a photo. Put a web link (https://...) or the photo's file name (like KS-104-1.jpg).` }); break; }
            }
          }
        }

        // ── Numbers must be numbers of the right shape ──────────────────────
        //
        // The same rules bulkUpdateVariantSchema enforces, because a file should not be
        // able to write through this endpoint what the other one would refuse. Left
        // unchecked these do not bounce off the database politely: quantity and
        // reorderLevel are integer columns, so 2.5 is truncated or throws at apply time,
        // and a negative price is simply stored and then shown to customers.
        for (const [label, value, rule] of [
          ['Quantity', row.quantity, 'int>=0'],
          ['ReorderLevel', row.reorderLevel, 'int>=0'],
          ['BasePrice', row.basePrice, 'money>0'],
          ['SellingPrice', row.sellingPrice, 'money>0'],
          ['CostPrice', row.costPrice, 'money>=0']
        ] as const) {
          const n = this.num(value);
          /*
           * Cloth by the metre (2 Dec 2026): its price is stored per cm to 2 decimals, so a metre price must be whole
           * rupees (Rs 455, not Rs 455.50) -- and per kg, whole tens. Said, rather than rounded without a word.
           */
          const unitF = factorOf(product?.soldBy);
          if (n !== undefined && unitF > 1 && (label === 'SellingPrice' || label === 'CostPrice')
            && Math.abs(Math.round((n / unitF) * 100) / 100 * unitF - n) > 1e-6) {
            errors.push({ rowNumber: row.rowNumber, message: `${label} is per ${unitF === 100 ? 'metre' : 'kg'} for this cloth and must be a whole ${unitF === 100 ? 'rupee amount' : 'multiple of 10'} (like ${unitF === 100 ? Math.round(n) : Math.round(n / 10) * 10}), not ${n}.` });
            continue;
          }
          // Words where a number belongs ("twelve") used to be dropped on the way in, and a missing
          // number means "leave this alone" -- so the pieces silently never arrived. Named instead.
          if (n === undefined) {
            if (value !== undefined && value !== null && String(value).trim() !== '') {
              errors.push({ rowNumber: row.rowNumber, message: `${label} must be a number, not "${String(value).slice(0, 20)}".` });
            }
            continue;
          }
          if (rule === 'int>=0') {
            if (!Number.isInteger(n)) errors.push({ rowNumber: row.rowNumber, message: `${label} must be a whole number, not ${n}.` });
            else if (n < 0) errors.push({ rowNumber: row.rowNumber, message: `${label} cannot be negative.` });
          } else if (rule === 'money>0') {
            if (n <= 0) errors.push({ rowNumber: row.rowNumber, message: `${label} must be more than zero.` });
            else if (!isWholePaise(n)) errors.push({ rowNumber: row.rowNumber, message: `${label} goes to the paisa: use at most 2 digits after the point, not ${n}.` });
          } else {
            if (n < 0) errors.push({ rowNumber: row.rowNumber, message: `${label} cannot be negative.` });
            else if (!isWholePaise(n)) errors.push({ rowNumber: row.rowNumber, message: `${label} goes to the paisa: use at most 2 digits after the point, not ${n}.` });
          }
        }

        // ── Warnings ────────────────────────────────────────────────────────
        const qty = this.num(row.quantity);
        const cost = this.num(row.costPrice);
        const isNewVariant = !existing;
        if (isNewVariant && qty !== undefined && qty > 0 && cost === undefined) {
          // Not pedantry. Stock that enters valued at zero drags the weighted average cost
          // down, and the first purchase order is then averaged against a number that was
          // never true -- which once priced a 4,999 saree at 98 rupees.
          warnings.push({ rowNumber: row.rowNumber, message: 'Quantity with no CostPrice. This stock will enter valued at zero, which skews the cost average on your first purchase order.' });
        }
      }
    }

    /*
     * What a new product is when it arrives, said before the button is pressed.
     *
     * A file carries no photographs, so imported products are created as drafts -- a
     * storefront listing with no picture is worse than one not yet listed. That is the right
     * behaviour and the wrong secret: somebody imports two hundred sarees, goes to look at
     * the shop, and finds nothing there. Row 0 means "this is about the file", the same
     * convention the permission refusals use.
     */
    for (const id of bases.keys()) touchedExistingProducts.add(id);
    // A price is what a customer pays, so a change is said before it is made.
    if (repriced.size) {
      const [first] = repriced.values();
      const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;
      warnings.unshift({ rowNumber: 0, message: `${repriced.size === 1 ? 'The price of 1 piece changes' : `The price of ${repriced.size} pieces changes`}: "${first.title}", ${rupees(first.from)} to ${rupees(first.to)}${repriced.size > 1 ? ', and more' : ''}.` });
    }
    if (newProducts > 0 && errors.length === 0) {
      warnings.push({
        rowNumber: 0,
        message: addsPhotos
          ? `${newProducts} new ${newProducts === 1 ? 'product arrives as a draft. Its photos' : 'products arrive as drafts. Their photos'} are added straight after; then publish the ones with photos.`
          : `${newProducts} new ${newProducts === 1 ? 'product arrives as a draft, with no photos yet. Add its photos' : 'products arrive as drafts, with no photos yet. Add their photos'} next (a folder named by SKU works), then publish.`
      });
    }

    return {
      summary: {
        newProducts,
        newVariants,
        updatedProducts: touchedExistingProducts.size,
        updatedVariants,
        unchangedVariants
      },
      errors,
      warnings,
      stockTo: [...stockTo],
      fingerprint: this.fingerprintOf(sent),
      canApply: errors.length === 0
    };
  }

  /**
   * Writes the file.
   *
   * Re-plans first and refuses on any error or on a fingerprint that does not match the
   * preview, so an apply can never be the first time these rows were examined.
   */
  async apply(
    clientId: string,
    sent: ImportRow[],
    heldPermissions: string[],
    userId: string | undefined,
    fingerprint: string,
    chosenLocationId?: string | null
  ) {
    const plan = await this.plan(clientId, sent, heldPermissions, chosenLocationId);
    const { rows, bases, repriced } = await this.settlePrices(clientId, await this.nameKnownRows(clientId, sent));

    if (plan.fingerprint !== fingerprint) {
      throw { statusCode: 409, message: 'This file has changed since it was previewed. Upload it again to see what it would do.' };
    }
    if (!plan.canApply) {
      throw { statusCode: 400, message: 'This file still has errors. Fix them and preview again.' };
    }

    const importId = `IMP-${Date.now().toString(36).toUpperCase()}`;
    const places = await this.stockPlaces(clientId);
    if (!places.length) throw { statusCode: 400, message: 'This shop has no stock location, so imported stock has nowhere to go.' };

    const swatches = await this.swatchesFor(clientId);
    const shopLevel = await lowStockAtOf(clientId);

    // Group again, this time to write.
    const groups = new Map<string, { key: string; isExisting: boolean; rows: ImportRow[] }>();
    for (const row of rows) {
      const code = row.productCode?.trim();
      const key = this.normaliseKey(row.productKey);
      const id = code ? `code:${code}` : `key:${key}`;
      if (!groups.has(id)) groups.set(id, { key: code || key!, isExisting: !!code, rows: [] });
      groups.get(id)!.rows.push(row);
    }

    let createdProducts = 0, createdVariants = 0, updatedVariants = 0, stockMovements = 0;
    /** Every product this file touched, so the screen can offer "Add their photos". */
    const productIds = new Set<string>();
    /**
     * The sheet's photo links, by product and colour, handed back rather than fetched here: one slow
     * or dead link must not hold the import's transactions open, and each gets its own result on screen.
     */
    const photoLinks = new Map<string, { productId: string; colour: string | null; urls: string[]; files: string[] }>();
    /** Existing items whose reorder level this file sets. */
    const newLevels: string[] = [];

    for (const group of groups.values()) {
      // One transaction per PRODUCT, not per file.
      //
      // A file of three hundred sarees should not be one transaction: it would hold locks
      // across the whole import and, on a pooled connection, is exactly the shape that times
      // out halfway and leaves nothing. Per product, a failure costs one product -- and
      // because the importer is keyed on ProductCode and SKU, re-running the file finishes
      // the job instead of duplicating it.
      await prisma.$transaction(async (tx) => {
        let productId: string;
        let productCode: string;

        // A key this shop has imported before names a product that already exists, so the
        // same file run twice updates rather than duplicates.
        const found = group.isExisting
          ? await tx.product.findFirst({ where: { clientId, productCode: group.key }, select: { id: true, productCode: true, soldBy: true } })
          : await tx.product.findFirst({ where: { clientId, importKey: group.key, trashedAt: null }, select: { id: true, productCode: true, soldBy: true } });
        // A binned product still holding this key (one key per shop) hands it over to the new product; it stays in the
        // bin, it only stops being "the product this sheet row makes".
        if (!found && !group.isExisting) {
          await tx.product.updateMany({ where: { clientId, importKey: group.key, trashedAt: { not: null } }, data: { importKey: null } });
        }
        // Prices in the file are per metre for cloth (stored per cm): back to the stored unit. A new product is by the piece.
        const unitF = factorOf(found?.soldBy);
        const toStored = (v: number) => new Prisma.Decimal(Math.round((v / unitF) * 100) / 100);

        if (found) {
          productId = found.id;
          productCode = found.productCode;
          const newBase = bases.get(found.id);
          if (newBase !== undefined) {
            const was = await tx.product.findUniqueOrThrow({ where: { id: found.id }, select: { basePrice: true } });
            const basePrice = toStored(newBase);
            await guardProductPrice(clientId, found.id, { basePrice }, tx as any);
            // Pieces of our own sheet that follow the product's price without being named in the file (settlePrices).
            if (group.rows.some(r => !r.autoKey)) await tx.productVariant.updateMany({ where: { clientId, productId: found.id, id: { in: [...repriced.keys()] }, sellingPrice: was.basePrice }, data: { sellingPrice: basePrice } });
            await tx.product.update({ where: { id: found.id }, data: { basePrice } });
          }
        } else if (group.isExisting) {
          return; // planned against, cannot happen; skip rather than throw
        } else {
          const seed = group.rows.find(r => r.title?.trim())!;
          const cat = group.rows.find(r => r.category?.trim())!.category!.trim().toUpperCase();
          const price = group.rows.map(r => this.num(r.basePrice)).find(v => v !== undefined)!;
          const code = await generateSequentialCode(clientId, 'PRD', 'PRODUCT');
          const slug = `${seed.title!.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '')}-${code.toLowerCase()}`;

          const created = await tx.product.create({
            data: {
              clientId, productCode: code, slug,
              title: seed.title!.trim(),
              description: group.rows.find(r => r.description?.trim())?.description?.trim() || null,
              category: cat as any,
              // READY_TO_WEAR because an imported row describes a garment that exists and
              // has a quantity. CUSTOM is made to order and has no stock to import.
              productType: 'READY_TO_WEAR',
              dressType: group.rows.find(r => r.dressType?.trim())?.dressType?.trim() || null,
              fabric: group.rows.find(r => r.fabric?.trim())?.fabric?.trim() || null,
              craft: group.rows.find(r => r.craft?.trim())?.craft?.trim() || null,
              occasions: [...new Set(String(group.rows.find(r => r.occasion?.trim())?.occasion ?? '').split(/[,;]+/).map(x => x.trim()).filter(Boolean))].slice(0, 10),
              brand: group.rows.find(r => r.brand?.trim())?.brand?.trim() || null,
              basePrice: new Prisma.Decimal(price),
              // Kept so a re-run of this file finds this product instead of making another.
              importKey: group.key,
              // DRAFT on purpose: an imported product has no photographs yet, and a
              // storefront listing with no picture is worse than one not yet listed. The
              // merchant publishes when it is ready.
              status: 'DRAFT'
            },
            select: { id: true, productCode: true }
          });
          productId = created.id;
          productCode = created.productCode;
          createdProducts++;
        }

        productIds.add(productId);
        for (const row of group.rows) {
          // A row with a colour: the photos show that colour (every size of it). Without: the piece.
          const links = Array.isArray(row.photos) ? row.photos.map(u => String(u ?? '').trim()).filter(Boolean) : [];
          if (links.length) {
            const colour = row.color?.trim() || null;
            const k = `${productId}|${(colour ?? '').toLowerCase()}`;
            const set = photoLinks.get(k) ?? { productId, colour, urls: [], files: [] };
            for (const u of links) {
              // A file name is the owner's photo on their computer, uploaded by the browser after this; a link is fetched.
              const list = isPhotoFileName(u) ? set.files : set.urls;
              if (!list.some(x => x.toLowerCase() === u.toLowerCase())) list.push(u);
            }
            photoLinks.set(k, set);
          }
          const sku = row.sku?.trim() || this.buildSku(productCode, row.color, row.size);
          const existing = await tx.productVariant.findFirst({ where: { clientId, sku: { equals: literal(sku), mode: 'insensitive' } }, select: { id: true, barcode: true } });

          let variantId: string;

          if (existing) {
            const data: Prisma.ProductVariantUncheckedUpdateInput = {};
            // Only what the file actually supplied. A blank cell leaves the value alone.
            if (this.num(row.sellingPrice) !== undefined) data.sellingPrice = toStored(this.num(row.sellingPrice)!);
            if (this.num(row.costPrice) !== undefined) data.costPrice = toStored(this.num(row.costPrice)!);
            if (this.num(row.reorderLevel) !== undefined) {
              data.reorderLevel = this.num(row.reorderLevel)!;
              newLevels.push(existing.id);
            }
            // A piece an earlier import brought in without a barcode gets it now.
            if (!existing.barcode) await tx.productVariant.update({ where: { id: existing.id }, data: { barcode: await newVariantBarcode(tx), barcodeType: 'INTERNAL_CODE128' } });
            if (Object.keys(data).length) {
              await guardVariantPrice(clientId, { id: existing.id }, data as any, tx as any);
              await tx.productVariant.update({ where: { id: existing.id }, data });
            }
            if (Object.keys(data).length || repriced.has(existing.id)) updatedVariants++;
            variantId = existing.id;
          } else {
            const variantCode = await generateSequentialCode(clientId, 'VAR', 'VARIANT', tx as any);
            const created = await tx.productVariant.create({
              data: {
                clientId, productId, sku, variantCode,
                // Our own barcode for new labels; the shop's old stickers hold the SKU and scan too.
                barcode: await newVariantBarcode(tx), barcodeType: 'INTERNAL_CODE128',
                size: row.size?.trim() || null,
                colorName: row.color?.trim() || null,
                // The swatch, when the shop's own palette knows this colour by name. A
                // variant added through the form carries one; one added by import did not, so
                // the same "Royal Blue" drew a dot on one screen and nothing on another. A
                // colour the palette has never heard of is left without one rather than
                // guessed at -- see lib/colorNames for why an invented colour is worse.
                ...(swatches.get(this.normaliseKey(row.color) ?? '') ? { hexCode: swatches.get(this.normaliseKey(row.color)!)! } : {}),
                ...(this.num(row.sellingPrice) !== undefined ? { sellingPrice: toStored(this.num(row.sellingPrice)!) } : {}),
                ...(this.num(row.costPrice) !== undefined ? { costPrice: toStored(this.num(row.costPrice)!) } : {}),
                reorderLevel: this.num(row.reorderLevel) ?? shopLevel
              },
              select: { id: true }
            });
            variantId = created.id;
            createdVariants++;
          }

          // ── Opening stock, as a movement ────────────────────────────────
          //
          // Never written straight onto the stock row. Stock in a real system does not
          // simply exist, it arrives, and the ledger has to say why -- otherwise Inventory
          // History shows a balance nobody can account for. Carrying the import's id means
          // every imported unit is traceable to the file that created it.
          // Opening stock only. See the note in plan(): posting it on every run would
          // double the shelf every time somebody re-uploaded their file.
          const qty = this.num(row.quantity);
          if (!existing && qty !== undefined && qty > 0) {
            await inventoryMutationService.applyMovement({
              clientId, variantId, locationId: this.placeFor(row, places, chosenLocationId)!.id,
              movementType: 'IN', reason: 'INITIAL_STOCK',
              quantityDelta: qty,
              unitCost: this.num(row.costPrice),
              notes: `Imported (${importId})`,
              referenceType: 'IMPORT', referenceId: importId,
              createdBy: userId, tx
            });
            stockMovements++;
          }
        }
      }, { timeout: 30000 });
    }

    // A new reorder level on an item that already had stock raises or clears its alerts in every
    // store, and no stock moved to make anything look. Re-checked once for all of them, after the
    // file is in; never allowed to fail an import that has already been applied.
    if (newLevels.length) {
      await InventoryAlertService.recheckVariants(prisma, clientId, newLevels)
        .catch(err => console.error('[productImport] stock alerts could not be re-checked', err));
    }
    // New colours of boutique items, and every new product of a shop handed to the boutique app, reach it (27 Nov 2026).
    if (createdVariants) {
      const { shareNewWithBoutique } = await import('./boutique/index');
      for (const pid of productIds) await shareNewWithBoutique(clientId, pid);
    }

    /*
     * Each photo set with what the browser needs to upload a dropped file onto it (2 Dec 2026): every size of that
     * colour (all of the product's when no colour), the product's name and status (to offer publishing drafts that now
     * have photos), and whether it has photos already (only a product with none gets a main photo from the sheet).
     * More than MAX_PHOTOS_PER_SET in one set are left out and COUNTED, so the screen says so instead of silently.
     */
    const sets = [...photoLinks.values()];
    const products = sets.length ? await prisma.product.findMany({
      where: { clientId, id: { in: [...new Set(sets.map(s => s.productId))] } },
      select: { id: true, title: true, status: true, dressType: true, _count: { select: { images: true } }, variants: { select: { id: true, colorName: true } },
        images: { where: { generated: false }, select: { fileName: true } } }
    }) : [];
    // A photo named again (the same sheet and folder imported twice) is already on the product: said, not uploaded
    // again. Compared by name without its ending, since a big photo is stored shrunk as .webp under the same name.
    const stem = (n: string | null) => String(n ?? '').toLowerCase().replace(/\.[a-z0-9]+$/, '');
    const byId = new Map(products.map(p => [p.id, p]));
    return {
      importId, createdProducts, createdVariants, updatedVariants, stockMovements,
      productIds: [...productIds],
      photoLinks: sets.map(set => {
        const p = byId.get(set.productId);
        const want = (set.colour ?? '').toLowerCase();
        const variantIds = want
          ? (p?.variants ?? []).filter(v => (v.colorName ?? '').trim().toLowerCase() === want).map(v => v.id)
          : noColourTargets(p?.variants ?? []);
        const urls = set.urls.slice(0, MAX_PHOTOS_PER_SET);
        const files = set.files.slice(0, Math.max(0, MAX_PHOTOS_PER_SET - urls.length));
        const have = new Set((p?.images ?? []).map(i => stem(i.fileName)));
        return {
          productId: set.productId, colour: set.colour, urls, files, variantIds,
          already: files.filter(f => have.has(stem(f))),
          productTitle: p?.title ?? null, productStatus: p ? String(p.status) : null, hasPhotos: (p?._count.images ?? 0) > 0,
          dressType: p?.dressType ?? null,   // so the catalog views can start after the photos, as on Add product
          leftOut: set.urls.length + set.files.length - urls.length - files.length
        };
      })
    };
  }

  /**
   * The same SKU rule the rest of the app uses, so an imported variant is indistinguishable
   * from one added by hand. Never invents a prefix -- the product code is always present.
   */
  /**
   * Every colour name this shop knows, and the colour it stands for.
   *
   * Covers base colours and their named shades alike, because a spreadsheet says "Royal Blue"
   * without caring which of the two it is. Built once per import rather than per row.
   */
  private async swatchesFor(clientId: string): Promise<Map<string, string>> {
    const colors = await prisma.clientCatalogItem.findMany({
      where: { clientId, type: 'COLOR', isActive: true },
      select: { label: true, metadata: true }
    });

    const map = new Map<string, string>();
    for (const color of colors) {
      const meta = readColorMetadata(color.metadata, color.label);
      if (!meta) continue;
      const base = this.normaliseKey(color.label);
      // First wins, so a shade never displaces the base colour it belongs to.
      if (base && !map.has(base)) map.set(base, meta.hex);
      for (const shade of meta.shades) {
        const key = this.normaliseKey(shade.name);
        if (key && !map.has(key)) map.set(key, shade.hex);
      }
    }
    return map;
  }

  private buildSku(productCode: string, color?: string, size?: string): string {
    const safe = (v: string | undefined, len: number) =>
      (v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, len);
    // A colour's part as the app makes it (frontend utils/skuUtils colourPart): Dark Red DRED, not DAR (20 Dec 2026).
    const words = (color || '').toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
    const part = !words.length ? '' : words.length === 1 ? words[0].slice(0, 3)
      : (words.slice(0, -1).map(w => w[0]).join('') + words[words.length - 1].slice(0, 3)).slice(0, 6);
    return `${productCode}-${part || 'STD'}-${safe(size, 8) || 'STD'}`;
  }

  /**
   * The shop's products in the import's OWN layout (2 Dec 2026), so "download, edit, import back" works: one row per
   * size and colour, ProductCode and SKU filled in (re-importing updates them, never duplicates), prices as a shopper
   * reads them (per metre for cloth), Photos left empty for new photos to be named. No stock column: an import never
   * changes the stock of what exists (Import Updates does). Binned products, and products with no sizes yet, are left
   * out. Capped at the import's own row limit, so what comes out can always go back in.
   */
  async exportRows(clientId: string) {
    const products = await prisma.product.findMany({
      where: { clientId, trashedAt: null },
      orderBy: { productCode: 'asc' },
      select: {
        productCode: true, title: true, description: true, category: true, dressType: true, fabric: true, craft: true, brand: true,
        basePrice: true, soldBy: true,
        variants: { orderBy: [{ colorName: 'asc' }, { size: 'asc' }], select: { sku: true, size: true, colorName: true, sellingPrice: true, costPrice: true, reorderLevel: true } }
      }
    });
    const money = (v: unknown, f: number) => (v === null || v === undefined ? '' : String(Math.round(Number(v) * f * 100) / 100));
    const rows: Record<string, string>[] = [];
    let leftOut = 0;
    for (const p of products) {
      const f = factorOf(p.soldBy);
      const head = {
        ProductCode: p.productCode, ProductKey: '', Title: p.title, Category: String(p.category), DressType: p.dressType ?? '',
        Fabric: p.fabric ?? '', Craft: p.craft ?? '', Brand: p.brand ?? '', BasePrice: money(p.basePrice, f)
      };
      /*
       * A product with no sizes yet is left out: there is nothing on it an import edits, and its row (no SKU) imported
       * back would ADD a blank size -- "download, then import back unchanged" must change nothing.
       */
      for (const v of p.variants) {
        if (rows.length >= MAX_ROWS) { leftOut++; continue; }
        rows.push({
          ...head, SKU: v.sku, Size: v.size ?? '', Color: v.colorName ?? '',
          CostPrice: money(v.costPrice, f), SellingPrice: money(v.sellingPrice, f), ReorderLevel: v.reorderLevel != null ? String(v.reorderLevel) : '',
          Photos: ''
        });
      }
    }
    return { rows, leftOut };
  }
}

export const productImportService = new ProductImportService();
