/**
 * The permission catalogue: what can be done in this product, and what each thing implies.
 *
 * This is the contract. Every module that talks to Inventory — POS, Shopify, Accounts — asks
 * the same question of it, and the answer must not depend on which caller is asking:
 *
 *     Does this identity have permission to do this, for this client?
 *
 * Three rules the shape of this file exists to enforce.
 *
 * **The platform owns this list.** A shop composes roles from it and cannot add to it, because
 * a permission is a promise the server keeps, and a shop inventing one would be inventing a
 * promise nothing enforces.
 *
 * **Implication lives here, not in role definitions.** `report:financial` implies `cost:view`.
 * If that were expressed by remembering to tick both boxes, the day somebody forgot would be
 * the day a financial report rendered with its numbers stripped — or worse, the day a role
 * granted the money without the means to read it. Stated once, closed automatically, provable.
 *
 * **A label nobody can write is a key that should not exist.** Every entry carries the sentence
 * a shopkeeper would read. Writing them is how three of the findings in PERMISSION_AUDIT.md
 * were noticed.
 */

export type PermissionGroup =
  | 'Products'
  | 'Stock'
  | 'Buying'
  | 'Selling'
  | 'Money'
  | 'The shop'
  | 'CRM';

export type PermissionDef = {
  /** The key used in code and stored against a role. */
  key: string;
  group: PermissionGroup;
  /** What a shopkeeper reads on the roles screen. */
  label: string;
  /**
   * Permissions this one cannot be useful without, granted automatically with it.
   *
   * Not a convenience. Granting "receive stock" without "see stock" produces a person who can
   * change a number they cannot read, and the screen they land on is empty.
   */
  implies?: string[];
  /** No longer used for anything a person does in Inventory: valid on a role, never shown on the roles screen. */
  retired?: boolean;
  /**
   * True when holding this necessarily exposes what the business paid.
   *
   * A purchase order with the prices taken out is not a purchase order, so these imply
   * `cost:view` rather than being redacted. Recorded explicitly because it is the question
   * asked of every new route that touches money.
   */
  exposesCost?: boolean;
  /** Flagged for the roles screen. Held by few, and worth a second thought before granting. */
  sensitive?: boolean;
  /**
   * Enforced on the response, not on the route.
   *
   * `cost:view` does not decide whether a request reaches a handler -- it decides whether the
   * cost numbers survive in what comes back. So it will never appear in a `requirePermission`
   * call, and the check that every key guards something has to know that. Stated here so the
   * reason lives with the key instead of as an exception in a test.
   */
  fieldLevel?: boolean;
  /**
   * Checked inside a handler rather than by requirePermission on the route, because it applies
   * only to SOME requests the route accepts -- retiring an offer is one of three answers to
   * "change its status", and a manual discount is an optional part of taking an order. Gating
   * the whole route would stop everyone else.
   *
   * Names the file that does the check, and verify-permissions confirms the key really appears
   * there -- so the exemption cannot quietly outlive the check it describes.
   */
  checkedInline?: string;
  /**
   * Belongs to another ScaleEzy module, which enforces it on its own server (11 Nov 2026: CRM).
   *
   * Team members and roles are kept in ONE place for every module, and for now that place is
   * Inventory's roles screen, so the box lives here. Inventory never checks these keys on its own
   * routes (unless `checkedInline` says where it does); the module reads them from the session
   * answer. The roles screen shows the group only to a shop that has the module switched on.
   */
  module?: 'crm' | 'logistics';
};

