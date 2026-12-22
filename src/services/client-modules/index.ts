import { prisma } from '../../lib/prisma';
import { moduleSubscriptions } from '../module-outbox';

/**
 * One-switch onboarding (26 Nov 2026, the owner; PLAN-onboarding-modules.md, agreed with CRM and POS).
 *
 * ONE record of which ScaleEzy modules a client has (client_modules), written by every door: the Console's Modules
 * box, the boutique API, the shop's own Logistics switch. On every change:
 *   1. the module's own switch runs first, and may refuse (a boutique account to link, parcels still out...);
 *   2. the change is recorded and the client's version goes up by one;
 *   3. Inventory's feeds follow (CRM gets Inventory's change feed only while CRM AND Inventory are on);
 *   4. every module with a door (POS, CRM) that the client has ON is told the whole picture (connect), and one switched
 *      OFF is told it is off (disconnect), through module_connects, retried until it answers (./connect.ts).
 * Modules never guess from each other: they read the picture sent, and ignore an older version than they applied.
 */
export const MODULES = ['inventory', 'pos', 'crm', 'boutique', 'logistics'] as const;
export type Module = typeof MODULES[number];
export const LABEL: Record<Module, string> = { inventory: 'Inventory', pos: 'POS', crm: 'CRM', boutique: 'Boutique', logistics: 'Logistics' };
/** Modules Inventory calls with the picture. Boutique (another team's app) and Logistics are read from Inventory's side. */
export const DOORS: readonly Module[] = ['pos', 'crm'];

export class ModulesError extends Error { constructor(public statusCode: number, message: string) { super(message); } }
const isModule = (m: unknown): m is Module => typeof m === 'string' && (MODULES as readonly string[]).includes(m);

export type By = { userId: string; name?: string | null } | null;
export type Source = 'console' | 'boutique-api' | 'pos-setup' | 'shop' | 'backfill';

/** The client's modules now: every module named (off when never set), its version, and its name. */
export async function state(clientId: string) {
  const [client, rows] = await Promise.all([
    prisma.platformClient.findUnique({ where: { clientId } }),
    prisma.clientModule.findMany({ where: { clientId } })
  ]);
  // Inventory never recorded counts as on (every client before 26 Nov); every other module, off.
  const on = Object.fromEntries(MODULES.map(m => { const r = rows.find(x => x.module === m); return [m, r ? r.on : m === 'inventory']; })) as Record<Module, boolean>;
  return {
    clientId, name: client?.name ?? clientId, version: client?.version ?? 0, on,
    modules: MODULES.filter(m => on[m]),
    since: Object.fromEntries(rows.map(r => [r.module, { on: r.on, changedAt: r.changedAt, changedBy: r.changedBy, source: r.source }]))
  };
}

/** The client as the platform knows it (made once, the name kept up to date). */
export async function ensureClient(clientId: string, name: string, by: By = null) {
  return prisma.platformClient.upsert({
    where: { clientId },
    create: { clientId, name: name.slice(0, 200) || clientId, createdBy: by?.userId ?? null },
    update: name ? { name: name.slice(0, 200) } : {}
  });
}

/** Is the Inventory app on for this client? A client never recorded counts as on (everyone before 26 Nov). */
const inventoryCache = new Map<string, { on: boolean; at: number }>();
export async function inventoryOn(clientId: string) {
  const hit = inventoryCache.get(clientId);
  if (hit && Date.now() - hit.at < 15_000) return hit.on;
  const row = await prisma.clientModule.findUnique({ where: { clientId_module: { clientId, module: 'inventory' } }, select: { on: true } });
  const on = row ? row.on : true;
  inventoryCache.set(clientId, { on, at: Date.now() });
  return on;
}
/**
 * Is this client's data kept in Inventory? Yes while Inventory OR Boutique is on (22 Dec 2026): the Boutique app's back end
 * IS Inventory (internal-boutique), so a boutique with Inventory switched off still keeps its customers, bills and items
 * here, and CRM and the other modules must go on reading and hearing about them. The staff screens follow inventoryOn
 * alone. Agreed with CRM (owner, jyoti-atelier: "nothing should stop for that boutique").
 */
export async function dataInInventory(clientId: string) {
  return (await inventoryOn(clientId)) || (await isOn(clientId, 'boutique'));
}

/** Is this module on for the client? (Not recorded: false, except Inventory, see inventoryOn.) */
export async function isOn(clientId: string, module: Module) {
  if (module === 'inventory') return inventoryOn(clientId);
  return (await prisma.clientModule.findUnique({ where: { clientId_module: { clientId, module } }, select: { on: true } }))?.on === true;
}

