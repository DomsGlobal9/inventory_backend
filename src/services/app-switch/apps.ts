import { expandPermissions, holdsEverything } from '../../config/permissions';

/**
 * Which ScaleEzy apps THIS PERSON may open: the shop has the app on, and their role reaches something in it.
 *   inventory  any permission of Inventory's own (somebody with only CRM's has nothing to open here)
 *   crm        any of CRM's, or an older customer or campaign one, which CRM still reads as its own
 *   pos        the owner: the till's staff are kept in POS, with PINs, so nobody else is offered it from here
 * Logistics is inside Inventory, and Boutique is another team's app with its own login: neither is listed.
 */
const CRM_FROM_INVENTORY = ['customer:view', 'customer:create', 'customer:update', 'customer:manage_groups', 'campaign:view', 'campaign:send'];

export type AppName = 'inventory' | 'crm' | 'pos';

export function appsOf(person: { permissions?: string[]; roles?: string[] }, modules: string[]): AppName[] {
  const owner = holdsEverything(person.permissions ?? [], person.roles ?? []);
  const has = Array.from(expandPermissions(person.permissions ?? [])) as string[];
  const may: Record<AppName, boolean> = {
    inventory: owner || has.some(p => !p.startsWith('crm:')),
    crm: owner || has.some(p => p.startsWith('crm:') || CRM_FROM_INVENTORY.includes(p)),
    pos: owner
  };
  return (['inventory', 'crm', 'pos'] as const).filter(a => modules.includes(a) && may[a]);
}