export const PERMISSIONS: readonly PermissionDef[] = [
  // ── Products ──────────────────────────────────────────────────────────────
  { key: 'product:view',   group: 'Products', label: 'See products and their sizes and colours' },
  { key: 'product:create', group: 'Products', label: 'Add new products',                 implies: ['product:view'] },
  { key: 'product:update', group: 'Products', label: 'Change product details and selling prices', implies: ['product:view'] },
  { key: 'product:delete', group: 'Products', label: 'Trash, archive and delete products', implies: ['product:view'], sensitive: true },

  // ── Stock ─────────────────────────────────────────────────────────────────
  { key: 'inventory:view',     group: 'Stock', label: 'See stock levels and what has moved' },
  { key: 'inventory:receive',  group: 'Stock', label: 'Bring stock in by hand',        implies: ['inventory:view'] },
  { key: 'inventory:adjust',   group: 'Stock', label: 'Correct stock counts',          implies: ['inventory:view'] },
  { key: 'inventory:transfer', group: 'Stock', label: 'Move stock between your shops', implies: ['inventory:view'] },

  { key: 'stock_count:view',     group: 'Stock', label: 'See stock counts',                      implies: ['inventory:view'] },
  { key: 'stock_count:create',   group: 'Stock', label: 'Start a stock count',                   implies: ['stock_count:view'] },
  { key: 'stock_count:update',   group: 'Stock', label: 'Enter counted quantities',              implies: ['stock_count:view'] },
  { key: 'stock_count:complete', group: 'Stock', label: 'Finish a count and post its corrections', implies: ['stock_count:update'] },

  // Racks and shelves. Seeing where something is belongs to anyone who sells or handles stock; putting
  // away and moving to whoever handles stock; changing the rack tree to whoever manages locations.
  { key: 'shelf:view',    group: 'Stock', label: 'See where stock is kept' },
  { key: 'shelf:putaway', group: 'Stock', label: 'Put stock away and move it between shelves', implies: ['shelf:view'] },
  { key: 'shelf:manage',  group: 'Stock', label: 'Set up racks and shelves, print labels',     implies: ['shelf:view'] },

  // ── Buying ────────────────────────────────────────────────────────────────
  // A purchase order IS what you pay. There is nothing left of one with the prices removed,
  // so these carry cost rather than hiding it.
  { key: 'purchase_order:view',    group: 'Buying', label: 'See purchase orders',                   exposesCost: true },
  { key: 'purchase_order:create',  group: 'Buying', label: 'Raise a purchase order',                implies: ['purchase_order:view'] },
  { key: 'purchase_order:update',  group: 'Buying', label: 'Change an order, and send it to the supplier', implies: ['purchase_order:view'] },
  { key: 'purchase_order:receive', group: 'Buying', label: 'Receive goods against an order',        implies: ['purchase_order:view', 'inventory:view'] },

  { key: 'supplier:view',   group: 'Buying', label: 'See suppliers and what they supply', exposesCost: true },
  { key: 'supplier:create', group: 'Buying', label: 'Add a supplier',                     implies: ['supplier:view'] },
  { key: 'supplier:update', group: 'Buying', label: 'Change a supplier and its agreed prices', implies: ['supplier:view'] },
  { key: 'supplier:delete', group: 'Buying', label: 'Remove a supplier',                  implies: ['supplier:view'], sensitive: true },

  // ── Selling ───────────────────────────────────────────────────────────────
  { key: 'sales_order:view',    group: 'Selling', label: 'See orders' },
  { key: 'sales_order:create',  group: 'Selling', label: 'Take an order',                       implies: ['sales_order:view', 'product:view'] },
  { key: 'sales_order:update',  group: 'Selling', label: "Change an order's lines",             implies: ['sales_order:view'] },
  { key: 'sales_order:confirm', group: 'Selling', label: 'Confirm an order and hold its stock', implies: ['sales_order:view'] },
  { key: 'sales_order:cancel',  group: 'Selling', label: 'Cancel an order and release its stock', implies: ['sales_order:view'] },
  // The whole sale at the counter in one step: the customer, the order, the goods going out and the
  // money coming in. It takes stock off without dispatch:create because the goods are already in
  // the customer's hand -- there is nothing left for a stock room to send.
  { key: 'sales_order:counter_sale', group: 'Selling', label: 'Sell at the counter and take payment',
    implies: ['sales_order:create', 'customer:create', 'customer:view', 'product:view'] },

  // There is no dispatch:view. Dispatches have no read endpoint -- one is created, and then
  // seen through its sales order -- so the key would guard nothing while looking like it did.
  // If a dispatch list is ever built, add it back then and gate that route with it.
  { key: 'dispatch:create', group: 'Selling', label: 'Send goods out against an order', implies: ['sales_order:view'] },

  // The shipping wallet with ScaleEzy (11 Dec 2026, PLAN-logistics.md 14). Packing (dispatch:create) shows what a parcel
  // costs; the balance, the payments and putting money in are these two, so a packer never needs the shop's money.
  // Offered only to a shop that has Logistics switched on (11 Dec 2026, the owner: "for logistics persons only").
  { key: 'shipping:wallet_view',     group: 'Money', module: 'logistics', label: 'See the shipping wallet: its balance, payments and charges', sensitive: true },
  { key: 'shipping:wallet_recharge', group: 'Money', module: 'logistics', label: 'Add money to the shipping wallet, and question a charge',
    implies: ['shipping:wallet_view'], sensitive: true },

  // ── Offers ────────────────────────────────────────────────────────────────
  //
  // Writing a discount and PUSHING one to a live Shopify store are deliberately different
  // permissions. The first changes what this app charges; the second changes somebody's public
  // shop front, and a shop may well want a manager writing offers without being able to touch
  // the storefront.
  //
  // offer:manual_discount is the till override -- the thing every real counter needs and every
  // system that forbids it gets worked around. Gated and reason-required rather than absent.
  //
  // offer:publish_external was removed while it guarded nothing, and is back now that Phase 4's
  // routes exist: putting an offer on a Shopify store changes a public shop front.
  { key: 'offer:view',    group: 'Selling', label: 'See offers and discounts' },
  { key: 'offer:create',  group: 'Selling', label: 'Write a new offer',                    implies: ['offer:view', 'product:view'] },
  { key: 'offer:update',  group: 'Selling', label: 'Change an offer, and start or pause it', implies: ['offer:view'] },
  { key: 'offer:archive', group: 'Selling', label: 'Retire an offer',                      implies: ['offer:view'], sensitive: true,
    checkedInline: 'src/routes/offer.routes.ts' },
  { key: 'offer:publish_external', group: 'Selling', label: 'Put an offer on a connected Shopify store, and keep it in step', implies: ['offer:view'], sensitive: true },
  // Checked in the order controller, not on a route: an order within the limit must not need it.
  { key: 'offer:manual_discount_unlimited', group: 'Selling', label: 'Take off more than the till limit by hand', implies: ['offer:manual_discount'], sensitive: true,
    checkedInline: 'src/controllers/sales-order.controller.ts' },
  { key: 'offer:settings', group: 'Selling', label: 'Set how much the till may take off by hand', implies: ['offer:view'], sensitive: true },
  { key: 'offer:manual_discount',  group: 'Selling', label: 'Take money off at the till, with a reason', implies: ['sales_order:view'], sensitive: true,
    checkedInline: 'src/controllers/sales-order.controller.ts' },

  { key: 'return:view',     group: 'Selling', label: 'See returns' },
  { key: 'return:create',   group: 'Selling', label: 'Log a return',                          implies: ['return:view'] },
  { key: 'return:receive',  group: 'Selling', label: 'Mark a return as arrived',              implies: ['return:view'] },
  { key: 'return:inspect',  group: 'Selling', label: 'Decide whether a return goes back on the shelf', implies: ['return:view'] },
  { key: 'return:complete', group: 'Selling', label: 'Finish a return and put the stock back', implies: ['return:inspect'] },
  // The counter: a customer hands a piece back and is paid back, in one go. Held by the person at
  // the till; a manager's return:complete lifts the shop's return window and money limit.
  { key: 'return:counter',  group: 'Selling', label: 'Take a return back at the counter and pay the money back',
    implies: ['return:view', 'customer:view', 'sales_order:view'],
    checkedInline: 'src/services/counter-return/counter-return.service.ts' },

  { key: 'customer:view',   group: 'Selling', label: 'See customers' },
  { key: 'customer:create', group: 'Selling', label: 'Add a customer',    implies: ['customer:view'] },
  { key: 'customer:update', group: 'Selling', label: 'Change a customer', implies: ['customer:view'] },
  // Putting a customer in a group stays customer:update (the customer page always allowed it). What a
  // group MEANS -- who it keeps out of WhatsApp offers, who joins it by spending, its name -- is this.
  { key: 'customer:manage_groups', group: 'Selling', label: 'Manage customer groups: their WhatsApp rules, renaming, merging and deleting', implies: ['customer:update'] },

  // Loyalty and campaigns. Earning and spending points at the counter needs nothing extra: whoever
  // may take the sale may take points as payment. Setting the rules changes what every sale gives
  // away, and a campaign speaks to many customers at once from the shop's own number.
  { key: 'loyalty:manage',  group: 'Selling', label: "Set the loyalty points rules, and change a customer's points by hand",
    implies: ['customer:view'], sensitive: true },
  // Retired 19 Nov 2026 (campaigns are ScaleEzy CRM's: crm:messages:*). Kept valid so roles that hold them still
  // save, never shown on the roles screen, and nothing in Inventory checks them except CRM's photo reads.
  { key: 'campaign:view',   group: 'Selling', label: 'See WhatsApp campaigns and how they did', implies: ['customer:view'], retired: true },

  // Gift vouchers (PLAN-gift-vouchers.md). Selling and spending one happens at the POS till with its
  // own key. In Inventory: seeing who holds what, and the few hand changes a shop needs.
  { key: 'voucher:view',    group: 'Selling', label: 'See gift vouchers, their balances and history' },
  { key: 'voucher:manage',  group: 'Selling', label: 'Switch gift vouchers on, set their rules, and extend or block a voucher',
    implies: ['voucher:view'], sensitive: true },
  { key: 'campaign:send',   group: 'Selling', label: 'Write and send WhatsApp campaigns to customers',
    implies: ['campaign:view'], sensitive: true, retired: true },

  // Reel links (PLAN-reel-links.md): the pieces from an Instagram reel, behind one link to the online shop.
  { key: 'reel_link:view',   group: 'Selling', label: 'See reel links and how many people opened them' },
  { key: 'reel_link:manage', group: 'Selling', label: 'Make reel links, change their pieces, and switch them off',
    implies: ['reel_link:view', 'product:view'] },

  // ── Money ─────────────────────────────────────────────────────────────────
  // The split that makes the rest of this meaningful. Before it, dashboard:view carried the
  // shop's whole financial position and every seeded role held it, including SALES.
  // Enforced by middleware/cost-visibility, mounted in api.routes on every router that carries
  // cost but is not itself about money.
  { key: 'cost:view',   group: 'Money', label: 'See what the business paid for its stock',
    fieldLevel: true, sensitive: true },
  { key: 'cost:manage', group: 'Money', label: 'Set and restate what stock cost',
    implies: ['cost:view', 'inventory:view'], sensitive: true },

  { key: 'report:view',      group: 'Money', label: 'See operational reports — movement, ageing, low stock' },
  { key: 'report:financial', group: 'Money', label: 'See money reports — stock value, profit, supplier spend',
    implies: ['report:view', 'cost:view'], exposesCost: true, sensitive: true },

  // The full pages behind the dashboard cards (15 Nov 2026). No role template holds them: only the owner, until
  // the owner ticks them for a role. Each guards its own route in routes/analytics.routes.ts.
  { key: 'analytics:sales', group: 'Money', label: 'See the full Sales page — every store, best sellers, payments',
    implies: ['report:view'], sensitive: true },
  { key: 'analytics:stock_value', group: 'Money', label: 'See stock value in every store, at cost and at selling price',
    implies: ['inventory:view', 'cost:view'], exposesCost: true, sensitive: true },
  { key: 'analytics:stock', group: 'Stock', label: 'See stock in every store and the full running-low list',
    implies: ['inventory:view'] },

  // ── The shop ──────────────────────────────────────────────────────────────
  { key: 'dashboard:view', group: 'The shop', label: 'See the dashboard' },

  // Metered, and therefore spends the shop's money. Independent of adding a product, which is
  // what it used to be bundled with. Whether the CLIENT may spend it at all is a separate
  // question -- see the note on entitlement at the bottom of this file.
  { key: 'tryon:generate', group: 'The shop', label: 'Generate try-on images (uses the shop’s allowance)' },

  { key: 'admin:users',     group: 'The shop', label: 'Manage the team and their roles', sensitive: true },
  { key: 'admin:locations', group: 'The shop', label: 'Add and change shops and warehouses' },
  { key: 'admin:catalog',   group: 'The shop', label: 'Manage sizes, colours and categories', implies: ['product:view'] },
  // Opening the shop's own online shop puts its catalogue and prices in front of the public, so it
  // sits with the other decisions only someone running the shop should make.
  { key: 'admin:online_shop', group: 'The shop', label: 'Set up and open the online shop', sensitive: true, implies: ['product:view'] },

  // Reading a colleague's password in plain text. Its own key, never implied by managing the
  // team, and every use is recorded -- see team.routes.
  { key: 'team:view_password', group: 'The shop', label: "Read a team member's password", sensitive: true },

  // Linking the shop's own WhatsApp number: whoever holds it decides which phone every bill and
  // purchase order is sent from. Sending itself needs no key of its own -- whoever may send a
  // purchase order or take a sale may send it on WhatsApp too.
  { key: 'whatsapp:manage', group: 'The shop', label: "Link and unlink the shop's WhatsApp number", sensitive: true },

  // ── CRM ────────────────────────────────────────────────────────────────────
  // ScaleEzy CRM's own keys (11 Nov 2026), checked by CRM. Shown only to shops with CRM on. Roles
  // made before these existed keep working: CRM also reads Inventory's customer and campaign keys
  // as the matching CRM ones. Deleting customers, CRM's shop settings and automatic messages stay
  // with the owner, so they have no key. Labels as CRM wrote them.
  { key: 'crm:sales', group: 'CRM', module: 'crm', implies: ['crm:customer:view'],
    label: 'Use the Shop floor: take walk-ins, show pieces, record what they tried and bought' },
  { key: 'crm:customer:create', group: 'CRM', module: 'crm', implies: ['crm:customer:view'],
    label: 'Add new customers', checkedInline: 'src/routes/internal-crm.routes.ts' },
  { key: 'crm:customer:view', group: 'CRM', module: 'crm', label: 'See customers, their page and timeline' },
  { key: 'crm:customer:phone', group: 'CRM', module: 'crm', implies: ['crm:customer:view'], sensitive: true,
    label: 'See full phone numbers' },
  { key: 'crm:customer:update', group: 'CRM', module: 'crm', implies: ['crm:customer:view'],
    label: 'Write notes and follow-ups; change dates and WhatsApp consent' },
  { key: 'crm:customer:merge', group: 'CRM', module: 'crm', implies: ['crm:customer:view'], sensitive: true,
    label: 'Merge duplicate customers' },
  { key: 'crm:lists', group: 'CRM', module: 'crm', implies: ['crm:customer:view'], label: 'Saved lists and customer groups' },
  { key: 'crm:messages:view', group: 'CRM', module: 'crm', label: 'See WhatsApp campaigns and how they went' },
  { key: 'crm:messages:send', group: 'CRM', module: 'crm', implies: ['crm:messages:view'], sensitive: true,
    label: 'Write and send WhatsApp campaigns' },
  { key: 'crm:reviews', group: 'CRM', module: 'crm', label: 'Reply to and hide reviews' },
  { key: 'crm:team:view', group: 'CRM', module: 'crm', label: 'See This week (how the team did)' },
  { key: 'crm:shop', group: 'CRM', module: 'crm', label: 'Festivals and price ranges' }
];

