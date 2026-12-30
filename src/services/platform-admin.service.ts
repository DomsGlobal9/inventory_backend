import { seedSells, type Sells } from './shop-setup';
import { linkTrusted, clientIdInUse } from './boutique';
import { MODULES } from './client-modules';
import crypto from 'crypto';
import { readablePassword } from '../lib/readablePassword';
import { whatsappClient, whatsappConfigured } from './whatsapp/client';
import { prisma } from '../lib/prisma';
import { inventoryValueFor, inventoryValueByClient, valuationCaveatFor } from '../lib/inventoryValuation';
import { forgetIdentity, forgetClientIdentities } from '../lib/identityCache';
import { AuthService } from './auth.service';
import { seedRolesForClient } from './rbac-seed.service';
import { seedCatalogDefaultsForClient } from './catalog-seed.service';
import { tryOnUsageService } from './tryon';
import { supportTicketService } from './support-ticket.service';
import { buildUnifiedAuditFeed } from './audit-feed.service';
import { encryptCredential, decryptCredential } from '../lib/credentialEncryption';
import { mailService } from './mail.service';
import { mediaStorage } from '../lib/mediaStorage';

const generateTempPassword = () => readablePassword();   // same scheme as team.service.ts

/**
 * How far a shop has got with racks and shelves, in three counts and a state, so the console can
 * see who is stuck halfway instead of guessing. Three small grouped queries, whatever the shop's size.
 *
 * "Shelves done" is the onboarding measure (somebody stood there); "% shelved" is the stock measure
 * right now, and it falls again whenever new stock arrives. They are never rolled into one number.
 */
async function shelvesProgressFor(clientId: string) {
  const [spots, states, [totals], fills] = await Promise.all([
    prisma.storageSpot.count({ where: { clientId, active: true } }),
    prisma.spotFillState.groupBy({ by: ['state'], where: { clientId }, _count: { _all: true } }),
    prisma.$queryRaw<{ shelved: bigint | null; held: bigint | null }[]>`
      SELECT
        (SELECT COALESCE(SUM(quantity), 0) FROM spot_stocks WHERE client_id = ${clientId}) AS shelved,
        (SELECT COALESCE(SUM(quantity), 0) FROM inventory_stocks WHERE client_id = ${clientId} AND quantity > 0) AS held`,
    prisma.locationFirstFill.groupBy({ by: ['state'], where: { clientId }, _count: { _all: true } })
  ]);
  const completed = states.find(s => s.state === 'COMPLETED')?._count._all ?? 0;
  const skipped = states.find(s => s.state === 'SKIPPED')?._count._all ?? 0;
  const shelved = Number(totals?.shelved ?? 0);
  const held = Number(totals?.held ?? 0);
  return {
    spots,
    shelvesDone: completed,
    shelvesSkipped: skipped,
    piecesShelved: shelved,
    piecesHeld: held,
    percentShelved: held > 0 ? Math.round((shelved / held) * 100) : 0,
    // A shop is only "done" when it has finished a first fill somewhere and is not still filling.
    state: spots === 0
      ? 'NOT_STARTED'
      : fills.some(f => f.state === 'FILLING')
        ? 'FILLING'
        : fills.some(f => f.state === 'FINISHED')
          ? 'DONE'
          : completed === 0 ? 'RACKS_ONLY' : 'FILLING'
  };
}

/** GST state codes to names (GSTN's list; same as frontend utils/gstStates.js), for the address a bill prints. */
const GST_STATE_NAMES: Record<string, string> = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana',
  '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland',
  '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand',
  '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat', '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh', '97': 'Other Territory', '99': 'Centre Jurisdiction'
};

export class PlatformAdminService {
  // There is no local `Client` registry (see SUPER_ADMIN_PLAN.md) -- every clientId this
  // console can ever show is derived from the `User` table, so a client with zero users
  // is invisible here. That's a known, documented limitation, not a bug.
  // Aggregated across ALL tenants in a fixed number of queries.
  //
  // This used to be `Promise.all(clientIds.map(id => this.getClientSummary(id)))`, and
  // getClientSummary itself fires 7 queries in its own Promise.all -- so the console's
  // front page issued 7 x (tenant count) queries simultaneously. At 16 tenants that is 112
  // concurrent queries against a Prisma pool of ~17 over a pgbouncer pooler: measured at
  // 6.8s for a single load, and 4 of 6 concurrent loads failing outright with pool-timeout
  // 500s. It degraded linearly with every client onboarded -- i.e. it got worse precisely
  // as the product succeeded. Now it is 6 grouped queries regardless of tenant count.
  async listClients() {
    const [userTenants, userStats, activeUserStats, productCounts, activeProductCounts, alertCounts, valueSums, superAdmins, boutiqueLinks, settings, platformClients, moduleRows] =
      await Promise.all([
        prisma.user.findMany({ distinct: ['clientId'], select: { clientId: true } }),
        prisma.user.groupBy({
          by: ['clientId'],
          _count: { _all: true },
          _max: { lastLoginAt: true, lastActiveAt: true }
        }),
        // Suspension is not a stored flag on this platform -- it is "every account in the
        // workspace is deactivated" -- so the only way to see it is to count the live ones.
        // getClientSummary already does this for the single-client page. The LIST did not,
        // which meant a suspended tenant was indistinguishable from a working one on the very
        // screen whose job is monitoring every tenant at a glance: same card, same "In
        // Progress" badge (which is onboarding, not account status), same user count.
        // Verified by suspending a tenant and finding the word "suspend" nowhere on the page.
        prisma.user.groupBy({
          by: ['clientId'],
          where: { status: 'ACTIVE' as any },
          _count: { _all: true }
        }),
        prisma.product.groupBy({
          by: ['clientId'],
          where: { status: { notIn: ['TRASHED'] as any } },
          _count: { _all: true }
        }),
        prisma.product.groupBy({
          by: ['clientId'],
          where: { status: 'ACTIVE' as any },
          _count: { _all: true }
        }),
        prisma.inventoryAlert.groupBy({
          by: ['clientId'],
          where: { isResolved: false },
          _count: { _all: true }
        }),
        // Valued the same way the merchant's own dashboard values it. Summing the stored
        // inventory_value column here was the cause of the console and the dashboard showing
        // different money for the same shop -- see inventoryValuation.ts. Still one query.
        inventoryValueByClient(),
        // Earliest SUPER_ADMIN per client -- ordered ascending so the first row seen for a
        // clientId is the one getClientSummary would have picked.
        prisma.user.findMany({
          where: { roles: { some: { role: { name: 'SUPER_ADMIN' } } } },
          select: { clientId: true, name: true, email: true },
          orderBy: { createdAt: 'asc' }
        }),
        // Which of our clients have the Boutique module on. Only clients with logins are listed: a boutique-only shop
        // (made by the boutique app, no logins) is the boutique's, not ours, and the Console shows nothing about it
        // (owner, 14 Nov 2026).
        prisma.boutiqueLink.findMany({ where: { unlinkedAt: null }, select: { clientId: true, tenant: true } }),
        // The shop's own name and its apps (23 Dec 2026): the Console names shops, not ids. Still one query each.
        prisma.clientSettings.findMany({ select: { clientId: true, businessName: true } }),
        prisma.platformClient.findMany({ select: { clientId: true, name: true } }),
        prisma.clientModule.findMany({ select: { clientId: true, module: true, on: true } })
      ]);
    const names = new Map(platformClients.map(c => [c.clientId, c.name.trim()]));
    for (const s of settings) if (s.businessName?.trim()) names.set(s.clientId, s.businessName.trim());
    const switches = new Map(moduleRows.map(m => [`${m.clientId} ${m.module}`, m.on]));
    const boutiques = new Map(boutiqueLinks.map(b => [b.clientId, b]));
    const tenants = userTenants;

    const byClient = <T extends { clientId: string }>(rows: T[]) =>
      new Map(rows.map(r => [r.clientId, r]));

    const users = byClient(userStats);
    const activeUsers = byClient(activeUserStats);
    const products = byClient(productCounts);
    const activeProducts = byClient(activeProductCounts);
    const alerts = byClient(alertCounts);
    const values = valueSums; // already a Map<clientId, number>

    const admins = new Map<string, { name: string | null; email: string | null }>();
    for (const a of superAdmins) if (!admins.has(a.clientId)) admins.set(a.clientId, a);

    return tenants.map(({ clientId }) => {
      const productCount = products.get(clientId)?._count._all ?? 0;
      const activeProductCount = activeProducts.get(clientId)?._count._all ?? 0;
      const admin = admins.get(clientId);

      const userCount = users.get(clientId)?._count._all ?? 0;
      const activeUserCount = activeUsers.get(clientId)?._count._all ?? 0;

      return {
        clientId,
        // What the shop calls itself in its own Settings, else the name it joined with, else null (the id is shown).
        shopName: names.get(clientId) || null,
        // Same rule as client-modules state(): Inventory never recorded counts as on, every other app off.
        modules: MODULES.filter(m => switches.get(`${clientId} ${m}`) ?? m === 'inventory'),
        userCount,
        activeUserCount,
        // A workspace with people in it and none of them able to sign in is a suspended one.
        // Guarded on userCount so a brand-new tenant with no accounts yet is not labelled
        // suspended before anybody has been invited to it.
        suspended: userCount > 0 && activeUserCount === 0,
        lastLoginAt: users.get(clientId)?._max.lastLoginAt ?? null,
        lastActiveAt: users.get(clientId)?._max.lastActiveAt ?? null,
        productCount,
        activeProductCount,
        activeAlertCount: alerts.get(clientId)?._count._all ?? 0,
        inventoryValue: values.get(clientId) ?? 0,
        // Same heuristic as getClientSummary -- kept identical so the list and the
        // single-client overview can never disagree about a client's status.
        onboardingStatus:
          productCount === 0 ? 'NOT_STARTED' : activeProductCount === 0 ? 'IN_PROGRESS' : 'ACTIVE',
        adminName: admin?.name || null,
        adminEmail: admin?.email || null,
        // The boutique account, when this client has the Boutique module on.
        boutiqueAccount: boutiques.get(clientId)?.tenant ?? null
      };
    });
  }

