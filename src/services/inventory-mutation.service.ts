import { onStockMovement as followSupplierCredit } from './supplier-credit/ledger';
import { prisma } from '../lib/prisma';
import { TransactionType, InventoryReason, Prisma } from '@prisma/client';
import { InventoryAlertService } from './inventory-alert.service';
import { storefrontEventService } from './storefront-event.service';
import { afterCommit } from '../lib/afterCommit';
import { applyShelfLegs } from './shelves/legs';
import { isMeasured, quantityProblem } from '../lib/units';

/**
 * Fire-and-forget, on purpose, and only once the transaction has committed.
 *
 * afterCommit rather than setImmediate: inside a caller's transaction -- a dispatch, a counter
 * sale -- the next tick came before the commit, so the storefront read the stock as it was before
 * the sale or heard about a change that was then rolled back (see lib/afterCommit). Nothing here is
 * allowed to reject into the movement. Failures are logged inside storefrontEventService and
 * recovered by the storefront's own incremental sync.
 */
function queueStorefrontNotification(clientId: string, variantId: string, previousQuantity: number) {
  afterCommit(() => {
    void storefrontEventService.stockUpdated(clientId, variantId, previousQuantity)
      .catch(err => console.error('[StorefrontEvents] stockUpdated failed', err));
  });
}

interface MovementInput {
  /** Record the movement even if it takes the count below zero. See applyMovement. */
  allowNegative?: boolean;
  clientId: string;
  variantId: string;
  locationId: string; // NEW: Required for multi-location
  movementType: TransactionType;
  reason: InventoryReason;
  quantityDelta: number; // positive for IN, negative for OUT
  unitCost?: number; // Needed for PURCHASE_RECEIPT or STOCK_IN to calculate WAC
  notes?: string;
  referenceType?: string;
  referenceId?: string;
  createdBy?: string;
  // Pass the caller's own transaction client here when applyMovement is invoked
  // from inside an already-open prisma.$transaction. Opening a second, independent
  // transaction from within another one is a connection-pool deadlock risk against
  // pooled Postgres (observed in practice as "Unable to start a transaction in the
  // given time") — always thread the outer `tx` through instead of nesting.
  tx?: Prisma.TransactionClient;
  /**
   * Shelves a person named for this movement: a put-away, a move, a pick. Positive puts pieces on a
   * shelf, negative takes them off. Leave it out and the shelf rule decides (services/shelves/plan.ts).
   */
  spots?: { spotId: string; quantity: number }[];
  /** A boutique movement: what the boutique called it, its order and the person (PLAN-boutique-sync.md). */
  boutique?: { kind: string; orderRef?: string | null; actorName?: string | null; meta?: Record<string, unknown> };
}