export type Change = {
  /** { pos: true, crm: false, ... }: only the modules to change. */
  modules: Partial<Record<Module, boolean>>;
  by: By;
  source: Source;
  /** Boutique switched on: the Boutique app account to link, and whether it runs the whole shop. */
  boutique?: { tenant?: string | null; handOver?: boolean } | null;
  /** The shop's name, for a client being made. */
  name?: string | null;
  /** No email to the owner (a client being made: its welcome email names every app already). */
  quiet?: boolean;
};

/**
 * Change a client's modules. Returns the new state and what each module was told.
 * Idempotent: asking for what is already so changes nothing and tells nobody.
 */
export async function setModules(clientId: string, change: Change) {
  const asked = change.modules ?? {};
  for (const [m, v] of Object.entries(asked)) {
    if (!isModule(m)) throw new ModulesError(400, `"${m}" is not a module. The modules are ${MODULES.join(', ')}.`);
    if (typeof v !== 'boolean') throw new ModulesError(400, `Say ${m}: true or false.`);
  }
  const before = await state(clientId);
  const recorded = new Set((await prisma.clientModule.findMany({ where: { clientId }, select: { module: true } })).map(r => r.module));
  const after = { ...before.on, ...asked } as Record<Module, boolean>;
  // Logistics ships orders kept in Inventory: it goes with Inventory, or with Boutique (22 Dec 2026: the Boutique app's
  // orders are kept here too, so a boutique with Inventory off can still ship).
  if (after.logistics && !after.inventory && !after.boutique) {
    if (asked.logistics === true) throw new ModulesError(409, 'Logistics ships orders kept in ScaleEzy. Switch Inventory or Boutique on too.');
    after.logistics = false;
  }
  const changed = MODULES.filter(m => after[m] !== before.on[m]);
  // Asked for, never recorded (a client being made): written down too, though nothing changes for it.
  const toRecord = MODULES.filter(m => changed.includes(m) || (m in asked && !recorded.has(m)));
  if (!changed.length && !toRecord.length) return { ...before, told: [] as Module[], changed: { on: [] as Module[], off: [] as Module[] } };
  const turnedOn = changed.filter(m => after[m]), turnedOff = changed.filter(m => !after[m]);
  const byText = change.by ? `${change.by.name ?? change.by.userId}` : null;

  // 1. Each module's own switch first: any of them may refuse, and then nothing is recorded.
  if (turnedOff.includes('logistics')) {
    const logistics = await import('../logistics/parcels');
    await logistics.switchLogistics(clientId, false, { id: change.by?.userId ?? null }).catch((e: any) => { throw new ModulesError(e?.statusCode ?? 409, e?.message ?? 'Logistics could not be switched off.'); });
    // Logistics too (11 Dec 2026). It may refuse (a weight dispute still open) or not answer: then it stays on, both sides.
    const { tellOff } = await import('../logistics/switch');
    await tellOff(clientId).catch(async (e: any) => {
      await logistics.switchLogistics(clientId, true, { id: change.by?.userId ?? null });
      throw new ModulesError(e?.statusCode ?? 503, `${e?.message ?? 'Logistics did not answer.'} Logistics stays on.`);
    });
  }
  if (turnedOn.includes('logistics')) {
    const logistics = await import('../logistics/parcels');
    await logistics.switchLogistics(clientId, true, { id: change.by?.userId ?? null });
  }
  if (turnedOn.includes('boutique')) {
    const boutique = await import('../boutique');
    const linked = await prisma.boutiqueLink.findUnique({ where: { clientId }, select: { tenant: true, unlinkedAt: true } });
    const tenant = String(change.boutique?.tenant ?? (linked && !linked.unlinkedAt ? linked.tenant : '') ?? '').trim().toLowerCase();
    if (!tenant) throw new ModulesError(400, 'Say which Boutique app account runs this shop (its account name).');
    try {
      await boutique.enableForClient(clientId, tenant, change.name ?? before.name ?? null, { handOver: change.boutique?.handOver === true });
    } catch (e: any) { throw new ModulesError(e?.statusCode ?? 409, e?.message ?? 'The Boutique app account could not be linked.'); }
  }
  if (turnedOff.includes('boutique')) {
    const boutique = await import('../boutique');
    try { await boutique.disableForClient(clientId); } catch (e: any) { throw new ModulesError(e?.statusCode ?? 409, e?.message ?? 'The Boutique module could not be switched off.'); }
  }

  // 2. Recorded, version up.
  const version = await prisma.$transaction(async tx => {
    for (const m of toRecord) {
      await tx.clientModule.upsert({
        where: { clientId_module: { clientId, module: m } },
        create: { clientId, module: m, on: after[m], changedBy: byText, source: change.source },
        update: { on: after[m], changedAt: new Date(), changedBy: byText, source: change.source }
      });
    }
    const c = await tx.platformClient.upsert({
      where: { clientId },
      create: { clientId, name: (change.name ?? before.name ?? clientId).slice(0, 200), version: 1, createdBy: change.by?.userId ?? null },
      update: { version: { increment: 1 } }
    });
    return c.version;
  });
  inventoryCache.delete(clientId);

  // 2b. Logistics is told it has this shop (11 Dec 2026): after it is written down, because Logistics asks us back. When it
  // does not answer, the switch goes back, so a shop can never pack parcels nobody books.
  let logisticsProblem: string | null = null;
  if (turnedOn.includes('logistics')) {
    const { tellOn } = await import('../logistics/switch');
    await tellOn(clientId, change.name ?? before.name ?? null).catch(async (e: any) => {
      logisticsProblem = 'Logistics did not answer, so it stays off. Nothing is lost: switch it on again in a minute.';
      console.error(`[modules] ${clientId}: Logistics could not be told it is on: ${e?.message ?? e}`);
      const logistics = await import('../logistics/parcels');
      await logistics.switchLogistics(clientId, false, { id: change.by?.userId ?? null });
      await prisma.clientModule.update({ where: { clientId_module: { clientId, module: 'logistics' } }, data: { on: false, changedAt: new Date() } });
      after.logistics = false;
      turnedOn.splice(turnedOn.indexOf('logistics'), 1);
    });
    // Its stores follow, so the couriers know where to collect. Not waited for: they are sent again every hour.
    if (after.logistics) void import('../logistics/stores').then(s => s.sendStores(clientId)).catch(e => console.error(`[modules] ${clientId}: stores for Logistics: ${e?.message ?? e}`));
  }

  // 3. Inventory's feed to CRM: while CRM is on and the client's data is here (Inventory or Boutique on, 22 Dec 2026: the
  // Boutique app keeps its data in Inventory). CRM's hand-over (moved) is kept across off/on.
  await syncCrmFeed(clientId, after.crm && (after.inventory || after.boutique), change.by);

  // 4. Tell the modules with a door: every one ON gets the picture; one switched OFF is told it is off.
  const told = await queueDoors(clientId, version, m => after[m] ? 'connect' : turnedOff.includes(m) ? 'disconnect' : null);
  const { kick } = await import('./connect');
  kick(clientId, { by: change.by, source: change.source, changed: { on: turnedOn, off: turnedOff } });
  const now = await state(clientId);
  // The owner hears of it, in one email: what is new and how to open it, what is off (kept), and every app now.
  if (!change.quiet && (turnedOn.length || turnedOff.length)) void tellOwner(clientId, turnedOn, turnedOff, now.modules).catch(e => console.error('[modules] owner email:', e?.message ?? e));
  // Asked for Logistics alone: say it as the refusal it is. With other changes (or a client being made) those are done.
  if (logisticsProblem && !change.quiet && Object.keys(asked).length === 1) throw new ModulesError(503, logisticsProblem);
  return { ...now, told, changed: { on: turnedOn, off: turnedOff }, ...(logisticsProblem ? { problem: logisticsProblem } : {}) };
}