  async getClientSummary(clientId: string) {
    const [userCount, activeUserCount, activityAgg, productCount, activeProductCount, alertCount, inventoryValue, valuationCaveat, adminUser, settings, platformClient] = await Promise.all([
      prisma.user.count({ where: { clientId } }),
      // Suspension is not a stored flag -- it is "every account is deactivated". Counting the
      // active ones is what lets the console show a suspended client as suspended rather than
      // as one that merely happens to have nobody signed in.
      prisma.user.count({ where: { clientId, status: 'ACTIVE' } }),
      prisma.user.aggregate({ where: { clientId }, _max: { lastLoginAt: true, lastActiveAt: true } }),
      prisma.product.count({ where: { clientId, status: { notIn: ['TRASHED'] } } }),
      prisma.product.count({ where: { clientId, status: 'ACTIVE' } }),
      prisma.inventoryAlert.count({ where: { clientId, isResolved: false } }),
      // The merchant's own dashboard figure, not a second opinion on it.
      inventoryValueFor(clientId),
      // And how much of it rests on a selling price rather than a cost. The merchant's
      // dashboard has always disclosed this; the console showed the same inflated number in
      // silence, which is worse here -- a merchant knows they never entered costs, while
      // Scaleezy is looking at forty shops and cannot tell which figures are real.
      valuationCaveatFor(clientId),
      prisma.user.findFirst({
        where: { clientId, roles: { some: { role: { name: 'SUPER_ADMIN' } } } },
        select: { name: true, email: true },
        orderBy: { createdAt: 'asc' }
      }),
      prisma.clientSettings.findUnique({ where: { clientId }, select: { businessName: true } }),
      prisma.platformClient.findUnique({ where: { clientId }, select: { name: true } })
    ]);

    const shelves = await shelvesProgressFor(clientId);

    // Onboarding is a heuristic, not a stored concept -- there's no onboarding-flow
    // model anywhere in this schema. "Has ever created a product" is the simplest
    // honest signal available locally.
    const onboardingStatus = productCount === 0 ? 'NOT_STARTED' : activeProductCount === 0 ? 'IN_PROGRESS' : 'ACTIVE';

    return {
      clientId,
      shopName: settings?.businessName?.trim() || platformClient?.name.trim() || null,
      userCount,
      activeUserCount,
      lastLoginAt: activityAgg._max.lastLoginAt,
      // What actually happened most recently in this client's inventory, not just when
      // someone last typed a password -- backed by lastActiveAt (bumped on every
      // authenticated business request, see activity-tracker.middleware.ts).
      lastActiveAt: activityAgg._max.lastActiveAt,
      productCount,
      activeProductCount,
      activeAlertCount: alertCount,
      inventoryValue,
      valuationCaveat,
      onboardingStatus,
      // Where this shop has got to with racks and shelves, so a quiet shop can be helped rather
      // than guessed about. Two numbers, because they answer different questions: how far round the
      // shop somebody has been, and how much of the stock is on a shelf right now.
      shelves,
      adminName: adminUser?.name || null,
      adminEmail: adminUser?.email || null
    };
  }

  async listAllUsers() {
    return prisma.user.findMany({
      select: {
        id: true,
        clientId: true,
        name: true,
        email: true,
        status: true,
        lastLoginAt: true,
        lastActiveAt: true,
        createdAt: true,
        roles: { select: { role: { select: { name: true } } } }
      },
      // Postgres sorts NULL as the largest value by default, so a plain `desc` here puts
      // every user who has never been active ahead of everyone with real recent activity --
      // the opposite of "most recently active first". `nulls: 'last'` fixes that.
      orderBy: { lastActiveAt: { sort: 'desc', nulls: 'last' } }
    });
  }

  async getClientUsers(clientId: string) {
    return prisma.user.findMany({
      where: { clientId },
      select: {
        id: true,
        name: true,
        email: true,
        status: true,
        lastLoginAt: true,
        lastActiveAt: true,
        createdAt: true,
        roles: { select: { role: { select: { name: true } } } }
      },
      orderBy: { createdAt: 'desc' }
    });
  }

  async assumeClient(platformAdminId: string, clientId: string) {
    const userCount = await prisma.user.count({ where: { clientId } });
    if (userCount === 0) {
      throw new Error('Unknown client -- no users found for this clientId');
    }

    // Assuming a new client implicitly ends the previous impersonation; the UI keeps
    // only one sessionId in localStorage, so the old one would otherwise be unreachable.
    await this.endOpenSessionsForAdmin(platformAdminId);

    const session = await prisma.platformAdminSession.create({
      data: { platformAdminId, clientId }
    });

    return session;
  }