/**
 * Total access, as a permission rather than as a role name.
 *
 * This deliberately is NOT in PERMISSIONS. Everything in that list is a box on the roles
 * screen, and "everything, forever" must not be a box a merchant can tick -- a shop that wants
 * a second full administrator composes one from the catalogue, which leaves a record of what
 * they granted. The wildcard belongs to the account owner and is issued once, when the client
 * is created.
 *
 * It exists at all because the alternative was worse. Authority used to be decided by the
 * string 'SUPER_ADMIN' appearing in a user's role names, which meant the stored permissions of
 * those roles were never read, drifted for months without anyone noticing, and any role that
 * came to be named SUPER_ADMIN by any path held everything.
 */
export const WILDCARD_PERMISSION = '*';
export const WILDCARD_LABEL = 'Everything (account owner)';

/**
 * Role names that were the account owner's authority before the '*' grant existed.
 *
 * TRANSITIONAL. Delete this, and holdsEverything's second half, once every database has run
 * 20260909210000_split_money_permissions -- after which every owner holds '*' as a row.
 *
 * It exists because the alternative is a deployment that only works if the data changed first.
 * Removing the name check and adding the grant in one step meant a server pointed at a database
 * that had not migrated yet refused every account owner on the platform, which is exactly what
 * happened: an owner opening the dashboard was told she did not have permission to see it.
 * Code and data cannot be required to change in the same instant -- a rollback, a failed
 * migration or a developer's local server will always put them out of step.
 *
 * So: accept both signals, migrate, then remove this. During the window the exposure is
 * identical to what shipped for months, and it ends when the migration runs.
 */