/** Every module with a door that `action` names is queued to be told this version (./connect.ts sends it). */
async function queueDoors(clientId: string, version: number, action: (m: Module) => 'connect' | 'disconnect' | null) {
  const told: Module[] = [];
  for (const m of DOORS) {
    const a = action(m);
    if (!a) continue;
    await prisma.moduleConnect.upsert({
      where: { clientId_module: { clientId, module: m } },
      create: { clientId, module: m, action: a, version, status: 'PENDING' },
      update: { action: a, version, status: 'PENDING', attempts: 0, nextAttemptAt: new Date(), lockedAt: null, lastError: null, answer: undefined, doneAt: null }
    });
    told.push(m);
  }
  return told;
}

/**
 * The boutique account was linked or unlinked by the Console's own Boutique routes, which do not go through setModules
 * (10 Dec 2026, for CRM): written down in the client's modules, and every module with a door that is on is told the new
 * picture, with a higher version. Without it CRM would go on trusting a link that is gone.
 */
export async function boutiqueLinkChanged(clientId: string, by: By) {
  const tenant = await boutiqueTenantOf(clientId);
  const on = tenant !== null, byText = by ? `${by.name ?? by.userId}` : null;
  const before = await state(clientId);
  const version = await prisma.$transaction(async tx => {
    await tx.clientModule.upsert({
      where: { clientId_module: { clientId, module: 'boutique' } },
      create: { clientId, module: 'boutique', on, changedBy: byText, source: 'console' },
      update: { on, changedAt: new Date(), changedBy: byText, source: 'console' }
    });
    return (await tx.platformClient.upsert({
      where: { clientId }, create: { clientId, name: before.name.slice(0, 200), version: 1, createdBy: by?.userId ?? null }, update: { version: { increment: 1 } }
    })).version;
  });
  inventoryCache.delete(clientId);
  // The CRM feed follows where the data is (22 Dec 2026): Boutique linked keeps it for a shop with Inventory off;
  // unlinked with Inventory off ends it.
  await syncCrmFeed(clientId, before.on.crm && (before.on.inventory || on), by);
  const told = await queueDoors(clientId, version, m => before.on[m] ? 'connect' : null);
  const { kick } = await import('./connect');
  kick(clientId, { by, source: 'console', changed: { on: on ? ['boutique'] : [], off: on ? [] : ['boutique'] } });
  return { version, told };
}