  // Closes any impersonation row still marked open for this admin. endAssumedSession
  // only ever fired from the "Exit to Console" button, so assuming a second client,
  // signing out, or just closing the tab left the previous row with endedAt = null --
  // badged ACTIVE forever in the Audit Log, and shown to the client's own team as
  // "a Scaleezy admin is currently inside your account".
  async endOpenSessionsForAdmin(platformAdminId: string) {
    return prisma.platformAdminSession.updateMany({
      where: { platformAdminId, endedAt: null },
      data: { endedAt: new Date() }
    });
  }

  async endAssumedSession(sessionId: string) {
    return prisma.platformAdminSession.update({
      where: { id: sessionId },
      data: { endedAt: new Date() }
    });
  }

  // Turns "Acme Boutique Pvt Ltd" into "acme-boutique-pvt-ltd", then disambiguates
  // against every clientId already known locally (derived from Users, same as
  // listClients -- there's no separate Client registry to check against).
  private async generateClientId(companyName: string) {
    const base = companyName
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'client';

    // Free everywhere, not just among logins: a boutique-only shop (no logins) may already be "boutique-lakshmi",
    // and a new client given that id would open the boutique's stock.
    if (!(await clientIdInUse(base))) return base;

    let suffix = 2;
    while (await clientIdInUse(`${base}-${suffix}`)) suffix++;
    return `${base}-${suffix}`;
  }

  /**
   * A brand-new workspace.
   *
   * `businessPhone` is optional because onboarding does not only come from a signup enquiry -- the
   * console can create a workspace with nothing but a name -- but where there IS a number it should
   * arrive with the shop rather than be typed a second time.
   */
  async onboardClient(companyName: string, adminName: string, adminEmail: string, businessPhone?: string | null, more: {
    ownerPhone?: string | null; shopPhone?: string | null; address?: string | null; city?: string | null;
    stateCode?: string | null; pin?: string | null; storeName?: string | null; gstin?: string | null;
    sells?: Sells | null; boutiqueTenant?: string | null;
    /** One-switch onboarding (26 Nov 2026): the modules the client starts with, for the welcome email. */
    modules?: string[];
  } = {}) {
    // One line, as a bill prints it: "12-4-56, Main Bazaar, Vijayawada, Andhra Pradesh 520001".
    const stateName = more.stateCode ? GST_STATE_NAMES[more.stateCode] ?? null : null;
    const fullAddress = [more.address, more.city, [stateName, more.pin].filter(Boolean).join(' ')].filter(Boolean).join(', ') || null;
    const clientId = await this.generateClientId(companyName);

    const tempPassword = readablePassword();
    const hashed = await AuthService.hashPassword(tempPassword);
    // Same reversible-encryption scheme as Team & Users (team.service.ts) -- this account
    // is itself a team member of the new client, so its password should be viewable there
    // too, not just at the moment of onboarding.
    const passwordEncrypted = encryptCredential(tempPassword);

    const roleIds = await seedRolesForClient(clientId);
    await seedCatalogDefaultsForClient(clientId);
    // Its monthly photo limit (Console, Photo limits). A shop is never refused because this could not be written.
    await tryOnUsageService.startNewShop(clientId).catch(e => console.error(`[onboard] the starting photo limit of ${clientId} was not set:`, e?.message ?? e));

    // Every stock movement requires a locationId, and a freshly onboarded client had NO
    // locations at all -- so their very first product silently lost its opening stock:
    // variant.service's resolveInitialStockLocationIds returned [], applyInitialStock
    // looped over nothing, and the UI still reported "Product created successfully" while
    // the quantity went nowhere. That resolver already looks for exactly this code, so the
    // MAIN-STORE location was always the intended default -- onboarding just never made it.
    // Created here so a new workspace is usable the moment the client logs in; they can
    // rename it or add more under Settings -> Stock Locations.
    const firstStore = await prisma.stockLocation.create({
      data: {
        clientId, code: 'MAIN-STORE', name: more.storeName || 'Main Store', type: 'STORE', active: true,
        // The till prints the store's own address and phone first.
        address: fullAddress, phone: (businessPhone ?? more.shopPhone ?? more.ownerPhone ?? '').trim() || null
      }
    });

    // The shop's name, kept rather than discarded.
    //
    // companyName arrived here from the signup form -- "Tell us what the shop is called" --
    // and was used only to derive the clientId before being dropped. So client_settings was
    // empty for every client on the platform: the day book printed no business name, orders
    // sent on WhatsApp signed off with whoever happened to be logged in, and the shop had to
    // type its own name in again to see it anywhere. It was asked for once already.
    //
    // Same reasoning as MAIN-STORE above: a new workspace should be usable, and correct,
    // the moment the owner logs in.
    // upsert, not create: generateClientId is deterministic enough that a retried onboarding
    // can land on the same clientId, and failing the whole thing on a duplicate settings row
    // would be a poor reason to lose a client's provisioning.
    /*
     * The phone the shop gave when they enquired, carried in.
     *
     * It was asked for at signup, now proved with a code, and then dropped on the floor: onboarding
     * took the company, the name and the email and nothing else, so a brand-new workspace had no
     * phone number anywhere. That is the number a purchase order's letterhead prints, the contact
     * the online shop is legally required to publish, and the one somebody would pick when linking
     * WhatsApp -- and every one of them started blank for a number we already had in our hand.
     *
     * Seeded, not bound: it goes in as the starting value and Settings can change it, because the
     * person who filled the form is not always the shop's front desk.
     */
    // The shop's phone; the owner's mobile when the form left it blank.
    const shopPhone = (businessPhone ?? more.shopPhone ?? more.ownerPhone ?? '').trim() || null;
    // GST is optional: only a GSTIN makes the shop registered. The state is kept either way.
    const gst = more.gstin
      ? { gstNumber: more.gstin, gstRegistration: 'REGULAR', gstStateCode: more.gstin.slice(0, 2) }
      : more.stateCode ? { gstStateCode: more.stateCode } : {};
    await prisma.clientSettings.upsert({
      where: { clientId },
      create: { clientId, businessName: companyName.trim() || null, businessPhone: shopPhone, businessAddress: fullAddress, ...gst },
      update: {
        businessName: companyName.trim() || null,
        ...(fullAddress ? { businessAddress: fullAddress } : {}),
        ...gst,
        // Never overwrites a number a shop has already set for itself.
        ...(shopPhone ? { businessPhone: shopPhone } : {})
      }
    });

    /*
     * And the nightly Day Book knows where to go, once the owner switches it on. Left blank, the
     * first thing they meet in Settings is a form asking for a number we were already told.
     * Switched OFF regardless: seeding a destination is not consent to be messaged nightly.
     */
    // The owner's own mobile first: the Day Book goes to a person, not a shop landline.
    const dayBookPhone = more.ownerPhone ?? shopPhone;
    if (dayBookPhone) {
      const digits = dayBookPhone.replace(/\D/g, '');
      if (digits.length >= 10) {
        await prisma.whatsAppSettings.upsert({
          where: { clientId },
          create: { clientId, dayBookTo: digits.length === 10 ? `91${digits}` : digits },
          update: {}
        }).catch(() => { /* a shop with settings already is a shop that has chosen; leave it */ });
      }
    }

    // What the shop sells, when we know it (the owner confirms at first sign-in), and its boutique, linked at once.
    await seedSells(clientId, more.sells ?? null);
    // The store made above may be tidied away: when the boutique brings its own place, with its stock, that place
    // becomes the main store, not the empty one made a moment ago (Jyoti Atelier, 23 Nov).
    const boutique = more.boutiqueTenant ? await linkTrusted(more.boutiqueTenant, clientId, companyName.trim() || null, [firstStore.id]) : null;

    const user = await prisma.user.create({
      data: { clientId, name: adminName, email: adminEmail, phone: more.ownerPhone ?? null, password: hashed, passwordEncrypted, status: 'ACTIVE' }
    });

    await prisma.userRole.create({
      data: { userId: user.id, roleId: roleIds.SUPER_ADMIN }
    });

    // The shop owner's login is the last thing standing between onboarding and them actually
    // using the product, and until now it left this building by being read off a console
    // screen and typed into a message by hand.
    const delivery = await mailService.sendCredentials({
      recipientName: adminName, email: adminEmail, password: tempPassword, roleLabel: 'SUPER_ADMIN',
      shopName: companyName.trim() || null
    });

    // Then the welcome: the owner, and only the owner (the user's rule, 26 Oct). Sent after the
    // login on purpose -- it says "your login came in a separate email", so that one goes first.
    // Never fails the onboarding; it reports, like the login does.
    const welcome = await mailService.sendWelcome({
      recipientName: adminName, email: adminEmail, shopName: companyName.trim() || 'Your shop',
      modules: (more.modules ?? ['inventory']) as any, boutiqueTenant: more.boutiqueTenant ?? null
    });

    return {
      clientId, adminName, adminEmail, tempPassword, emailed: delivery.sent, emailReason: delivery.reason,
      welcomed: welcome.sent, welcomeReason: welcome.reason,
      sells: more.sells ?? null, boutique
    };
  }

