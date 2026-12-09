import crypto from 'crypto';
import { Prisma, StorageSpotKind } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { badRequest, conflict, notFound } from '../../utils/httpError';
import {
  compareWalk, joinAddress, labelPayload, MAX_BULK, MAX_DEPTH, newLabelCode,
  normaliseCode, parseLabel, walkKeys, normaliseAddress
} from './addresses';
import { BulkSpotsInput, CreateSpotInput, UpdateSpotInput } from './shelf.schema';
import { planSetup, SetupSpec, Snapshot } from './setup-plan';

/**
 * A location's rack tree: areas, racks and cupboards, shelves, boxes. Setting it up, changing it,
 * taking it down, and the labels. Stock on the shelves is shelf-stock.service; the rule that keeps it
 * honest is legs.ts, inside every stock movement.
 */

const TX = { maxWait: 20000, timeout: 60000 } as const;
const pieces = (n: number) => `${n} ${n === 1 ? 'piece' : 'pieces'}`;

type SpotRow = Prisma.StorageSpotGetPayload<{}>;

/**
 * The shop as the planner needs to see it: every spot of this location, which of them hold pieces,
 * and the addresses that were renamed away (so an answer does not build a second R01 beside the rack
 * the shop renamed to SILK). Read inside the same transaction as the save, after the lock.
 */
async function readSnapshot(tx: Prisma.TransactionClient, clientId: string, locationId: string, parentId: string | null): Promise<Snapshot> {
  const [spots, stocked, renames] = await Promise.all([
    tx.storageSpot.findMany({ where: { clientId, locationId } }),
    tx.spotStock.findMany({ where: { clientId, locationId }, select: { spotId: true }, distinct: ['spotId'] }),
    tx.storageSpotAddressChange.findMany({
      where: { clientId, spot: { locationId } },
      select: { oldAddress: true, newAddress: true, changedAt: true },
      orderBy: { changedAt: 'asc' }
    })
  ]);
  const holdsStock = new Set(stocked.map(s => s.spotId));
  const rows = spots.map(s => ({
    id: s.id, parentId: s.parentId, address: s.address, kind: s.kind, depth: s.depth,
    active: s.active, isShopFloor: s.isShopFloor, walkOrder: s.walkOrder, hasStock: holdsStock.has(s.id)
  }));
  // Latest rename per old address, followed to the end of the chain: a rack renamed R01 -> SILK and
  // later SILK -> R02 must still be recognised as R01, or the setup would build a second R01 beside it.
  const latest = new Map(renames.map(r => [r.oldAddress, r.newAddress]));
  const renamedAway = [...latest.entries()].map(([oldAddress, firstHop]) => {
    let to = firstHop;
    const seen = new Set([oldAddress, to]);
    while (latest.has(to)) {
      const next = latest.get(to)!;
      if (seen.has(next)) break; // A rename that loops back on itself; stop rather than spin.
      seen.add(next);
      to = next;
    }
    return { oldAddress, newAddress: to };
  });
  const parent = parentId ? rows.find(r => r.id === parentId) ?? null : null;
  if (parentId && !parent) throw notFound('The rack or shelf to add these under was not found in this location.');
  return { spots: rows, renamedAway, parent };
}

async function locationOf(clientId: string, locationId: string) {
  const location = await prisma.stockLocation.findFirst({ where: { id: locationId, clientId }, select: { id: true, name: true, code: true, active: true, type: true } });
  if (!location) throw notFound('That location was not found.');
  return location;
}

async function spotOf(clientId: string, spotId: string, tx: Prisma.TransactionClient = prisma) {
  const spot = await tx.storageSpot.findFirst({ where: { id: spotId, clientId } });
  if (!spot) throw notFound('That shelf or rack was not found.');
  return spot;
}