/** The modules with a door that know this client: switched on, or told about it before and not yet told it is off. */
export async function doorsKnowing(clientId: string): Promise<Module[]> {
  const [rows, told] = await Promise.all([
    prisma.clientModule.findMany({ where: { clientId }, select: { module: true, on: true } }),
    prisma.moduleConnect.findMany({ where: { clientId }, select: { module: true, action: true, status: true } })
  ]);
  return DOORS.filter(m => rows.some(r => r.module === m && r.on) || told.some(t => t.module === m && !(t.action === 'disconnect' && t.status === 'DONE')));
}

/**
 * The goodbye of a client being deleted (10 Dec 2026, found by CRM: a deleted shop stayed switched on in CRM and POS).
 * Nothing of the client is left to build the message from once it is gone, so the whole message is written on the row,
 * in the same transaction as the delete: it is sent, and retried, like any other (./connect.ts). No owner, no stores:
 * the person's details go with the client. The row stays afterwards, so the id is never given to another shop.
 */
export async function goodbyeRows(clientId: string, by: By) {
  const told = await doorsKnowing(clientId);
  if (!told.length) return [];
  const [picture, before] = await Promise.all([pictureOf(clientId, { by, source: 'console' }), prisma.moduleConnect.findMany({ where: { clientId }, select: { version: true } })]);
  const version = Math.max(picture.version, ...before.map(b => b.version)) + 1;
  const goodbye = { ...picture, version, owner: null, stores: [], modules: [], boutiqueTenant: null, changed: { on: [], off: picture.modules }, off: [...MODULES] };
  return told.map(module => ({ clientId, module: module as string, action: 'disconnect', version, status: 'PENDING', answer: { goodbye } as any }));
}

/** The Boutique app account (CRM-B tenant) linked to this client now, or null: never linked, or unlinked. */
export async function boutiqueTenantOf(clientId: string): Promise<string | null> {
  const l = await prisma.boutiqueLink.findUnique({ where: { clientId }, select: { tenant: true, unlinkedAt: true } });
  return l && !l.unlinkedAt ? l.tenant : null;
}

/**
 * Which shop is this boutique account? For CRM, which the Boutique app calls by its account name only (10 Dec 2026).
 * Answered only for a shop that has CRM: switched on in its modules, or, for a shop older than that record, with CRM's
 * feed on. A tenant can move to another shop (services/boutique absorb), so the caller must not keep this for long.
 */
export async function crmShopOfTenant(tenantIn: string) {
  const tenant = String(tenantIn ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{1,62}$/.test(tenant)) return null;
  const l = await prisma.boutiqueLink.findUnique({ where: { tenant }, select: { clientId: true, unlinkedAt: true } });
  if (!l || l.unlinkedAt) return null;
  const rec = await prisma.clientModule.findUnique({ where: { clientId_module: { clientId: l.clientId, module: 'crm' } }, select: { on: true } });
  const crm = rec ? rec.on : !!(await prisma.moduleSubscription.findUnique({ where: { clientId_module: { clientId: l.clientId, module: 'crm' } }, select: { clientId: true } }));
  return crm ? { clientId: l.clientId, tenant, active: true as const } : null;
}