  // ─── SUSPENDING AND DELETING A CLIENT ───────────────────────────────────────

  /**
   * Suspends a client: nobody in it can sign in, and nothing of theirs is touched.
   *
   * Reversible by design, and the reason it exists separately from deletion. Almost every real
   * reason to cut off access -- unpaid invoice, a dispute, suspected misuse -- is temporary,
   * and reaching for deletion in those cases destroys a shop's records to solve a billing
   * problem.
   *
   * Storefront connections are paused too. Leaving them running would mean a suspended shop's
   * website carrying on being updated with live stock, which is the opposite of suspended.
   */
  async setClientSuspended(clientId: string, suspended: boolean) {
    const result = await prisma.$transaction(async (tx) => {
      // Two presses at once wait for each other, or the second would write down a shop that is already off.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`client-pause:${clientId}`}))`;
      const pause = await tx.clientPause.findUnique({ where: { clientId } });

      if (suspended) {
        const [people, connections, shop] = await Promise.all([
          tx.user.findMany({ where: { clientId, status: 'ACTIVE' }, select: { id: true } }),
          // A till that has not finished its first sync sells too, so it stops as well.
          tx.storefrontConnection.findMany({ where: { clientId, status: { in: ['ACTIVE', 'PENDING_SYNC'] } }, select: { id: true, status: true } }),
          tx.onlineShop.findFirst({ where: { clientId, isLive: true }, select: { id: true } })
        ]);
        const before = (pause?.connections ?? []) as { id: string; status: string }[];
        const kept = {
          people: [...new Set([...(pause?.people ?? []), ...people.map(p => p.id)])],
          connections: [...before.filter(b => !connections.some(c => c.id === b.id)), ...connections],
          shopWasOpen: !!shop || !!pause?.shopWasOpen
        };
        if (people.length || connections.length || shop || pause) {
          await tx.clientPause.upsert({ where: { clientId }, create: { clientId, ...kept }, update: kept });
        }
        // Ends every sign-in for good, so switching on does not revive one copied meanwhile.
        await tx.user.updateMany({ where: { id: { in: people.map(p => p.id) } }, data: { status: 'INACTIVE', sessionVersion: { increment: 1 } } });
        await tx.storefrontConnection.updateMany({ where: { id: { in: connections.map(c => c.id) } }, data: { status: 'DISABLED' } });
        // The shop's page says it is closed: nobody may order from, or pay, a shop whose own people cannot sign in.
        if (shop) await tx.onlineShop.updateMany({ where: { clientId }, data: { isLive: false } });
        return { people: people.length, connections: connections.length };
      }

      // Switched off before 30 Dec 2026, when nothing was written down: everybody comes back and the tills stay as they are.
      if (!pause) {
        const anyoneIn = await tx.user.count({ where: { clientId, status: 'ACTIVE' } });
        if (anyoneIn) return { people: 0, connections: 0 };
        return { people: (await tx.user.updateMany({ where: { clientId }, data: { status: 'ACTIVE' } })).count, connections: 0 };
      }
      const people = await tx.user.updateMany({ where: { clientId, id: { in: pause.people } }, data: { status: 'ACTIVE' } });
      let connections = 0;
      for (const c of pause.connections as { id: string; status: 'ACTIVE' | 'PENDING_SYNC' }[]) {
        connections += (await tx.storefrontConnection.updateMany({ where: { clientId, id: c.id, status: 'DISABLED' }, data: { status: c.status } })).count;
      }
      if (pause.shopWasOpen) await tx.onlineShop.updateMany({ where: { clientId }, data: { isLive: true } });
      await tx.clientPause.delete({ where: { clientId } });
      // A module that could not be told while the client was off is told now, not at its next half hour.
      await tx.moduleConnect.updateMany({ where: { clientId, status: 'RETRYING' }, data: { nextAttemptAt: new Date() } });
      return { people: people.count, connections };
    }, { timeout: 20_000 });

    // Suspension is the button someone presses when they want a shop out now, so the cached
    // identities of everyone in it go immediately rather than at the end of their TTL.
    forgetClientIdentities(clientId);

    return { clientId, suspended, usersAffected: result.people, connectionsPaused: suspended ? result.connections : 0, connectionsBack: suspended ? 0 : result.connections };
  }

  /** Whether every user in a client is currently deactivated. */
  async isClientSuspended(clientId: string) {
    const [total, active] = await Promise.all([
      prisma.user.count({ where: { clientId } }),
      prisma.user.count({ where: { clientId, status: 'ACTIVE' } })
    ]);
    return total > 0 && active === 0;
  }