/** Ids of a spot and everything under it, children after parents. */
async function subtreeIds(tx: Prisma.TransactionClient, clientId: string, root: SpotRow): Promise<SpotRow[]> {
  const all = await tx.storageSpot.findMany({ where: { clientId, locationId: root.locationId } });
  const byParent = new Map<string, SpotRow[]>();
  for (const s of all) if (s.parentId) byParent.set(s.parentId, [...(byParent.get(s.parentId) ?? []), s]);
  const out: SpotRow[] = [];
  const queue = [all.find(s => s.id === root.id) ?? root];
  while (queue.length) {
    const s = queue.shift()!;
    out.push(s);
    queue.push(...(byParent.get(s.id) ?? []));
  }
  return out;
}

async function uniqueLabelCodes(tx: Prisma.TransactionClient, clientId: string, count: number): Promise<string[]> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const codes = new Set<string>();
    while (codes.size < count) codes.add(newLabelCode());
    const taken = await tx.storageSpot.findMany({ where: { clientId, labelCode: { in: [...codes] } }, select: { labelCode: true } });
    if (taken.length === 0) return [...codes];
  }
  throw conflict('Could not make label codes just now. Try again.');
}

function explainUnique(error: any): never {
  if (error?.code === 'P2002') {
    const target = String(error?.meta?.target ?? '');
    if (target.includes('address')) throw conflict('That address is already used in this location. Choose another code.');
    throw conflict('Somebody saved this at the same moment. Refresh and try again.');
  }
  throw error;
}

function shapeSpot(s: SpotRow & { pieces?: number; items?: number }) {
  return {
    id: s.id, parentId: s.parentId, kind: s.kind, code: s.code, address: s.address, name: s.name,
    depth: s.depth, walkOrder: s.walkOrder, isShopFloor: s.isShopFloor, labelCode: s.labelCode,
    colour: s.colour, capacity: s.capacity, isTemporary: s.isTemporary, active: s.active, lastCountedAt: (s as any).lastCountedAt ?? null,
    pieces: s.pieces ?? 0, items: s.items ?? 0
  };
}