export class InventoryMutationService {
  async applyMovement(input: MovementInput) {
    const {
      clientId, variantId, locationId, movementType, reason, quantityDelta,
      unitCost, notes, referenceType, referenceId, createdBy, tx: externalTx, spots,
      allowNegative, boutique
    } = input;

    // A move between shelves changes where pieces are, never how many the location holds.
    const shelfMove = reason === 'SHELF_MOVE';
    if (shelfMove && quantityDelta !== 0) {
      throw Object.assign(new Error('Moving stock between shelves does not change how much the location holds.'), { statusCode: 400 });
    }

    const run = async (tx: Prisma.TransactionClient) => {
      // 0. Serialize every movement for this VARIANT before reading anything else.
      //
      // The lock is on the variant, not the stock row, because a movement also rewrites
      // the variant's averageCost/inventoryValue from a sum across ALL its locations.
      // Locking only inventory_stocks would let two movements at different locations of
      // the same variant run concurrently and clobber each other's WAC.
      //
      // Taking it first also matters: a read performed before the lock establishes a
      // snapshot dependency, so a writer that locked later could still be aborted for a
      // read it did earlier.
      await tx.$queryRaw`
        SELECT id FROM inventory_product_variants WHERE id = ${variantId} FOR UPDATE
      `;

      // 1. Get the current variant and its global stock to calculate average cost
      const variant = await tx.productVariant.findUnique({
        where: { id: variantId },
        // product.title is copied onto the transaction below so the day book can name the
        // item without a second lookup per row.
        include: { stocks: true, product: { select: { title: true, isService: true, soldBy: true, minCut: true, cutReturnable: true } } }
      });

      // These three are USER errors, not server faults. Thrown bare they inherited
      // errorHandler's `err.statusCode || 500` default, so "you asked to issue more stock
      // than you have" came back as HTTP 500 -- wrong semantics (a 5xx invites a retry
      // that can never succeed) and, because errorHandler persists only 5xx, every one of
      // them was written to the Platform Console's Errors page. That page is meant for
      // crashes; routine rejections were burying the real ones.
      if (!variant || variant.clientId !== clientId) {
        // In words, never the id: the shelf screens showed "Variant 3f2a…-uuid not found." to a worker (26 Oct review).
        throw Object.assign(new Error('That item was not found in this shop. It may have been deleted; search for it again.'), { statusCode: 404 });
      }

      // Guard against a locationId belonging to a different tenant being used here —
      // applyMovement is the single choke point for every stock mutation, so this is
      // the one place that can actually enforce it regardless of which caller forgot to.
      const location = await tx.stockLocation.findUnique({ where: { id: locationId } });
      if (!location || location.clientId !== clientId) {
        // In words, never the id or "tenant" (26 Oct worst-case run: a move to a deleted store showed both).
        throw Object.assign(new Error('That store was not found in this shop. It may have been deleted; choose it again.'), { statusCode: 404 });
      }

      // A service (fall & pico, stitching) keeps no stock: selling, returning or "adding" one moves nothing.
      if (variant.product.isService && !shelfMove) return null;

      /*
       * Cloth is SOLD in steps of its smallest cut (13 Nov 2026, PLAN-fabrics.md). Only a sale: what is received,
       * counted, corrected or written off is whatever was measured (a roll end of 11.73 m is real), so those take
       * any whole centimetre. Here, the one doorway, so a sale from the online shop, an order or (later) the till
       * is held to it whichever path it took.
       */
      if (reason === 'SALE' && quantityDelta !== 0 && isMeasured(variant.product.soldBy)) {
        const shop = await tx.clientSettings.findUnique({ where: { clientId }, select: { fabricMinCut: true } });
        const why = quantityProblem(Math.abs(quantityDelta), variant.product, shop?.fabricMinCut ?? 25);
        if (why) throw Object.assign(new Error(`${variant.product.title}: ${why}`), { statusCode: 400 });
      }
      // Cut cloth comes back only where the owner allows it for this product (decision 3): one place, every return path.
      // Not a parcel unpacked before it went: that cloth never left the shop.
      if (reason === 'CUSTOMER_RETURN' && referenceType !== 'UNPACK' && quantityDelta > 0 && isMeasured(variant.product.soldBy) && !variant.product.cutReturnable) {
        throw Object.assign(new Error(`${variant.product.title} is cut cloth and is not taken back. To allow returns of it, tick "Cut cloth can be returned" on the product.`), { statusCode: 409 });
      }

      // Calculate global current quantity
      const globalQty = variant.stocks.reduce((acc, stock) => acc + stock.quantity, 0);

      // 2. Apply the change to this location's stock. Safe to read-modify-write here:
      // the FOR UPDATE above means no other writer holds this row. Retries remain the
      // backstop for conflicts the lock cannot cover (notably the row not existing yet,
      // where there is nothing to lock).
      // We use upsert in case the location doesn't have stock record for this variant yet
      const stock = await tx.inventoryStock.findUnique({
        where: { variantId_locationId: { variantId, locationId } }
      });

      const oldLocationQty = stock ? stock.quantity : 0;
      const newLocationQty = oldLocationQty + quantityDelta;

      /*
       * `allowNegative` is for a movement that RECORDS what already happened.
       *
       * A POS sale arrives after the customer has left with the goods. Refusing it because the
       * count says zero does not put them back; it stops the shop's queue on a fact that can
       * never change. The count goes negative instead, which is precisely what "we sold something
       * we did not know we had" should look like until somebody counts the shelf.
       *
       * Off for every other caller, because they are all deciding whether a movement MAY happen,
       * and for those this refusal is the whole point.
       */
      if (newLocationQty < 0 && !allowNegative) {
        throw Object.assign(
          new Error("Insufficient stock in this location to complete the transaction."),
          { statusCode: 400 }
        );
      }

      /*
       * Stock held for orders is not free to take.
       *
       * Only "never below zero" was checked, so with 5 on the shelf and all 5 held for a confirmed
       * order, a transfer, a damage write-off or a manual stock-out of 5 went through: available
       * showed -5 and the order then failed at dispatch with nothing to send. A reduction may take
       * only what is not held.
       *
       * Not for a sale -- the dispatch releases the hold on the same pieces first -- and not for an
       * audit correction: a count is what is physically there, and refusing it would leave the
       * books wrong on purpose. When held pieces are found missing, the order is what has to change.
       */
      const held = stock?.reservedQty ?? 0;
      if (quantityDelta < 0 && held > 0 && newLocationQty < held && reason !== 'SALE' && reason !== 'AUDIT_CORRECTION') {
        const free = Math.max(0, oldLocationQty - held);
        throw Object.assign(
          new Error(`Only ${free} of this item ${free === 1 ? 'is' : 'are'} free here: ${held} ${held === 1 ? 'is' : 'are'} held for orders. Cancel or send out those orders first.`),
          { statusCode: 409 }
        );
      }

      const updatedStock = await tx.inventoryStock.upsert({
        where: { variantId_locationId: { variantId, locationId } },
        update: { quantity: newLocationQty },
        create: {
          clientId,
          variantId,
          locationId,
          quantity: newLocationQty,
          reservedQty: 0
        }
      });

      // 3. Update financial metrics on ProductVariant if it's an IN movement with cost
      let newAverageCost = Number(variant.averageCost);
      if (shelfMove) {
        // Nothing about the item's value or age changed: lastMovementAt feeds slow-stock reports, and a
        // tidy-up of the storeroom is not a sale.
      } else if (quantityDelta > 0 && unitCost !== undefined && unitCost !== null) {
        const incomingValue = quantityDelta * unitCost;
        const newGlobalQty = globalQty + quantityDelta;

        // The best figure we hold for what one unit already on the shelf cost.
        //
        // inventoryValue is the stored total, but it is only ever maintained by movements
        // that carried a cost. A merchant who typed a cost into the variant by hand has told
        // us what their stock cost and left inventoryValue at zero -- weighting against the
        // stored total alone would throw that answer away.
        const knownUnitCost =
          Number(variant.averageCost) ||
          Number(variant.lastPurchaseCost ?? 0) ||
          Number(variant.costPrice ?? 0);

        const currentGlobalValue = Number(variant.inventoryValue) > 0
          ? Number(variant.inventoryValue)
          : globalQty * knownUnitCost;

        // Stock we have never known the cost of is UNVALUED, not free.
        //
        // Weighted average is the right formula, and the arithmetic below is what every
        // inventory system does. What none of them do is let stock exist with no cost in the
        // first place -- Tally, Zoho, QuickBooks and ERPNext all refuse an opening quantity
        // without an opening rate, precisely because averaging against an unknown destroys
        // the average.
        //
        // This product does allow it: adding a product asks for quantity and never for cost,
        // so opening stock lands here with no unitCost and averageCost stays 0. The first real
        // purchase is then averaged against it. A shop holding 50 sarees at "no cost" that
        // received one more at 4,999 came out at 4,999 / 51 = 98 rupees a saree -- a number
        // with no meaning, which then feeds margins, reports, and the platform's valuation.
        //
        // So when nothing about the cost is known -- no average, no last purchase price, no
        // cost typed by hand -- the first real cost applies to the whole quantity instead of
        // being diluted by units whose cost was never zero, only unrecorded. Once any cost is
        // known, ordinary weighted average resumes and this branch never runs again.
        newAverageCost = knownUnitCost === 0
          ? unitCost
          : (currentGlobalValue + incomingValue) / newGlobalQty;

        await tx.productVariant.update({
          where: { id: variantId },
          data: {
            averageCost: newAverageCost,
            inventoryValue: newGlobalQty * newAverageCost,
            lastMovementAt: new Date(),
            lastCostUpdatedAt: new Date()
          }
        });
      } else {
        // Just update lastMovementAt and recalculate global inventory value
        const newGlobalQty = globalQty + quantityDelta;
        await tx.productVariant.update({
          where: { id: variantId },
          data: {
            inventoryValue: newGlobalQty * newAverageCost,
            lastMovementAt: new Date()
          }
        });
      }

      // 4. Create the transaction record
      const transaction = await tx.inventoryTransaction.create({
        data: {
          clientId,
          variantId,
          locationId,
          type: movementType,
          reason,
          quantity: quantityDelta,
          balanceBefore: oldLocationQty,
          balanceAfter: newLocationQty,
          unitCost: unitCost || newAverageCost,
          totalCost: Math.abs(quantityDelta) * (unitCost || newAverageCost),
          notes,
          referenceType,
          referenceId,
          createdBy,
          sku: variant.sku,
          productTitle: variant.product?.title ?? null,
          variantCode: variant.variantCode,
          barcode: variant.barcode,
          ...(boutique ? { boutiqueKind: boutique.kind, boutiqueOrderRef: boutique.orderRef ?? null, actorName: boutique.actorName?.slice(0, 80) ?? null, ...(boutique.meta ? { metadata: boutique.meta as any } : {}) } : {})
        },
        select: { id: true }
      });

      // 4b. Which shelves this touched, as legs of the row above -- not a second ledger. Inside the
      // variant lock, so the shelf total and the location quantity move together or not at all.
      const shelves = await applyShelfLegs(tx, {
        clientId,
        variantId,
        locationId,
        reason,
        delta: quantityDelta,
        officialBefore: oldLocationQty,
        officialAfter: newLocationQty,
        transactionId: transaction.id,
        scanned: spots,
        itemName: variant.product?.title ? `${variant.product.title} (${variant.sku})` : variant.sku
      });

      // 4c. A supplier's pieces on credit (sale or return): whatever channel sold, used, lost or returned one, it is
      // recorded here, in this transaction -- or the movement is refused (own stock into a credit item).
      if (!shelfMove) {
        await followSupplierCredit(tx, {
          clientId, variantId, locationId, reason, quantityDelta, referenceType, referenceId, transactionId: transaction.id, createdBy,
          boutique: boutique ? { kind: boutique.kind, orderRef: boutique.orderRef ?? null, actorName: boutique.actorName ?? null } : null,
          product: { title: variant.product.title, soldBy: variant.product.soldBy }, sku: variant.sku
        });
      }

      if (shelfMove) {
        // The location holds what it held: no alert to re-evaluate, nothing for a storefront to hear.
        return {
          quantity: newLocationQty,
          globalQuantity: globalQty,
          averageCost: newAverageCost,
          shelves
        };
      }

      // 5. Evaluate Operational Alerts
      await InventoryAlertService.evaluateStockAlert(
        tx,
        clientId,
        variantId,
        locationId,
        newLocationQty,
        variant.reorderLevel,
        Math.max(variant.mostStock ?? 0, oldLocationQty, newLocationQty)
      );

      // 6. Tell any connected storefront.
      //
      // Raised AFTER the transaction commits, not inside it, and deliberately not awaited by
      // the movement's own success. Two reasons:
      //
      //   - it reads each connection's scoped view of the variant, which is several queries;
      //     holding the stock transaction open for them risks the same "Transaction already
      //     closed" that broke the CSV import, since a round trip here costs over a second.
      //   - a notification must never be able to fail the movement. The movement is the real
      //     work and the ledger is the truth; a storefront that misses one recovers through
      //     incremental sync rather than a shopkeeper being unable to receive stock.
      //
      // storefrontEventService does nothing at all when the tenant has no connection, which is
      // most of them, so this costs one indexed lookup in the common case.
      queueStorefrontNotification(clientId, variantId, oldLocationQty);

      return {
        quantity: newLocationQty,
        globalQuantity: globalQty + quantityDelta,
        averageCost: newAverageCost,
        shelves
      };
    };

    if (externalTx) {
      // Already inside a caller's transaction -- retrying here is not ours to do. The
      // caller owns the transaction boundary and must retry the whole thing itself.
      return run(externalTx);
    }

    // Serializable transactions are EXPECTED to abort under concurrency: Postgres raises
    // 40001 ("could not serialize access due to read/write dependencies") and the caller is
    // supposed to retry. There was no retry, so a stock movement that merely overlapped
    // another writer failed outright -- and there is a permanent concurrent writer here,
    // the webhook dispatcher polling the same outbox table every 30s (server.ts:76), which
    // applyMovement also writes to via createStockUpdatedEvent.
    //
    // The whole `run` closure is re-executed, so every read is re-taken against the new
    // snapshot -- that is what makes the retry safe rather than a way to double-apply a
    // movement. Only serialization/deadlock aborts are retried; a business rejection like
    // "Insufficient stock" carries a statusCode and is rethrown on the first attempt.
    const MAX_ATTEMPTS = 5;
    for (let attempt = 1; ; attempt++) {
      try {
        return await prisma.$transaction(run, {
          // Budgets sized for a QUEUE, not a race. Now that writers take a FOR UPDATE
          // lock they wait their turn instead of aborting, so the last of N concurrent
          // movements on one variant must sit through the N-1 ahead of it. Against a
          // high-latency database (this one averages ~1.3s per round trip) six queued
          // writers exceeded the old 30s budget and died with "Transaction not found --
          // refers to an old closed transaction", which is a timeout, not a conflict, and
          // is therefore not something the retry above can rescue.
          //
          // Waiting is the correct behaviour here: the lock guarantees each writer will
          // get its turn, so the only question is whether we are patient enough. On a
          // normal-latency database these transactions run in tens of milliseconds and
          // neither budget is approached.
          maxWait: 20000,
          timeout: 60000,
          // READ COMMITTED, not SERIALIZABLE. Correctness here comes from the explicit
          // FOR UPDATE above: it gives real mutual exclusion, so writers wait instead of
          // one of them being aborted. SERIALIZABLE added nothing on top of that lock but
          // did add spurious 40001 aborts from predicate locks -- measured at 3/6
          // concurrent receipts rejected, and still 1/6 once the lock was in place.
          // Every read below happens while holding the variant lock, and READ COMMITTED
          // takes a fresh snapshot per statement, so those reads see the latest committed
          // state. Retries stay as the backstop for deadlocks.
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted
        });
      } catch (error: any) {
        if (attempt >= MAX_ATTEMPTS || !isRetryableTransactionError(error)) throw error;
        // Short randomised backoff so two contending writers don't retry in lockstep.
        const delay = 40 * attempt + Math.floor(Math.random() * 40);
        console.warn(
          `[applyMovement] serialization conflict on attempt ${attempt}/${MAX_ATTEMPTS} ` +
          `(variant ${variantId}) -- retrying in ${delay}ms`
        );
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
}

/**
 * True only for aborts Postgres/Prisma expect the caller to retry:
 *   - P2034: Prisma's "write conflict or deadlock" wrapper
 *   - 40001: serialization failure   - 40P01: deadlock detected
 * Deliberately narrow: retrying anything else would mask real faults.
 */
function isRetryableTransactionError(error: any): boolean {
  if (!error) return false;
  if (error.code === 'P2034' || error.code === '40001' || error.code === '40P01') return true;
  const message = String(error.message || '');
  return /could not serialize access|deadlock detected|write conflict/i.test(message);
}

export const inventoryMutationService = new InventoryMutationService();