  /**
   * What a deletion would destroy, counted before anyone confirms it.
   *
   * Shown on the confirmation screen. "Delete this client" is an abstraction; "1,204 products,
   * 87 orders and 3 staff accounts" is the actual consequence, and it is the last chance
   * anyone has to notice they are looking at the wrong tenant.
   */
  async previewClientDeletion(clientId: string) {
    const [users, products, variants, orders, payments, purchaseOrders, locations, suppliers, transactions, offers, offerUses, shopifyOrdersWaiting] =
      await Promise.all([
        prisma.user.count({ where: { clientId } }),
        prisma.product.count({ where: { clientId } }),
        prisma.productVariant.count({ where: { clientId } }),
        prisma.salesOrder.count({ where: { clientId } }),
        // Money recorded against those orders goes with them.
        prisma.salesOrderPayment.count({ where: { clientId } }),
        prisma.purchaseOrder.count({ where: { clientId } }),
        prisma.stockLocation.count({ where: { clientId } }),
        prisma.supplier.count({ where: { clientId } }),
        prisma.inventoryTransaction.count({ where: { variant: { clientId } } }),
        // The offers a shop wrote and the history of their use are part of what goes.
        prisma.offer.count({ where: { clientId } }),
        prisma.offerRedemption.count({ where: { clientId } }),
        prisma.shopifyOrderInbox.count({ where: { clientId, resolvedAt: null } })
      ]);
    // A boutique-only shop is the boutique app's: the Console does not show it or count it.
    if (users === 0 && await prisma.boutiqueLink.count({ where: { clientId } })) {
      throw Object.assign(new Error('No such client, or it has already been deleted'), { statusCode: 404 });
    }

    // A connected boutique loses its items too: say so before anyone confirms.
    const boutiqueLink = await prisma.boutiqueLink.findFirst({ where: { clientId, unlinkedAt: null }, select: { tenant: true } });
    // Signs that somebody works here today (the owner, 10 Dec 2026: "warn before deleting"), and who else is told.
    const [settings, lastOrder, lastSeen, shop, doors] = await Promise.all([
      prisma.clientSettings.findUnique({ where: { clientId }, select: { businessName: true } }),
      prisma.salesOrder.findFirst({ where: { clientId }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
      prisma.user.aggregate({ where: { clientId }, _max: { lastLoginAt: true, lastActiveAt: true } }),
      prisma.onlineShop.findUnique({ where: { clientId }, select: { isLive: true } }),
      import('./client-modules').then(async cm => (await cm.doorsKnowing(clientId)).map(m => cm.LABEL[m]))
    ]);
    const seen = [lastSeen._max.lastLoginAt, lastSeen._max.lastActiveAt].filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
    return { shopName: settings?.businessName?.trim() || null, lastOrderAt: lastOrder?.createdAt ?? null, lastSeenAt: seen, shopIsLive: shop?.isLive === true, alsoSwitchedOff: doors, clientId, users, products, variants, orders, payments, purchaseOrders, locations, suppliers, transactions, offers, offerUses, shopifyOrdersWaiting, boutiqueAccount: boutiqueLink?.tenant ?? null };
  }

  /**
   * Erases a client completely.
   *
   * There is no undo, no soft delete and no tombstone: the row-level records are gone when this
   * returns. Two things make that survivable to implement.
   *
   * ONE TRANSACTION. Every statement commits together or none of them do. A half-deleted tenant
   * -- products gone, orders referencing them still present -- is worse than either outcome,
   * and would be unrecoverable without a backup.
   *
   * IT CHECKS ITSELF. Afterwards, and still inside the transaction, it asks the DATABASE which
   * tables have a client_id column and counts what is left for this client. Anything remaining
   * aborts the whole thing. That is what makes the operation survive schema growth: a table
   * added next year that nobody remembers to list here does not silently leave a residue, it
   * fails the delete loudly and someone fixes the order.
   *
   * The delete order is children before parents. Getting it wrong produces a foreign-key error
   * and a rollback, which is the correct failure -- noisy and harmless, never partial.
   */
  async deleteClientCompletely(clientId: string, confirmation: string, by: { userId: string; name?: string | null } | null = null) {
    // Belt and braces with the route's own check. This function erases a tenant; it should be
    // impossible to call it by accident from anywhere, including a future caller of our own.
    if (confirmation !== clientId) {
      throw Object.assign(
        new Error('The confirmation text does not match the client id'),
        { statusCode: 400 }
      );
    }

    // Before the rows go, so nothing can be served from a cached identity belonging to a
    // tenant that no longer exists.
    forgetClientIdentities(clientId);

    /**
     * "This client exists" means it has rows, not that it has a login.
     *
     * Users then products was still too narrow. A tenant whose users and products were removed
     * first -- by hand, by an older script, or by a partly-completed clean-up -- keeps its
     * locations, customers and suppliers and becomes undeletable: the console reports "no such
     * client" while the rows are plainly still there and still counted in platform totals.
     * Found on `default-client`, which had nothing left but a single stock location and refused
     * to go.
     *
     * Asking the tables that actually carry client_id fixes it, and the delete below is
     * self-verifying anyway -- if this were somehow wrong about a tenant existing, the deletion
     * removes nothing and the count check passes.
     */
    const [users, products, locations, customers, suppliers] = await Promise.all([
      prisma.user.count({ where: { clientId } }),
      prisma.product.count({ where: { clientId } }),
      prisma.stockLocation.count({ where: { clientId } }),
      prisma.customer.count({ where: { clientId } }),
      prisma.supplier.count({ where: { clientId } })
    ]);
    if (users + products + locations + customers + suppliers === 0) {
      throw Object.assign(new Error('No such client, or it has already been deleted'), { statusCode: 404 });
    }
    // A boutique-only shop is the boutique app's (its fabrics and stock serve that boutique's customers); the Console
    // does not show it, and must not erase it either.
    if (users === 0 && await prisma.boutiqueLink.count({ where: { clientId } })) {
      throw Object.assign(new Error('No such client, or it has already been deleted'), { statusCode: 404 });
    }
    const boutiqueWas = await prisma.boutiqueLink.findUnique({ where: { clientId } });
    // What CRM and POS will be told, read while there is still something to read.
    const goodbyes = await (await import('./client-modules')).goodbyeRows(clientId, by);

    // Read before deleting: once the rows are gone so are the storage paths, and the images
    // would sit in Supabase forever with nothing pointing at them.
    const images = await prisma.productImage.findMany({
      where: { product: { clientId } },
      select: { storagePath: true }
    });
    // Campaign pictures are files in the same bucket.
    const campaignPictures = await prisma.campaignMedia.findMany({ where: { clientId }, select: { storagePath: true } });
    /*
     * The online shop's pictures live in the same bucket and were being left behind: a deleted
     * shop's banners stayed publicly readable at their own addresses with nothing in the database
     * pointing at them, so nothing would ever find them again to remove them. Found while testing
     * the icon, which would have joined them.
     */
    const shopBanners = await prisma.onlineShopBanner.findMany({ where: { clientId }, select: { imagePath: true } });
    const shop = await prisma.onlineShop.findUnique({ where: { clientId }, select: { iconPath: true, bannerPath: true } });
    const storagePaths = [
      ...images.map(i => i.storagePath),
      ...campaignPictures.map(p => p.storagePath),
      ...shopBanners.map(b => b.imagePath),
      // Customers' review photographs (services/shop-reviews).
      ...(await prisma.shopReview.findMany({ where: { clientId }, select: { photos: true } })).flatMap(r => (Array.isArray(r.photos) ? (r.photos as any[]) : []).map(p => p?.path as string)),
      shop?.iconPath,
      shop?.bannerPath
    ].filter((p): p is string => !!p);

    // Children first. Where a relation cascades this is redundant, and harmless; where it does
    // not, it is the difference between a clean delete and a foreign-key error.
    const statements: string[] = [
      // Storefront: deliveries reference both events and connections.
      `DELETE FROM storefront_deliveries WHERE client_id = $1`,
      `DELETE FROM storefront_events WHERE client_id = $1`,
      `DELETE FROM storefront_connections WHERE client_id = $1`,
      // Shopify: the children hang off the installation.
      `DELETE FROM shopify_inventory_echoes WHERE installation_id IN (SELECT id FROM shopify_installations WHERE client_id = $1)`,
      `DELETE FROM shop_order_feedback WHERE client_id = $1`,
      `DELETE FROM shop_reviews WHERE client_id = $1`,
      `DELETE FROM shopify_id_maps WHERE client_id = $1`,
      `DELETE FROM shopify_location_maps WHERE client_id = $1`,
      `DELETE FROM shopify_oauth_states WHERE client_id = $1`,
      // Shopify orders parked for this shop -- including ones parked before the install was
      // claimed, which carry only the shop's domain. Read by domain before the installation goes.
      `DELETE FROM shopify_order_inbox WHERE client_id = $1 OR (client_id IS NULL AND shop_domain IN (SELECT shop_domain FROM shopify_installations WHERE client_id = $1))`,
      `DELETE FROM shopify_privacy_requests WHERE client_id = $1 OR (client_id IS NULL AND shop_domain IN (SELECT shop_domain FROM shopify_installations WHERE client_id = $1))`,
      // Offers. Listed rather than left to the sweep, because the sweep's order is whatever the
      // catalogue returns: a redemption holds its offer VERSION with ON DELETE RESTRICT, so the
      // redemptions go first, then codes, quotes and Shopify copies, then the offers themselves
      // (which take their targets, exclusions and versions with them).
      `DELETE FROM offer_redemptions WHERE client_id = $1`,
      `DELETE FROM offer_codes WHERE client_id = $1`,
      `DELETE FROM pricing_quotes WHERE client_id = $1`,
      `DELETE FROM offer_external_mirrors WHERE client_id = $1`,
      `DELETE FROM offers WHERE client_id = $1`,
      `DELETE FROM shopify_installations WHERE client_id = $1`,
      // Reservations point at sales order items, so they go before the order chain.
      `DELETE FROM inventory_reservations WHERE client_id = $1`,
      // Returns before dispatches, because a return item points AT the dispatch item it came
      // back from (sales_return_items.dispatch_item_id). Deleting dispatch_items first raised
      //
      //   23503: update or delete on table "dispatch_items" violates foreign key constraint
      //          "sales_return_items_dispatch_item_id_fkey"
      //
      // and rolled the whole thing back -- which is the design working, but it meant deleting
      // ANY shop that had ever taken a return through a dispatch was impossible from the
      // Platform Console. Found while clearing test tenants: fifty went, and the one that had
      // a return refused. So it would have failed on exactly the established shops, and worked
      // on the empty ones nobody minds losing.
      `DELETE FROM sales_return_items WHERE sales_return_id IN (SELECT id FROM sales_returns WHERE client_id = $1)`,
      `DELETE FROM sales_returns WHERE client_id = $1`,
      `DELETE FROM dispatch_items WHERE dispatch_id IN (SELECT d.id FROM dispatches d JOIN sales_orders so ON so.id = d.sales_order_id WHERE so.client_id = $1)`,
      `DELETE FROM dispatches WHERE sales_order_id IN (SELECT id FROM sales_orders WHERE client_id = $1)`,
      // Payments point at stores (restrict) and returns, so they go before both.
      `DELETE FROM sales_order_payments WHERE client_id = $1`,
      `DELETE FROM sales_order_items WHERE sales_order_id IN (SELECT id FROM sales_orders WHERE client_id = $1)`,
      `DELETE FROM sales_orders WHERE client_id = $1`,
      `DELETE FROM sales_ledger WHERE client_id = $1`,
      // WhatsApp: what was sent from here (masked numbers only) and the owner's Day Book number.
      // The shop's linked number itself lives in the WhatsApp Service and is unlinked there.
      `DELETE FROM whatsapp_messages WHERE client_id = $1`,
      `DELETE FROM whatsapp_settings WHERE client_id = $1`,
      // Campaigns and loyalty points (entries point at customers, deleted further down).
      `DELETE FROM campaign_recipients WHERE client_id = $1`,
      `DELETE FROM campaigns WHERE client_id = $1`,
      // Pictures are held by campaigns and templates (restrict), so they go after both.
      `DELETE FROM campaign_templates WHERE client_id = $1`,
      `DELETE FROM campaign_media WHERE client_id = $1`,
      `DELETE FROM loyalty_entries WHERE client_id = $1`,
      `DELETE FROM store_credit_entries WHERE client_id = $1`,
      `DELETE FROM loyalty_settings WHERE client_id = $1`,
      // CRM's groups copy marker (18 Nov 2026); the groups themselves go with customer_groups.
      `DELETE FROM crm_group_projections WHERE client_id = $1`,
      // Short links: their opens go with them (cascade). Its links stop working with the shop.
      `DELETE FROM short_links WHERE client_id = $1`,
      // Goods receipts point at locations (restrict), so they go before the orders and locations.
      `DELETE FROM purchase_receipt_items WHERE receipt_id IN (SELECT id FROM purchase_receipts WHERE client_id = $1)`,
      `DELETE FROM purchase_receipts WHERE client_id = $1`,
      `DELETE FROM purchase_order_items WHERE po_id IN (SELECT id FROM purchase_orders WHERE client_id = $1)`,
      `DELETE FROM purchase_orders WHERE client_id = $1`,
      `DELETE FROM supplier_products WHERE client_id = $1`,
      `DELETE FROM suppliers WHERE client_id = $1`,
      `DELETE FROM inventory_stock_count_items WHERE stock_count_id IN (SELECT id FROM inventory_stock_counts WHERE client_id = $1)`,
      `DELETE FROM inventory_stock_counts WHERE client_id = $1`,
      `DELETE FROM inventory_transfers WHERE client_id = $1`,
      // Racks and shelves. Issues and legs point at spots and transactions; stock on a shelf holds its
      // spot, variant and location (restrict); the tree holds its parent (restrict), so deepest first.
      `DELETE FROM shelf_fill_saves WHERE client_id = $1`,
      `DELETE FROM spot_fill_states WHERE client_id = $1`,
      `DELETE FROM location_first_fills WHERE client_id = $1`,
      `DELETE FROM shelf_issues WHERE client_id = $1`,
      `DELETE FROM inventory_transaction_spots WHERE client_id = $1`,
      `DELETE FROM spot_stocks WHERE client_id = $1`,
      `DELETE FROM storage_spot_address_changes WHERE client_id = $1`,
      `DELETE FROM storage_spots WHERE client_id = $1 AND depth = 4`,
      `DELETE FROM storage_spots WHERE client_id = $1 AND depth = 3`,
      `DELETE FROM storage_spots WHERE client_id = $1 AND depth = 2`,
      `DELETE FROM storage_spots WHERE client_id = $1`,
      `DELETE FROM inventory_transactions WHERE client_id = $1`,
      `DELETE FROM inventory_events WHERE client_id = $1`,
      `DELETE FROM inventory_stocks WHERE client_id = $1`,
      `DELETE FROM variant_location_profiles WHERE variant_id IN (SELECT id FROM inventory_product_variants WHERE client_id = $1)`,
      `DELETE FROM inventory_alert_reads WHERE alert_id IN (SELECT id FROM inventory_alerts WHERE client_id = $1)`,
      `DELETE FROM inventory_alerts WHERE client_id = $1`,
      `DELETE FROM inventory_daily_location_snapshots WHERE client_id = $1`,
      `DELETE FROM inventory_daily_snapshots WHERE client_id = $1`,
      `DELETE FROM inventory_product_images WHERE product_id IN (SELECT id FROM inventory_products WHERE client_id = $1)`,
      `DELETE FROM inventory_product_variants WHERE client_id = $1`,
      `DELETE FROM inventory_products WHERE client_id = $1`,
      `DELETE FROM inventory_locations WHERE client_id = $1`,
      `DELETE FROM catalog_template_items WHERE template_id IN (SELECT id FROM inventory_label_templates WHERE client_id = $1)`,
      `DELETE FROM inventory_label_templates WHERE client_id = $1`,
      `DELETE FROM past_purchases WHERE client_id = $1`,
      `DELETE FROM past_purchase_imports WHERE client_id = $1`,
      `DELETE FROM customers WHERE client_id = $1`,
      `DELETE FROM support_ticket_messages WHERE ticket_id IN (SELECT id FROM support_tickets WHERE client_id = $1)`,
      `DELETE FROM support_tickets WHERE client_id = $1`,
      `DELETE FROM client_error_logs WHERE client_id = $1`,
      `DELETE FROM audit_logs WHERE client_id = $1`,
      `DELETE FROM platform_admin_sessions WHERE client_id = $1`,
      `DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE client_id = $1)`,
      `DELETE FROM users WHERE client_id = $1`,
      `DELETE FROM role_permissions WHERE role_id IN (SELECT id FROM roles WHERE client_id = $1)`,
      `DELETE FROM roles WHERE client_id = $1`,
      `DELETE FROM client_settings WHERE client_id = $1`,
      // The one the first real deletion attempt found, because the check below refused to let
      // it finish. The sweep after these statements would now catch it anyway; it is listed
      // explicitly so the order stays readable rather than relying on the safety net.
      `DELETE FROM client_catalog_items WHERE client_id = $1`,
      `DELETE FROM inventory_client_sequences WHERE client_id = $1`
    ];

    // Sent to the database as ONE statement, and this is the whole reason for the DO block.
    //
    // Run as separate queries, these forty-eight deletes were forty-eight network round trips.
    // Against a database on another continent that is roughly a second each: a minute of
    // waiting for an operation that takes the database itself milliseconds. Inside a DO block
    // they run server-side, sequentially, in one trip.
    //
    // A DO block cannot take bound parameters, so the id is inlined -- which is why it is
    // validated to a strict character set first and quoted by format(%L) inside. Anything
    // outside that set is refused rather than escaped.
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(clientId)) {
      throw Object.assign(
        new Error('That client id contains characters this operation will not accept'),
        { statusCode: 400 }
      );
    }

    const ordered = statements
      .map(s => s.replace(/\$1/g, `'${clientId}'`))
      .join(';\n  ');

    await prisma.$transaction(async tx => {
      await tx.$executeRawUnsafe(`
        DO $$
        DECLARE t text;
        BEGIN
          ${ordered};

          -- Then sweep whatever the list above did not know about.
          --
          -- This is what stops the operation rotting. A table added to the schema next year is
          -- caught here rather than surviving as an orphaned row -- which is exactly what
          -- happened with client_catalog_items, discovered only because the check below
          -- refused to let the delete finish.
          --
          -- It runs AFTER the ordered statements, so by now the parents are gone and what is
          -- left is independent. If something still has a foreign key holding it, this fails
          -- and the whole transaction rolls back, which is the correct outcome.
          FOR t IN
            SELECT table_name FROM information_schema.columns
            WHERE table_schema = 'public' AND column_name = 'client_id'
          LOOP
            EXECUTE format('DELETE FROM %I WHERE client_id = %L', t, '${clientId}');
          END LOOP;
        END $$;
      `);

      // The self-check, also one statement rather than one per table. Asks the database what
      // exists rather than trusting any list in this file.
      const leftovers = await tx.$queryRawUnsafe<{ table_name: string; remaining: bigint }[]>(`
        SELECT table_name, remaining FROM (
          SELECT c.table_name,
                 (xpath('/row/c/text()',
                   query_to_xml(format('SELECT COUNT(*) AS c FROM %I WHERE client_id = %L',
                                       c.table_name, '${clientId}'), false, true, '')
                 ))[1]::text::bigint AS remaining
          FROM information_schema.columns c
          WHERE c.table_schema = 'public' AND c.column_name = 'client_id'
        ) counted
        WHERE remaining > 0
      `);

      if (leftovers.length > 0) {
        // Rolls everything back. A partial delete is the one outcome worth failing to avoid,
        // and this is the last place that can still catch it.
        const detail = leftovers.map(l => `${l.table_name} (${Number(l.remaining)})`).join(', ');
        throw new Error(
          `Deletion is incomplete -- rolled back, nothing was removed. Rows remain in: ${detail}.`
        );
      }

      // With the delete or not at all: a shop erased here is never left switched on in CRM or POS.
      if (goodbyes.length) await tx.moduleConnect.createMany({ data: goodbyes });
    }, {
      maxWait: 20_000,
      timeout: 120_000
    });

    // Said now; if CRM or POS is away it is said again until they answer.
    if (goodbyes.length) (await import('./client-modules/connect')).kick(clientId, { by });

    // The boutique account stays known as disconnected: the boutique app is told "contact ScaleEzy" instead of
    // quietly getting a new, empty shop. ScaleEzy can enable it again for any client.
    if (boutiqueWas) await prisma.boutiqueLink.create({ data: { clientId, tenant: boutiqueWas.tenant, shopName: boutiqueWas.shopName, linkedAt: boutiqueWas.linkedAt, unlinkedAt: new Date() } }).catch(() => undefined);

    // Only once the rows are certainly gone. Doing this first would delete a shop's photographs
    // and then fail the transaction, leaving records pointing at images that no longer exist.
    let imagesRemoved = 0;
    if (storagePaths.length > 0) {
      const { error } = await mediaStorage.from('inventory-images').remove(storagePaths);
      if (error) console.error(`[DeleteClient] ${storagePaths.length} images left in storage for ${clientId}:`, error);
      else imagesRemoved = storagePaths.length;
    }

    // The shop's own WhatsApp number, linked in the WhatsApp Service, is unlinked there too --
    // otherwise the owner's phone stays linked to a shop that no longer exists. Best effort, after
    // the rows are gone: a service that is down must not stop a deletion, and "not linked" is fine.
    if (whatsappConfigured()) {
      await whatsappClient.disconnect(clientId).catch(err => {
        if (err?.statusCode !== 404) console.error(`[DeleteClient] WhatsApp not unlinked for ${clientId}:`, err?.message);
      });
    }

    return { clientId, deleted: true, tablesCleared: statements.length, imagesRemoved };
  }

  // ─── PLATFORM ADMINS ────────────────────────────────────────────────────────
  //
  // Whoever is in this table can read and act on EVERY tenant's data. There is no hierarchy
  // among them -- any platform admin can add another -- so the guards here are about not
  // locking everyone out, and about not leaving a permanent decryptable copy of a key that
  // opens every shop.

  async listPlatformAdmins() {
    return prisma.platformAdmin.findMany({
      // No password field, encrypted or otherwise. Nothing here should ever be able to return
      // one, so it is excluded at the query rather than trusted to be dropped later.
      select: { id: true, name: true, email: true, status: true, createdAt: true },
      orderBy: { createdAt: 'asc' }
    });
  }

  /**
   * Adds a platform admin.
   *
   * The password is generated, shown once, and emailed. Unlike a shop user it is stored ONLY
   * as a bcrypt hash -- there is deliberately no reversible copy, so this password cannot be
   * viewed or re-sent later. A shop assistant's password protects one shop; this one opens
   * every tenant on the platform, and a decryptable copy of it sitting in a table is a far
   * larger prize. If the message is lost, issue a new password rather than recovering the old.
   */
  async createPlatformAdmin(params: { name: string; email: string; customPassword?: string }) {
    const email = params.email.trim().toLowerCase();

    if (params.customPassword && params.customPassword.length < 12) {
      throw Object.assign(
        new Error('A platform admin password must be at least 12 characters -- this account can see every tenant'),
        { statusCode: 400 }
      );
    }

    const existing = await prisma.platformAdmin.findUnique({ where: { email } });
    if (existing) {
      throw Object.assign(new Error('A platform admin with this email already exists'), { statusCode: 409 });
    }

    // Longer than the shop-staff default for the same reason as the check above.
    const password = params.customPassword || readablePassword(20);
    const hashed = await AuthService.hashPassword(password);

    const admin = await prisma.platformAdmin.create({
      data: { name: params.name.trim(), email, password: hashed, status: 'ACTIVE' },
      select: { id: true, name: true, email: true, status: true, createdAt: true }
    });

    const delivery = await mailService.sendCredentials({
      recipientName: admin.name, email: admin.email, password,
      roleLabel: 'Platform Admin', audience: 'platform'
    });

    // Returned once. There is no second chance to read it -- see the note above.
    return { ...admin, password, emailed: delivery.sent, emailReason: delivery.reason };
  }

  /**
   * Activates or deactivates a platform admin.
   *
   * Refuses to deactivate the last active one. Without that check a single click locks
   * everybody out of the console permanently, and the only way back in is a database edit.
   */
  async setPlatformAdminStatus(params: { adminId: string; status: 'ACTIVE' | 'INACTIVE'; requesterId: string }) {
    if (params.adminId === params.requesterId && params.status !== 'ACTIVE') {
      throw Object.assign(new Error('You cannot deactivate your own account'), { statusCode: 400 });
    }

    const target = await prisma.platformAdmin.findUnique({ where: { id: params.adminId } });
    if (!target) throw Object.assign(new Error('Platform admin not found'), { statusCode: 404 });

    if (params.status !== 'ACTIVE') {
      const remaining = await prisma.platformAdmin.count({
        where: { status: 'ACTIVE', id: { not: params.adminId } }
      });
      if (remaining === 0) {
        throw Object.assign(
          new Error('This is the only active platform admin -- add another before deactivating this one'),
          { statusCode: 409 }
        );
      }
    }

    return prisma.platformAdmin.update({
      where: { id: params.adminId },
      data: { status: params.status, ...(params.status !== 'ACTIVE' ? { sessionVersion: { increment: 1 } } : {}) },
      select: { id: true, name: true, email: true, status: true }
    });
  }

  /**
   * Issues a new password for a platform admin and emails it.
   *
   * This is what replaces "resend" for these accounts. The old password cannot be recovered,
   * so the honest operation is to replace it -- and the person is told, because their existing
   * password stops working the moment this runs.
   */
  async resetPlatformAdminPassword(params: { adminId: string; customPassword?: string }) {
    if (params.customPassword && params.customPassword.length < 12) {
      throw Object.assign(new Error('A platform admin password must be at least 12 characters'), { statusCode: 400 });
    }

    const target = await prisma.platformAdmin.findUnique({ where: { id: params.adminId } });
    if (!target) throw Object.assign(new Error('Platform admin not found'), { statusCode: 404 });

    const password = params.customPassword || readablePassword(20);
    await prisma.platformAdmin.update({
      where: { id: params.adminId },
      data: { password: await AuthService.hashPassword(password), sessionVersion: { increment: 1 } }
    });

    const delivery = await mailService.sendCredentials({
      recipientName: target.name, email: target.email, password,
      roleLabel: 'Platform Admin', audience: 'platform'
    });

    return {
      id: target.id, name: target.name, email: target.email, password,
      emailed: delivery.sent, emailReason: delivery.reason
    };
  }

  // Merges two independent event sources -- PlatformAdminSession (a super admin viewing a
  // client) and AuditLog (a real user's mutation inside their own tenant) -- into one
  // standardized, chronologically sorted feed. Each source keeps its own table and pruning
  // rules; this is purely a read-time projection.
  async listAuditLog(limit = 100) {
    return buildUnifiedAuditFeed({ limit });
  }

  async listClientErrors(limit = 100) {
    return prisma.clientErrorLog.findMany({
      take: limit,
      orderBy: { createdAt: 'desc' }
    });
  }

  async listAllSupportTickets() {
    return supportTicketService.listAllTickets();
  }

  async getSupportTicket(ticketId: string) {
    return supportTicketService.getTicket(ticketId);
  }

  async replyToSupportTicket(ticketId: string, adminName: string, body: string, id?: string) {
    return supportTicketService.addMessage(ticketId, { id, authorType: 'PLATFORM_ADMIN', authorName: adminName, body });
  }

  async updateSupportTicketStatus(ticketId: string, status: string) {
    return supportTicketService.updateStatus(ticketId, status);
  }

  // The recovery path of last resort: a client's Team & Users deliberately blocks managing
  // your OWN row (see team.service.ts), so a client with exactly one Super Admin -- the
  // common case right after onboarding -- has no in-app way to recover if that person
  // forgets their password. A platform admin outranks every client role, so no hierarchy
  // guard applies here.
  async viewUserPassword(userId: string) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw Object.assign(new Error('User not found'), { statusCode: 404 });
    if (!user.passwordEncrypted) {
      throw Object.assign(new Error('No viewable password on file for this account -- set a new one instead'), { statusCode: 404 });
    }
    return { id: user.id, name: user.name, email: user.email, password: decryptCredential(user.passwordEncrypted) };
  }

  async setUserPassword(userId: string, customPassword?: string) {
    if (customPassword && customPassword.length < 6) {
      throw Object.assign(new Error('Password must be at least 6 characters'), { statusCode: 400 });
    }
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw Object.assign(new Error('User not found'), { statusCode: 404 });

    const finalPassword = customPassword || generateTempPassword();
    const [hashed, passwordEncrypted] = await Promise.all([
      AuthService.hashPassword(finalPassword),
      Promise.resolve(encryptCredential(finalPassword))
    ]);
    // Both copies, and every existing sign-in of this user ends.
    await prisma.user.update({ where: { id: userId }, data: { password: hashed, passwordEncrypted, sessionVersion: { increment: 1 } } });
    forgetIdentity(userId);

    return { id: user.id, name: user.name, email: user.email, password: finalPassword };
  }
}

export const platformAdminService = new PlatformAdminService();