export const spotService = {
  /** The whole tree of a location, in walking order, with how much each spot and its branch holds. */
  async tree(clientId: string, locationId: string) {
    const location = await locationOf(clientId, locationId);
    // Pieces and fabric are never added together: a metre product's stock is centimetres. "pieces" counts whole
    // things only; fabric sold by the metre is summed on its own ("cm", shown as metres), so a shelf with 3 sarees
    // and 18.5 m of silk reads "3 pieces · 18.50 m", not "1,853 pieces" (shelf check 9 Dec).
    const [spots, rowsBySpot] = await Promise.all([
      prisma.storageSpot.findMany({ where: { clientId, locationId } }),
      prisma.spotStock.findMany({ where: { clientId, locationId }, select: { spotId: true, variantId: true, quantity: true, variant: { select: { product: { select: { soldBy: true } } } } } })
    ]);
    const metre = (soldBy: unknown) => soldBy === 'METRE';
    const held = new Map<string, { pieces: number; items: number; cm: number }>();
    for (const r of rowsBySpot) {
      const h = held.get(r.spotId) ?? { pieces: 0, items: 0, cm: 0 };
      if (metre(r.variant.product.soldBy)) h.cm += r.quantity; else h.pieces += r.quantity;
      h.items += 1;
      held.set(r.spotId, h);
    }
    const keys = walkKeys(spots);
    type Node = ReturnType<typeof shapeSpot> & { cm: number; branchPieces: number; branchCm: number; children: Node[] };
    const nodes = new Map<string, Node>(spots.map(s => { const h = held.get(s.id); return [s.id, { ...shapeSpot({ ...s, pieces: h?.pieces, items: h?.items }), cm: h?.cm ?? 0, branchPieces: 0, branchCm: 0, children: [] }]; }));
    const roots: Node[] = [];
    const sorted = [...spots].sort((a, b) => compareWalk({ walkKey: keys.get(a.id)!, address: a.address }, { walkKey: keys.get(b.id)!, address: b.address }));
    for (const s of sorted) {
      const node = nodes.get(s.id)!;
      if (s.parentId && nodes.has(s.parentId)) nodes.get(s.parentId)!.children.push(node);
      else roots.push(node);
    }
    const sum = (n: Node): void => { n.children.forEach(sum); n.branchPieces = n.pieces + n.children.reduce((t, c) => t + c.branchPieces, 0); n.branchCm = n.cm + n.children.reduce((t, c) => t + c.branchCm, 0); };
    roots.forEach(sum);

    /*
     * Not on a shelf is worked out item by item, each at zero or more. Summed over the whole location, one
     * item oversold to -3 by the till hid 3 pieces of every other item waiting to be put away (26 Oct review).
     */
    const rows = await prisma.inventoryStock.findMany({ where: { clientId, locationId }, select: { variantId: true, quantity: true, variant: { select: { product: { select: { soldBy: true } } } } } });
    const shelvedOf = new Map<string, number>();
    for (const r of rowsBySpot) shelvedOf.set(r.variantId, (shelvedOf.get(r.variantId) ?? 0) + r.quantity);
    const totals = { total: 0, onShelves: 0, notShelved: 0, cm: { total: 0, onShelves: 0, notShelved: 0 } };
    for (const r of rows) {
      const t = metre(r.variant.product.soldBy) ? totals.cm : totals;
      const shelvedHere = shelvedOf.get(r.variantId) ?? 0;
      t.total += r.quantity; t.onShelves += shelvedHere; t.notShelved += Math.max(0, r.quantity - shelvedHere);
    }
    return { location, spots: roots, count: spots.length, pieces: totals };
  },

  async create(clientId: string, locationId: string, input: CreateSpotInput, userId: string | null) {
    await locationOf(clientId, locationId);
    const code = normaliseCode(input.code);
    try {
      return await prisma.$transaction(async tx => {
        let parent: SpotRow | null = null;
        if (input.parentId) {
          // Locked, so nobody puts stock on the parent while a child is being added under it.
          await tx.$queryRaw`SELECT id FROM storage_spots WHERE id = ${input.parentId} FOR UPDATE`;
          parent = await tx.storageSpot.findFirst({ where: { id: input.parentId, clientId, locationId } });
          if (!parent) throw notFound('The rack or shelf to add this under was not found in this location.');
          if (parent.depth >= MAX_DEPTH) throw badRequest(`${parent.address} is already ${MAX_DEPTH} levels deep, so nothing more fits under it.`);
          const onIt = await tx.spotStock.aggregate({ where: { spotId: parent.id }, _sum: { quantity: true } });
          if ((onIt._sum.quantity ?? 0) > 0) {
            throw conflict(`${parent.address} holds ${pieces(onIt._sum.quantity ?? 0)}. Move them off it first, then add shelves or boxes inside it.`);
          }
        }
        if (input.isShopFloor !== undefined && parent) {
          throw badRequest('Shop floor or back room is set on the area, and everything inside it follows.');
        }
        const siblings = await tx.storageSpot.aggregate({ where: { clientId, locationId, parentId: parent?.id ?? null }, _max: { walkOrder: true } });
        const [labelCode] = await uniqueLabelCodes(tx, clientId, 1);
        const created = await tx.storageSpot.create({
          data: {
            clientId, locationId, parentId: parent?.id ?? null, kind: input.kind as StorageSpotKind, code,
            address: joinAddress(parent?.address ?? null, code),
            name: input.name?.trim() || null,
            depth: (parent?.depth ?? 0) + 1,
            walkOrder: input.walkOrder ?? (siblings._max.walkOrder ?? 0) + 10,
            isShopFloor: parent ? parent.isShopFloor : !!input.isShopFloor,
            labelCode,
            colour: input.colour?.trim() || null,
            capacity: input.capacity ?? null,
            isTemporary: !!input.isTemporary,
            createdBy: userId
          }
        });
        return shapeSpot(created);
      }, TX);
    } catch (error) {
      return explainUnique(error);
    }
  },

  /**
   * Quick create and "Describe your shop": "area STORE, racks R01-R20, shelves 1-5, boxes A-D" in one
   * go, each rack allowed its own number of shelves (`perParent`).
   *
   * Preview and save both call `planSetup` (setup-plan.ts), so what preview showed as new is exactly
   * what save creates. Save takes the location's lock, reads the shop again, plans again, and answers
   * with what really happened -- not with what the preview guessed. Nothing is ever renamed, re-kinded,
   * moved, switched off or removed here.
   */
  async bulk(clientId: string, locationId: string, input: BulkSpotsInput, userId: string | null) {
    await locationOf(clientId, locationId);
    const spec: SetupSpec = {
      parentId: input.parentId ?? null,
      isShopFloor: input.isShopFloor,
      levels: input.levels.map(l => ({ kind: l.kind as StorageSpotKind, range: l.range as any, perParent: l.perParent }))
    };

    const run = async (tx: Prisma.TransactionClient, save: boolean) => {
      if (save) {
        // One setup at a time per location: the shop and ScaleEzy's team can both press Create.
        // ::text because the lock function itself returns nothing, which Prisma cannot read back.
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`shelves:${locationId}`}))::text`;
      }
      const snapshot = await readSnapshot(tx, clientId, locationId, spec.parentId ?? null);
      const plan = planSetup(spec, snapshot);
      const toCreate = plan.spots.filter(p => p.outcome === 'created');
      const answer = {
        create: plan.counts.created,
        alreadyThere: plan.counts.alreadyThere,
        conflicts: plan.spots.filter(p => p.outcome === 'conflict').map(p => ({ address: p.address, reason: p.reason ?? '' })).slice(0, 50),
        conflictCount: plan.counts.conflict,
        skipped: plan.counts.skipped,
        notes: plan.spots.filter(p => p.note).map(p => ({ address: p.address, note: p.note! })).slice(0, 50),
        addresses: plan.addresses.slice(0, 50),
        more: Math.max(0, plan.counts.created - 50)
      };
      if (!save || toCreate.length === 0) return { ...answer, saved: false };

      // Ids and label codes are made here, never while planning: planning must stay repeatable.
      const labels = await uniqueLabelCodes(tx, clientId, toCreate.length);
      const idByAddress = new Map(toCreate.map(p => [p.address, crypto.randomUUID()]));
      await tx.storageSpot.createMany({
        // Parents are planned before their children, and createMany keeps the order.
        data: toCreate.map((p, i) => ({
          id: idByAddress.get(p.address)!,
          clientId,
          locationId,
          parentId: p.parentId ?? (p.parentAddress ? idByAddress.get(p.parentAddress) ?? null : null),
          kind: p.kind,
          code: p.code,
          address: p.address,
          depth: p.depth,
          walkOrder: p.walkOrder,
          isShopFloor: p.isShopFloor,
          labelCode: labels[i],
          createdBy: userId
        }))
      });
      return { ...answer, saved: true };
    };

    if (input.preview) return run(prisma, false);
    try {
      return await prisma.$transaction(tx => run(tx, true), TX);
    } catch (error) {
      return explainUnique(error);
    }
  },

  async update(clientId: string, spotId: string, input: UpdateSpotInput, userId: string | null) {
    try {
      return await prisma.$transaction(async tx => {
        const spot = await spotOf(clientId, spotId, tx);
        const branch = await subtreeIds(tx, clientId, spot);
        // Everything in the branch is locked: no put-away can land on it while it changes.
        await tx.$queryRaw`SELECT id FROM storage_spots WHERE id IN (${Prisma.join(branch.map(b => b.id))}) FOR UPDATE`;
        const branchStock = await tx.spotStock.aggregate({ where: { spotId: { in: branch.map(b => b.id) } }, _sum: { quantity: true } });
        const held = branchStock._sum.quantity ?? 0;

        const data: Prisma.StorageSpotUpdateInput = {};
        if (input.name !== undefined) data.name = input.name?.trim() || null;
        if (input.walkOrder !== undefined) data.walkOrder = input.walkOrder;
        if (input.colour !== undefined) data.colour = input.colour?.trim() || null;
        if (input.capacity !== undefined) data.capacity = input.capacity;
        if (input.isTemporary !== undefined) data.isTemporary = input.isTemporary;
        if (input.kind !== undefined) data.kind = input.kind as StorageSpotKind;

        if (input.active === false && spot.active) {
          if (held > 0) throw conflict(`${spot.address} ${branch.length > 1 ? 'and what is inside it hold' : 'holds'} ${pieces(held)}. Move ${held === 1 ? 'it' : 'them'} first, then switch it off.`);
          await tx.storageSpot.updateMany({ where: { id: { in: branch.map(b => b.id) } }, data: { active: false } });
        }
        if (input.active === true && !spot.active) {
          if (spot.parentId) {
            const parent = await tx.storageSpot.findUnique({ where: { id: spot.parentId }, select: { active: true, address: true } });
            if (parent && !parent.active) throw badRequest(`${parent.address} is not in use. Press Use again on it first.`);
          }
          // Switching a rack off switched everything inside it off, so switching it on brings the
          // same shelves back. Otherwise the shelves stay hidden and unusable, and the shop has to
          // switch each one on by hand without being told that is what happened.
          await tx.storageSpot.updateMany({ where: { id: { in: branch.map(b => b.id) } }, data: { active: true } });
          data.active = true;
        }

        if (input.isShopFloor !== undefined && input.isShopFloor !== spot.isShopFloor) {
          if (spot.parentId) throw badRequest('Shop floor or back room is set on the area, and everything inside it follows.');
          await tx.storageSpot.updateMany({ where: { id: { in: branch.map(b => b.id) } }, data: { isShopFloor: input.isShopFloor } });
        }

        if (input.code !== undefined) {
          const code = normaliseCode(input.code);
          if (code !== spot.code) {
            const parentAddress = spot.parentId ? spot.address.slice(0, spot.address.length - spot.code.length - 1) : null;
            const newRoot = joinAddress(parentAddress, code);
            const renamed = branch.map(b => ({ id: b.id, old: b.address, next: newRoot + b.address.slice(spot.address.length) }));
            const clash = await tx.storageSpot.findFirst({
              where: { clientId, locationId: spot.locationId, address: { in: renamed.map(r => r.next) }, id: { notIn: branch.map(b => b.id) } },
              select: { address: true }
            });
            if (clash) throw conflict(`${clash.address} already exists in this location. Choose another code.`);
            // Old addresses out of the way first, so a swap within the branch cannot collide.
            for (const r of renamed) await tx.storageSpot.update({ where: { id: r.id }, data: { address: `TMP${r.id.replace(/-/g, '').slice(0, 9).toUpperCase()}` } });
            for (const r of renamed) await tx.storageSpot.update({ where: { id: r.id }, data: { address: r.next, ...(r.id === spot.id ? { code } : {}) } });
            await tx.storageSpotAddressChange.createMany({
              data: renamed.map(r => ({ clientId, spotId: r.id, oldAddress: r.old, newAddress: r.next, changedBy: userId }))
            });
            // Legs and issues keep the address they were written with: history says where it was then.
          }
        }

        if (Object.keys(data).length > 0) await tx.storageSpot.update({ where: { id: spot.id }, data });
        const saved = await tx.storageSpot.findUniqueOrThrow({ where: { id: spot.id } });
        return shapeSpot(saved);
      }, TX);
    } catch (error) {
      return explainUnique(error);
    }
  },

  /** Removes a spot and everything under it. Only when all of it is empty. */
  async remove(clientId: string, spotId: string) {
    return prisma.$transaction(async tx => {
      const spot = await spotOf(clientId, spotId, tx);
      const branch = await subtreeIds(tx, clientId, spot);
      await tx.$queryRaw`SELECT id FROM storage_spots WHERE id IN (${Prisma.join(branch.map(b => b.id))}) FOR UPDATE`;
      const held = await tx.spotStock.aggregate({ where: { spotId: { in: branch.map(b => b.id) } }, _sum: { quantity: true } });
      if ((held._sum.quantity ?? 0) > 0) {
        throw conflict(`${spot.address} ${branch.length > 1 ? 'and what is inside it hold' : 'holds'} ${pieces(held._sum.quantity ?? 0)}. Move ${(held._sum.quantity ?? 0) === 1 ? 'it' : 'them'} to another shelf first.`);
      }
      // Deepest first: a parent cannot go while a child still points at it.
      for (let depth = MAX_DEPTH; depth >= spot.depth; depth--) {
        const ids = branch.filter(b => b.depth === depth).map(b => b.id);
        if (ids.length) await tx.storageSpot.deleteMany({ where: { id: { in: ids } } });
      }
      return { removed: branch.length, address: spot.address };
    }, TX);
  },

  /** A scanned label, or an address typed for a location. */
  async resolve(clientId: string, raw: string, locationId?: string) {
    const labelCode = parseLabel(raw);
    if (labelCode) {
      const spot = await prisma.storageSpot.findFirst({ where: { clientId, labelCode } });
      if (spot) return spot;
    }
    const address = normaliseAddress(raw);
    if (address && locationId) {
      const spot = await prisma.storageSpot.findFirst({ where: { clientId, locationId, address } });
      if (spot) return spot;
      // The same address typed while standing in the wrong store: "no shelf matches that" sends
      // someone looking for a label that is fine. Name the store it belongs to instead.
      const elsewhere = await prisma.storageSpot.findFirst({
        where: { clientId, address },
        include: { location: { select: { name: true } } }
      });
      if (elsewhere) throw notFound(`${elsewhere.address} is in ${elsewhere.location?.name ?? 'another store'}, not here.`);
    }
    throw notFound('No shelf matches that label or address.');
  },

  async history(clientId: string, spotId: string) {
    await spotOf(clientId, spotId);
    return prisma.storageSpotAddressChange.findMany({ where: { clientId, spotId }, orderBy: { changedAt: 'desc' }, take: 50 });
  },

  /**
   * Addresses from a spreadsheet, one row each: FLOOR-C2-1, name, colour, capacity, shop floor. Parents
   * that do not exist are made on the way (area, rack, shelf, box by depth), rows keep their order as
   * the walking order, and nothing is saved unless every row is valid.
   */
  async importRows(clientId: string, locationId: string, rows: unknown, preview: boolean, userId: string | null) {
    await locationOf(clientId, locationId);
    if (!Array.isArray(rows) || rows.length === 0) throw badRequest('The file has no rows.');
    if (rows.length > MAX_BULK) throw badRequest(`At most ${MAX_BULK} rows at once. Split the file.`);
    const KINDS = new Set(Object.values(StorageSpotKind));
    const DEFAULT_KIND: StorageSpotKind[] = ['AREA', 'RACK', 'SHELF', 'BOX'];
    const errors: { row: number; message: string }[] = [];
    type Row = { row: number; address: string; kind?: StorageSpotKind; name?: string | null; colour?: string | null; capacity?: number | null; shopFloor?: boolean };
    const parsed: Row[] = [];
    const seenRows = new Set<string>();
    rows.forEach((raw: any, i) => {
      const row = i + 1;
      const address = normaliseAddress(raw?.address);
      if (!address) { errors.push({ row, message: `"${String(raw?.address ?? '').slice(0, 40)}" is not an address. Use up to 4 parts of letters and digits joined by "-", such as FLOOR-C2-1.` }); return; }
      if (seenRows.has(address)) { errors.push({ row, message: `${address} is listed twice.` }); return; }
      seenRows.add(address);
      const kindText = typeof raw?.kind === 'string' && raw.kind.trim() ? raw.kind.trim().toUpperCase().replace(/[\s-]+/g, '_') : undefined;
      if (kindText && !KINDS.has(kindText as StorageSpotKind)) { errors.push({ row, message: `"${raw.kind}" is not a kind. Use area, rack, cupboard, shelf, box, stack, bundle, rail, rail section, counter, drawer, display, trunk or other.` }); return; }
      const capacity = raw?.capacity === undefined || raw?.capacity === null || raw?.capacity === '' ? null : Number(raw.capacity);
      if (capacity !== null && (!Number.isInteger(capacity) || capacity < 1 || capacity > 100000)) { errors.push({ row, message: 'Capacity is a whole number of pieces, at least 1.' }); return; }
      const name = typeof raw?.name === 'string' ? raw.name.trim().slice(0, 80) || null : null;
      const colour = typeof raw?.colour === 'string' ? raw.colour.trim().slice(0, 24) || null : null;
      const sf = typeof raw?.shopFloor === 'boolean' ? raw.shopFloor
        : typeof raw?.shopFloor === 'string' && raw.shopFloor.trim() ? /^(y|yes|true|1|floor|shop floor)$/i.test(raw.shopFloor.trim()) : undefined;
      parsed.push({ row, address, kind: kindText as StorageSpotKind | undefined, name, colour, capacity, shopFloor: sf });
    });

    const existing = await prisma.storageSpot.findMany({ where: { clientId, locationId } });
    const byAddress = new Map(existing.map(s => [s.address, s]));
    const stocked = new Set((await prisma.spotStock.findMany({ where: { clientId, locationId }, select: { spotId: true }, distinct: ['spotId'] })).map(s => s.spotId));

    // Shop floor belongs to the area; rows under one new area must agree.
    const areaFloor = new Map<string, { value: boolean; row: number }>();
    for (const r of parsed) {
      if (r.shopFloor === undefined) continue;
      const area = r.address.split('-')[0];
      const existingArea = byAddress.get(area);
      if (existingArea && existingArea.isShopFloor !== r.shopFloor) { errors.push({ row: r.row, message: `${area} already exists as ${existingArea.isShopFloor ? 'shop floor' : 'back room'}. Change it on the area instead.` }); continue; }
      const seen = areaFloor.get(area);
      if (seen && seen.value !== r.shopFloor) { errors.push({ row: r.row, message: `Rows under ${area} disagree about shop floor (see row ${seen.row}).` }); continue; }
      areaFloor.set(area, { value: r.shopFloor, row: r.row });
    }

    type Planned = { id: string; parentId: string | null; parentAddress: string | null; kind: StorageSpotKind; code: string; address: string; depth: number; walkOrder: number; isShopFloor: boolean; name: string | null; colour: string | null; capacity: number | null };
    const planned = new Map<string, Planned>();
    const alreadyThere: string[] = [];
    const nextWalk = new Map<string, number>();
    const walkAfter = (parentKey: string, parentId: string | null) => {
      if (!nextWalk.has(parentKey)) nextWalk.set(parentKey, existing.filter(s => s.parentId === parentId).reduce((m, s) => Math.max(m, s.walkOrder), 0));
      const v = nextWalk.get(parentKey)! + 10;
      nextWalk.set(parentKey, v);
      return v;
    };
    for (const r of parsed) {
      const parts = r.address.split('-');
      if (byAddress.has(r.address)) { alreadyThere.push(r.address); continue; }
      for (let depth = 1; depth <= parts.length; depth++) {
        const address = parts.slice(0, depth).join('-');
        if (byAddress.has(address) || planned.has(address)) continue;
        const parentAddress = depth === 1 ? null : parts.slice(0, depth - 1).join('-');
        const parentExisting = parentAddress ? byAddress.get(parentAddress) : null;
        if (parentExisting && stocked.has(parentExisting.id)) { errors.push({ row: r.row, message: `${parentAddress} holds stock, so nothing can be placed under it.` }); break; }
        const leaf = depth === parts.length;
        const area = parts[0];
        const isShopFloor = byAddress.get(area)?.isShopFloor ?? areaFloor.get(area)?.value ?? false;
        planned.set(address, {
          id: crypto.randomUUID(), parentId: parentExisting?.id ?? null, parentAddress, code: parts[depth - 1], address, depth,
          kind: leaf && r.kind ? r.kind : DEFAULT_KIND[depth - 1],
          walkOrder: walkAfter(parentAddress ?? '__root__', parentExisting?.id ?? null),
          isShopFloor, name: leaf ? r.name ?? null : null, colour: leaf ? r.colour ?? null : null, capacity: leaf ? r.capacity ?? null : null
        });
      }
    }
    // Parents planned in this same file: link by address.
    for (const p of planned.values()) if (!p.parentId && p.parentAddress) p.parentId = planned.get(p.parentAddress)?.id ?? byAddress.get(p.parentAddress)?.id ?? null;

    const list = [...planned.values()].sort((a, b) => a.depth - b.depth);
    const summary = {
      create: list.length, alreadyThere: alreadyThere.length, errors: errors.sort((a, b) => a.row - b.row).slice(0, 100),
      addresses: list.slice(0, 50).map(p => p.address), more: Math.max(0, list.length - 50),
      areas: [...new Set(list.filter(p => p.depth === 1).map(p => `${p.address}: ${p.isShopFloor ? 'shop floor' : 'back room'}`))]
    };
    // The same limit in the preview as in the save: a sheet that would make 8000 spots must say so
    // while the person can still fix it, not after they press Import.
    if (list.length > MAX_BULK) throw badRequest(`That makes ${list.length} spots. At most ${MAX_BULK} at once: split the file.`);
    if (errors.length > 0 || preview || list.length === 0) return { ...summary, saved: false };

    try {
      await prisma.$transaction(async tx => {
        // The same lock "Describe your shop" takes, so an import and a setup cannot half-collide and
        // leave the person with a refusal about an address they never typed.
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`shelves:${locationId}`}))::text`;
        const labels = await uniqueLabelCodes(tx, clientId, list.length);
        await tx.storageSpot.createMany({
          data: list.map((p, i) => ({
            id: p.id, clientId, locationId, parentId: p.parentId, kind: p.kind, code: p.code, address: p.address, depth: p.depth,
            walkOrder: p.walkOrder, isShopFloor: p.isShopFloor, labelCode: labels[i], name: p.name, colour: p.colour, capacity: p.capacity, createdBy: userId
          }))
        });
      }, TX);
    } catch (error: any) {
      // Somebody else added some of these addresses between the preview and the save.
      if (error?.code === 'P2002') {
        throw conflict('Somebody added some of these addresses a moment ago. Press Import again to add the rest.');
      }
      return explainUnique(error);
    }
    return { ...summary, saved: true };
  },

  /** What a sheet of labels needs: the QR payload, the address, the name, the location. */
  async labels(clientId: string, locationId: string, spotIds?: string[]) {
    const location = await locationOf(clientId, locationId);
    const spots = await prisma.storageSpot.findMany({
      where: { clientId, locationId, active: true, ...(spotIds?.length ? { id: { in: spotIds } } : {}) }
    });
    const keys = walkKeys(spots);
    return spots
      .sort((a, b) => compareWalk({ walkKey: keys.get(a.id)!, address: a.address }, { walkKey: keys.get(b.id)!, address: b.address }))
      .map(s => ({ id: s.id, address: s.address, name: s.name, kind: s.kind, colour: s.colour, labelCode: s.labelCode, qr: labelPayload(s.labelCode), location: location.name }));
  }
};