export const LEGACY_OWNER_ROLE_NAMES: readonly string[] = ['SUPER_ADMIN'];

let warnedAboutLegacyOwner = false;

/**
 * Whether this identity is the account owner, and may do anything.
 *
 * The answer is the '*' grant. The role name is accepted only until the migration that issues
 * that grant has run everywhere -- and says so, loudly, once per process, so the window is
 * visible rather than permanent.
 */
export function holdsEverything(
  permissions: readonly string[] = [],
  roleNames: readonly string[] = []
): boolean {
  if (permissions.includes(WILDCARD_PERMISSION)) return true;

  const legacy = roleNames.some(name => LEGACY_OWNER_ROLE_NAMES.includes(name));
  if (legacy && !warnedAboutLegacyOwner) {
    warnedAboutLegacyOwner = true;
    console.warn(
      '[permissions] An account owner was authorised by ROLE NAME because their role does not ' +
      "hold the '*' grant. This database has not run 20260909210000_split_money_permissions. " +
      'Apply it: npx prisma migrate deploy'
    );
  }
  return legacy;
}

/** Fast lookup, built once. */
const BY_KEY = new Map(PERMISSIONS.map(p => [p.key, p]));

export const ALL_PERMISSION_KEYS: readonly string[] = PERMISSIONS.map(p => p.key);

