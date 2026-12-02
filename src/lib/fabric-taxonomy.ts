/**
 * Garments, sections and parts a fabric can be used for (2 Dec 2026, moved from CRM-B to Inventory).
 *
 * THE shared list: Inventory serves it (GET /fabric-uses/options, and the boutique API's /placements/options) and
 * every app -- Inventory, CRM-B, anything else -- uses these keys. Copied key-for-key from CRM-B's
 * src/crm_app/fabric_taxonomy.py (GARMENTS + SLOTS) so the placements CRM-B already has keep their meaning.
 *
 * A use is (garment, section, slot). A blank section or slot WIDENS it: "lehenga" alone = anywhere on a lehenga.
 * A garment with sections (lehenga, indo-western, men's suit) needs its section before a part.
 */

export const SLOTS: Record<string, string> = {
  MAIN_FABRIC: 'Body',
  SAREE_BODY: 'Saree Body',
  PALLU: 'Pallu',
  PLEAT: 'Pleat / Pleats',
  FALL: 'Fall',
  LINING: 'Lining',
  BACKING_FABRIC: 'Backing',
  BORDER: 'Border',
  DORI: 'Dori',
  DRAWSTRING_DORI: 'Drawstring / Dori',
  DORI_DRAWSTRING: 'Dori / Drawstring',
  TASSEL_LATKAN: 'Tassel / Latkan',
  LACE_TRIM: 'Lace / Trim',
  LACE_GOTA_KIRAN: 'Lace / Gota / Kiran',
  PADDING_CUPS: 'Padding / Cups',
  HOOKS_ZIPPER: 'Hooks / Zipper',
  ZIPPER_HOOKS: 'Zipper / Hooks',
  HOOKS: 'Hooks',
  BUTTONS: 'Buttons',
  FLAIR: 'Flair',
  CAN_CAN: 'Can-Can',
  WAISTBAND: 'Waistband'
};

type Garment = { label: string; sectionLabel: string | null; sections: Record<string, string[]>; sectionLabels?: Record<string, string> };
const BLOUSE = ['MAIN_FABRIC', 'LINING', 'BACKING_FABRIC', 'BORDER', 'DORI', 'PADDING_CUPS', 'HOOKS_ZIPPER', 'LACE_TRIM'];
const DUPATTA = ['MAIN_FABRIC', 'BACKING_FABRIC', 'BORDER', 'TASSEL_LATKAN', 'LACE_GOTA_KIRAN'];
const one = (label: string, slots: string[]): Garment => ({ label, sectionLabel: null, sections: { '': slots } });

export const GARMENTS: Record<string, Garment> = {
  saree: one('Saree', ['SAREE_BODY', 'PALLU', 'BORDER', 'FALL', 'BACKING_FABRIC']),
  blouse: one('Blouse', BLOUSE),
  lehenga: { label: 'Lehenga', sectionLabel: 'Lehenga Section', sections: { SKIRT: ['MAIN_FABRIC', 'LINING', 'BACKING_FABRIC', 'BORDER', 'FLAIR', 'WAISTBAND', 'CAN_CAN', 'ZIPPER_HOOKS'] }, sectionLabels: { SKIRT: 'Skirt' } },
  lehenga_blouse: one('Lehenga Blouse', BLOUSE),
  dupatta: one('Dupatta', DUPATTA),
  kurti: one('Kurti', ['MAIN_FABRIC', 'BACKING_FABRIC', 'BORDER']),
  anarkali: one('Anarkali', ['MAIN_FABRIC', 'LINING', 'BACKING_FABRIC', 'BORDER', 'WAISTBAND']),
  petticoat: one('Petticoat', ['MAIN_FABRIC', 'LINING', 'BACKING_FABRIC', 'WAISTBAND', 'BORDER']),
  bottom_wear: one('Bottom Wear', ['MAIN_FABRIC', 'LINING', 'BACKING_FABRIC', 'WAISTBAND', 'BORDER']),
  gown: one('Gown', ['MAIN_FABRIC', 'BACKING_FABRIC', 'BORDER']),
  suit: one('Suit (Kameez)', ['MAIN_FABRIC', 'LINING', 'BACKING_FABRIC', 'BORDER', 'WAISTBAND']),
  sherwani: one('Sherwani', ['MAIN_FABRIC', 'LINING', 'BACKING_FABRIC', 'BORDER', 'WAISTBAND']),
  jacket: one('Jacket', ['MAIN_FABRIC', 'LINING', 'BACKING_FABRIC', 'BORDER', 'BUTTONS']),
  shirt: one("Men's Shirt", ['MAIN_FABRIC', 'LINING', 'BUTTONS']),
  t_shirt: one('T-Shirt', ['MAIN_FABRIC', 'BORDER']),
  kurta: one("Men's Kurta", ['MAIN_FABRIC', 'LINING', 'BACKING_FABRIC', 'BORDER', 'BUTTONS']),
  indo_western: { label: 'Indo-Western', sectionLabel: 'Indo-Western Section', sections: { KURTA: ['MAIN_FABRIC', 'LINING', 'BACKING_FABRIC', 'BORDER', 'BUTTONS'], JACKET: ['MAIN_FABRIC', 'LINING', 'BORDER', 'BUTTONS'] }, sectionLabels: { KURTA: 'Kurta', JACKET: 'Jacket / Waistcoat' } },
  mens_suit: { label: "Men's Suit", sectionLabel: 'Suit Section', sections: { JACKET: ['MAIN_FABRIC', 'LINING', 'BUTTONS'], TROUSER: ['MAIN_FABRIC', 'LINING', 'WAISTBAND', 'ZIPPER_HOOKS'], WAISTCOAT: ['MAIN_FABRIC', 'LINING', 'BUTTONS'] }, sectionLabels: { JACKET: 'Jacket', TROUSER: 'Trouser', WAISTCOAT: 'Waistcoat' } },
  trouser: one('Trouser', ['MAIN_FABRIC', 'LINING', 'WAISTBAND', 'ZIPPER_HOOKS', 'BUTTONS']),
  jeans: one('Jeans', ['MAIN_FABRIC', 'LINING', 'WAISTBAND', 'ZIPPER_HOOKS', 'BUTTONS']),
  shorts: one('Shorts', ['MAIN_FABRIC', 'LINING', 'WAISTBAND', 'ZIPPER_HOOKS', 'DRAWSTRING_DORI']),
  mens_bottom_wear: one("Men's Bottom Wear", ['MAIN_FABRIC', 'LINING', 'WAISTBAND', 'BORDER', 'DRAWSTRING_DORI']),
  coat: one('Coat / Overcoat', ['MAIN_FABRIC', 'LINING', 'BACKING_FABRIC', 'BUTTONS']),
  casual_wear: one('Casual Wear', ['MAIN_FABRIC', 'LINING', 'ZIPPER_HOOKS', 'DRAWSTRING_DORI'])
};