/**
 * Put back any CRM feed a module change dropped that should be on (22 Dec 2026): CRM on, data here (Inventory or Boutique
 * on), and no feed. Before the Boutique rule, switching Inventory off for a boutique dropped its feed (jyoti-atelier,
 * 12:39); this mends such shops when the server starts. It only adds what is missing; nothing on is switched off.
 */
export async function reconcileCrmFeeds() {
  const crmOn = await prisma.clientModule.findMany({ where: { module: 'crm', on: true }, select: { clientId: true } });
  const mended: string[] = [];
  for (const { clientId } of crmOn) {
    if (!(await dataInInventory(clientId))) continue;
    if (await prisma.moduleSubscription.findUnique({ where: { clientId_module: { clientId, module: 'crm' } }, select: { clientId: true } })) continue;
    await syncCrmFeed(clientId, true, null);
    // CRM is told the picture again with a newer version (22 Dec 2026, agreed with CRM): it answers "the feed came back"
    // with a catch-up copy from where it last read, so changes made while the feed was gone are not lost. Nothing manual.
    const version = (await prisma.platformClient.update({ where: { clientId }, data: { version: { increment: 1 } }, select: { version: true } }).catch(() => null))?.version;
    if (version) {
      await queueDoors(clientId, version, m => (m === 'crm' ? 'connect' : null));
      const { kick } = await import('./connect');
      kick(clientId, { by: null, source: 'backfill', changed: { on: [], off: [] } });
    }
    mended.push(clientId);
  }
  if (mended.length) console.log(`[modules] CRM feed put back for ${mended.join(', ')} (CRM on, data kept here)`);
  return mended;
}

/**
 * Re-link the till of a boutique whose Inventory was switched off before the Boutique rule (22 Dec 2026, jyoti-atelier:
 * POS was told [pos, crm, boutique] at 12:39 and Inventory retired its till keys). Only POS on + Inventory OFF + Boutique ON
 * with no working till key: POS is told the picture again with a newer version, so the POS switch makes a fresh key and
 * hands it over (pos-switch connect). A shop with Inventory on is the key doctor's, and never touched here.
 */
export async function reconcileBoutiquePosLinks() {
  const posOn = await prisma.clientModule.findMany({ where: { module: 'pos', on: true }, select: { clientId: true } });
  const relinked: string[] = [];
  for (const { clientId } of posOn) {
    const rows = await prisma.clientModule.findMany({ where: { clientId, module: { in: ['inventory', 'boutique'] } }, select: { module: true, on: true } });
    const inventoryOff = rows.some(r => r.module === 'inventory' && !r.on);
    const boutiqueOn = rows.some(r => r.module === 'boutique' && r.on);
    if (!inventoryOff || !boutiqueOn) continue;
    const { POS_ONLY } = await import('../../utils/posConnection');
    const working = await prisma.storefrontConnection.count({ where: { clientId, ...POS_ONLY, name: 'POS', status: { in: ['ACTIVE', 'PENDING_SYNC'] } } as any });
    if (working) continue;
    const version = (await prisma.platformClient.update({ where: { clientId }, data: { version: { increment: 1 } }, select: { version: true } })).version;
    await queueDoors(clientId, version, m => (m === 'pos' ? 'connect' : null));
    const { kick } = await import('./connect');
    kick(clientId, { by: null, source: 'backfill', changed: { on: [], off: [] } });
    relinked.push(clientId);
  }
  if (relinked.length) console.log(`[modules] till link re-sent to POS for ${relinked.join(', ')} (Boutique on, Inventory off, no till key)`);
  return relinked;
}

async function syncCrmFeed(clientId: string, want: boolean, by: By) {
  const sub = await prisma.moduleSubscription.findUnique({ where: { clientId_module: { clientId, module: 'crm' } } });
  if (want && !sub) {
    await moduleSubscriptions.enable(clientId, 'crm', by ? `console:${by.userId}` : 'modules');
    const kept = (await prisma.clientModule.findUnique({ where: { clientId_module: { clientId, module: 'crm' } }, select: { kept: true } }))?.kept as any;
    if (kept?.moved) await prisma.moduleSubscription.update({ where: { clientId_module: { clientId, module: 'crm' } }, data: { moved: kept.moved } });
  } else if (!want && sub) {
    if (sub.moved) await prisma.clientModule.update({ where: { clientId_module: { clientId, module: 'crm' } }, data: { kept: { moved: sub.moved } } }).catch(() => undefined);
    await moduleSubscriptions.disable(clientId, 'crm');
  }
}