export function getPermission(key: string): PermissionDef | undefined {
  return BY_KEY.get(key);
}

/**
 * Everything a set of grants actually confers, following `implies` all the way down.
 *
 * The closure is transitive and cycle-safe: `report:financial` implies `report:view` and
 * `cost:view`; `cost:manage` implies `cost:view` too, and a role holding both resolves once.
 *
 * This is the single place implication happens. A role stores what was ticked; every check
 * asks this what that means. Storing the expansion instead would freeze it — the day a new
 * implication is added, every existing role would still hold yesterday's answer.
 */
export function expandPermissions(granted: readonly string[]): Set<string> {
  const out = new Set<string>();
  const stack = [...granted];

  while (stack.length) {
    const key = stack.pop()!;
    if (out.has(key)) continue;
    out.add(key);
    const def = BY_KEY.get(key);
    if (def?.implies) stack.push(...def.implies);
  }
  return out;
}

/** Whether a set of grants satisfies one requirement, implications included. */
export function grants(granted: readonly string[], required: string): boolean {
  // The wildcard is SUPER_ADMIN's, and it is deliberately not expressible from the roles
  // screen -- see rbac-seed.
  if (granted.includes('*')) return true;
  return expandPermissions(granted).has(required);
}

/** The catalogue as the roles screen wants it: grouped, in the order defined above. */
export function catalogueByGroup(modules?: readonly string[]): { group: PermissionGroup; permissions: PermissionDef[] }[] {
  const order: PermissionGroup[] = ['Products', 'Stock', 'Buying', 'Selling', 'Money', 'The shop', 'CRM'];
  // `modules` given: another module's keys only for a shop that has that module. Left out: everything.
  const shown = (p: PermissionDef) => !p.retired && (!p.module || !modules || modules.includes(p.module));
  return order
    .map(group => ({ group, permissions: PERMISSIONS.filter(p => p.group === group && shown(p)) }))
    .filter(g => g.permissions.length > 0);
}

/**
 * Permission is not entitlement.
 *
 * `tryon:generate` answers "may this person do it". Whether the SHOP may — whether it has
 * allowance left this month, whether the service is switched on for them at all — is a
 * different question with a different answer, checked separately in the try-on usage service.
 *
 * Keeping them apart matters: a shop out of allowance has not lost a permission, and a person
 * without the permission is not out of allowance. Conflating them would make one look like the
 * other in the error the user reads, and in the fix an admin reaches for.
 */