export class TaxonomyError extends Error { statusCode = 400; }
/** Only the list's OWN keys: a plain `in` or `[key]` also finds every object's built-in names ("constructor", "__proto__", "toString"). */
const own = <T>(o: Record<string, T> | undefined, k: string): T | undefined => (o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
const sectionTitle = (g: Garment, s: string) => own(g.sectionLabels, s) ?? (s ? s.charAt(0) + s.slice(1).toLowerCase() : '');

/** The cleaned (garment, section, slot), or a refusal in words. Same rules as CRM-B's validate_placement. */
export function validatePlacement(garment: unknown, section: unknown, slot: unknown) {
  const gk = String(garment ?? '').trim(), sk = String(section ?? '').trim(), pk = String(slot ?? '').trim();
  const g = own(GARMENTS, gk);
  if (!g) throw new TaxonomyError(`"${gk}" is not a garment. See the list of garments and parts.`);
  if (sk && own(g.sections, sk) === undefined) throw new TaxonomyError(`"${sk}" is not a section of ${g.label}.`);
  if (!sk && g.sectionLabel && pk) throw new TaxonomyError(`${g.label} needs a section before a part.`);
  if (pk) {
    const allowed = sk ? own(g.sections, sk)! : Object.values(g.sections).flat();
    if (!allowed.includes(pk)) throw new TaxonomyError(`"${pk}" is not a part of ${g.label}${sk ? ' ' + sectionTitle(g, sk) : ''}.`);
  }
  return { garment: gk, section: sk, slot: pk };
}

/** "Lehenga / Skirt / Border", "Saree" (anywhere on it). */
export function placementPath(garment: string, section: string, slot: string) {
  const g = own(GARMENTS, garment);
  if (!g) return [garment, section, slot].filter(Boolean).join(' / ');
  return [g.label, section ? sectionTitle(g, section) : '', slot ? (own(SLOTS, slot) ?? slot) : ''].filter(Boolean).join(' / ');
}

/** The whole list, for a picker: garments -> sections -> slots, keys and labels (CRM-B's tree(): `slots`, camelCase). */
export function taxonomyTree() {
  return {
    garments: Object.entries(GARMENTS).map(([key, g]) => ({
      key, label: g.label, sectionLabel: g.sectionLabel ?? '',
      sections: Object.entries(g.sections).map(([s, parts]) => ({
        key: s, label: sectionTitle(g, s), slots: parts.map(p => ({ key: p, label: SLOTS[p] ?? p }))
      }))
    })),
    slots: Object.entries(SLOTS).map(([key, label]) => ({ key, label }))
  };
}