/** The whole picture sent to every module (the agreed body, 26 Nov 2026). */
export async function pictureOf(clientId: string, extra: { by?: By; source?: Source | string; changed?: { on: Module[]; off: Module[] } } = {}) {
  const s = await state(clientId);
  const [settings, login, client, stores, boutiqueTenant] = await Promise.all([
    prisma.clientSettings.findUnique({ where: { clientId }, select: { businessName: true } }),
    prisma.user.findFirst({ where: { clientId, roles: { some: { role: { name: 'SUPER_ADMIN' } } } }, orderBy: { createdAt: 'asc' }, select: { name: true, email: true, phone: true } }),
    prisma.platformClient.findUnique({ where: { clientId }, select: { owner: true } }),
    s.on.inventory || s.on.boutique ? prisma.stockLocation.findMany({ where: { clientId, active: true }, select: { id: true, code: true, name: true }, orderBy: { createdAt: 'asc' } }) : Promise.resolve([]),
    boutiqueTenantOf(clientId)
  ]);
  return {
    clientId, version: s.version, at: new Date().toISOString(),
    shopName: settings?.businessName?.trim() || s.name,
    // The owner's login here; for a client with none (a boutique made by the Boutique app), the owner it named.
    owner: login ? { name: login.name ?? 'Owner', email: login.email ?? null, phone: login.phone ?? null } : ((client?.owner as any) ?? null),
    stores, modules: s.modules,
    // The Boutique app account linked to this shop (10 Dec 2026): CRM knows the shop from it when the Boutique app calls.
    boutiqueTenant,
    changed: extra.changed ?? { on: [], off: [] },
    // Every module switched OFF and still off, read from the records each time (26 Nov 2026, the joint round with
    // CRM): `changed` says only what this version changed and is lost on a resend after a restart, a "Tell it now",
    // or a second change made before the first was sent; `off` is always whole. CRM stops telling a module on it.
    off: MODULES.filter(m => !s.on[m] && (s as any).since?.[m]?.on === false),
    by: extra.by ?? null, source: extra.source ?? 'console'
  };
}

async function tellOwner(clientId: string, on: Module[], off: Module[], now: Module[]) {
  const owner = await prisma.user.findFirst({ where: { clientId, status: 'ACTIVE' as any, roles: { some: { role: { name: 'SUPER_ADMIN' } } } }, orderBy: { createdAt: 'asc' }, select: { name: true, email: true } });
  if (!owner?.email) return; // a boutique-only shop: the Boutique app tells its own people
  const [settings, link] = await Promise.all([
    prisma.clientSettings.findUnique({ where: { clientId }, select: { businessName: true } }),
    prisma.boutiqueLink.findUnique({ where: { clientId }, select: { tenant: true, unlinkedAt: true } })
  ]);
  const { mailService } = await import('../mail.service');
  await mailService.sendModulesChanged({
    recipientName: owner.name ?? 'there', email: owner.email, shopName: settings?.businessName?.trim() || (await state(clientId)).name,
    on, off, now, boutiqueTenant: link && !link.unlinkedAt ? link.tenant : null
  });
}

/** The owner a client with no owner login here names (the Boutique app): { name, email?, phone? }. */
export async function setOwner(clientId: string, owner: unknown, name?: string | null) {
  const o: any = owner && typeof owner === 'object' ? owner : null;
  if (!o) return;
  const ownerName = typeof o.name === 'string' ? o.name.trim().slice(0, 120) : '';
  const email = typeof o.email === 'string' && o.email.trim() ? o.email.trim().toLowerCase().slice(0, 160) : null;
  const phone = typeof o.phone === 'string' && o.phone.trim() ? o.phone.trim().slice(0, 20) : null;
  if (ownerName.length < 2 || (!email && !phone)) throw new ModulesError(400, "The owner needs a name, and an email or phone: they sign in to POS with it.");
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ModulesError(400, "That owner email does not look right.");
  await prisma.platformClient.upsert({ where: { clientId }, create: { clientId, name: (name ?? clientId).slice(0, 200), owner: { name: ownerName, email, phone } }, update: { owner: { name: ownerName, email, phone } } });
}
