import { normalisePhone } from '../lib/phone';
import { isSells } from './shop-setup';
import { boutiqueTaken } from './boutique';
import { platformAdminService } from './platform-admin.service';

/**
 * Making a client: the form's rules and every step after it, in one place (23 Dec 2026). Add a client and Leads' "Make
 * their shop" both come here. Leads used to make the workspace only: the client's apps were never recorded and the other
 * apps were never told, so somebody had to switch them on by hand afterwards.
 */
const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const STATE_CODE = /^(0[1-9]|1[0-9]|2[0-46-9]|3[0-8]|97|99)$/;
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * The onboarding form, checked here so a new shop starts with real details, not blanks: the owner's
 * mobile (their WhatsApp: login details, the nightly Day Book), and the shop's phone, address,
 * first store and -- only if registered -- GSTIN. GST stays optional: no GSTIN, no GST.
 */
export function readOnboardingForm(b: any, opts: { mobileOptional?: boolean } = {}) {
  const companyName = text(b.companyName, 120), adminName = text(b.adminName, 120), adminEmail = text(b.adminEmail, 160).toLowerCase();
  if (!companyName) return { problem: 'Type the shop\'s name.' };
  if (!adminName) return { problem: 'Type the owner\'s name.' };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) return { problem: 'Type the owner\'s email address, like owner@shop.in.' };
  const mobile = normalisePhone(b.ownerPhone);
  if (!mobile.ok && !(opts.mobileOptional && !b.ownerPhone)) return { problem: `Owner's mobile: ${mobile.reason.replace("the customer's", 'the owner\'s')}` };
  const shopPhone = text(b.shopPhone, 30);
  if (shopPhone && !/^[0-9+()\-\s]{6,30}$/.test(shopPhone)) return { problem: 'Use digits, spaces, + and - only for the shop phone.' };
  const pin = text(b.pin, 6);
  if (pin && !/^[1-9][0-9]{5}$/.test(pin)) return { problem: 'A PIN code is 6 digits.' };
  let stateCode = text(b.stateCode, 2);
  if (stateCode && !STATE_CODE.test(stateCode)) return { problem: 'Choose the state from the list.' };
  // One-switch onboarding (26 Nov 2026): the modules the client starts with. Left out: Inventory, as before.
  const MODS = ['inventory', 'pos', 'crm', 'boutique', 'logistics'];
  let modules: string[] = ['inventory'];
  if (b.modules !== undefined) {
    if (!Array.isArray(b.modules) || b.modules.some((m: unknown) => typeof m !== 'string' || !MODS.includes(m))) return { problem: `Choose the client's modules from: ${MODS.join(', ')}.` };
    modules = [...new Set(b.modules as string[])];
    if (!modules.length) return { problem: 'Choose at least one module for the client.' };
    if (modules.includes('logistics') && !modules.includes('inventory')) return { problem: 'Logistics ships orders made in Inventory: choose Inventory too.' };
  }
  // What the shop sells is ScaleEzy's choice, made here (27 Nov 2026): required for a client with Inventory.
  if (modules.includes('inventory') && !isSells(b.sells)) return { problem: 'Choose what the shop sells: ready-made garments, fabrics, or both.' };
  const tenantRaw = typeof b.boutiqueTenant === 'string' ? b.boutiqueTenant.trim() : '';
  if (tenantRaw.length > 63) return { problem: 'The boutique account is at most 63 characters.' };
  const tenantIn = tenantRaw.toLowerCase();
  if (tenantIn && !/^[a-z0-9][a-z0-9_-]{1,62}$/.test(tenantIn)) return { problem: 'The boutique account is letters, numbers and dashes, like lakshmi-boutique.' };
  if (modules.includes('boutique') && !tenantIn) return { problem: 'Boutique: type the Boutique app account that runs this shop.' };
  if (tenantIn && !modules.includes('boutique')) modules.push('boutique');
  const gstin = text(b.gstin, 15).toUpperCase().replace(/\s/g, '');
  if (gstin) {
    if (!GSTIN.test(gstin)) return { problem: 'A GSTIN is 15 characters, like 37ABCDE1234F1Z5. Leave it blank if the shop is not registered.' };
    if (stateCode && stateCode !== gstin.slice(0, 2)) return { problem: `The GSTIN starts with ${gstin.slice(0, 2)}, so the shop is in state ${gstin.slice(0, 2)}. Choose that state, or check the GSTIN.` };
    stateCode = gstin.slice(0, 2);
  }
  return {
    companyName, adminName, adminEmail, modules,
    ownerPhone: mobile.ok ? mobile.value : null,
    shopPhone: shopPhone || null,
    address: text(b.address, 200) || null,
    city: text(b.city, 60) || null,
    stateCode: stateCode || null,
    pin: pin || null,
    storeName: text(b.storeName, 60) || null,
    gstin: gstin || null,
    // What the shop sells (set by ScaleEzy; null only for a client without Inventory), and its boutique.
    sells: isSells(b.sells) ? b.sells : null,
    boutiqueTenant: text(b.boutiqueTenant, 63).toLowerCase() || null
  };
}

export type OnboardingForm = Exclude<ReturnType<typeof readOnboardingForm>, { problem: string }>;

export async function makeClient(form: OnboardingForm, admin: { id?: string; name?: string } | undefined, businessPhone: string | null = null) {
  const { companyName, adminName, adminEmail, modules, ...more } = form;
  // A boutique account already linked to another shop is refused before anything is made.
  if (more.boutiqueTenant && await boutiqueTaken(more.boutiqueTenant)) {
    throw Object.assign(new Error(`The boutique account "${more.boutiqueTenant}" is already used by another shop. Check the name, or disable it there first.`), { statusCode: 409 });
  }

  const result: any = await platformAdminService.onboardClient(companyName, adminName, adminEmail, businessPhone, { ...more, modules });

  // One-switch onboarding: the client and its modules are recorded, and every module it has is told (it connects by
  // itself; the client page's Connections checklist shows how far each has got).
  const cm = await import('./client-modules');
  const by = { userId: String(admin?.id ?? 'console'), name: `${admin?.name ?? 'ScaleEzy'} (ScaleEzy Console)` };
  await cm.ensureClient(result.clientId, companyName, by);
  const wanted = Object.fromEntries(cm.MODULES.map(m => [m, modules.includes(m)]));
  // quiet: the welcome email already names every app the client starts with.
  const set = await cm.setModules(result.clientId, { modules: wanted, by, source: 'console', name: companyName, boutique: more.boutiqueTenant ? { tenant: more.boutiqueTenant } : null, quiet: true })
    .catch((e: any) => ({ problem: e?.message ?? 'The modules could not all be switched on.' }));
  result.modules = 'problem' in set ? { problem: set.problem } : { on: set.modules, told: set.told };
  return result;
}
