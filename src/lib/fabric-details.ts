/**
 * Fabric details (16 Dec 2026, owner: "for boutique add those categories, all the things").
 *
 * ONE shared list, served by the boutique API (GET /fabric-details/options) so every app uses the same words:
 *   - kind types: the sort of each kind -- a Border is Temple, Korvai, Ganga-Jamuna...; a Dori is Latkan, Potli...
 *     (CRM-B's KINDS[...].variants, its keys kept for Dori);
 *   - the details of a fabric: material, saree type and where it is from, how it is woven, border, pallu, body,
 *     zari, work, occasion, lengths, and the Silk Mark / Handloom numbers.
 *
 * Source: the POS session's researched list (D:\villy\pos\handouts\fabric-attributes-list.md), checked 16 Dec.
 * No GI flag on purpose: a GI tag belongs to the registered weaver, not to the name, so a saree type never claims one.
 * Names vary by weaver and region, so a word we do not know is never refused: it is kept as OTHER with its text,
 * the same way an unknown kind is kept as Other. Spellings shops use ("Kanchi", "Kanjivaram") are one value.
 */

/** own: the shop added it; hidden: the shop switched it off (kept, so it can come back). */
export type Option = { key: string; label: string; aka?: string[]; group?: string; own?: boolean; hidden?: boolean };
const o = (key: string, label: string, aka: string[] = [], extra: Partial<Option> = {}): Option => ({ key, label, ...(aka.length ? { aka } : {}), ...extra });
const OTHER = o('OTHER', 'Other');
const grouped = (group: string, list: Option[], extra: Partial<Option> = {}) => list.map(x => ({ ...x, group, ...extra }));

/* ── Kind types: the sort of each kind (lib/units.ts KINDS) ─────────────────────────────────────────── */

const BORDER_TYPES: Option[] = [
  o('SELF', 'Self border', ['self']), o('CONTRAST', 'Contrast border', ['contrast']),
  o('KORVAI', 'Korvai', ['korvai border']), o('TEMPLE', 'Temple (gopuram / muggu)', ['temple', 'temple border', 'gopuram', 'muggu']),
  o('GANGA_JAMUNA', 'Ganga-Jamuna', ['ganga jamuna', 'gangajamuna']), o('RETTAI_PETTU', 'Rettai pettu', ['rettai', 'rettaipettu', 'double border']),
  o('ARAI_BAAGAM', 'Arai baagam (half and half)', ['arai bagam', 'araibaagam', 'half and half']), o('GETTI', 'Getti / solid', ['getti', 'solid border']),
  o('BUTTA', 'Butta border', ['butta', 'butti border']), o('CHECKED', 'Checked border', ['checks border', 'kattam border']),
  o('ZARI', 'Zari border', ['zari', 'jari border']),
  o('MAYIL', 'Peacock (mayil)', ['peacock', 'mayil']), o('ANNAM', 'Swan (annam)', ['swan', 'annam', 'hamsa']),
  o('MAANGA', 'Mango / paisley (maanga)', ['mango', 'paisley', 'maanga', 'mambazham']), o('RUDRAKSHA', 'Rudraksha', []),
  o('YAZHI', 'Yazhi', ['yali']), o('LACE_EMBELLISHED', 'Lace / embellished border', ['embellished border', 'lace border']),
  OTHER
];

export const KIND_TYPES: Record<string, Option[]> = {
  FABRIC: [o('SAREE', 'Saree', ['sari']), o('DRESS_MATERIAL', 'Dress material', ['salwar material', 'suit piece']), o('RUNNING_FABRIC', 'Running fabric (by the metre)', ['running', 'running material', 'yardage']), o('BLOUSE_PIECE', 'Blouse piece', ['blouse fabric']), o('DUPATTA', 'Dupatta', ['chunni', 'stole']), OTHER],
  BORDER: BORDER_TYPES,
  LACE_TRIM: [o('ZARI_LACE', 'Zari lace', ['jari lace']), o('GOTA_LACE', 'Gota lace'), o('CUTWORK', 'Cutwork lace', ['cutwork']), o('CROCHET', 'Crochet lace', ['crochet']), o('NET_LACE', 'Net lace'), o('PEARL', 'Pearl lace', ['moti lace']), o('SEQUIN', 'Sequin lace', ['sequence lace', 'sitara lace']), o('BEADED', 'Beaded lace'), o('MIRROR', 'Mirror lace', ['abhla lace']), o('THREAD', 'Thread lace'), OTHER],
  GOTA: [o('GOTA_PATTI', 'Gota patti'), o('KINARI', 'Kinari'), o('LAPPA', 'Lappa'), o('MUKESH', 'Mukesh'), OTHER],
  DORI: [o('LATKAN_DORI', 'Latkan Dori', ['latkan']), o('FABRIC_FLOWER_DORI', 'Fabric Flower Dori', ['flower dori']), o('POTLI_DORI', 'Potli Dori', ['potli']), o('OTHER_DORI', 'Other Dori'), OTHER],
  TASSEL_LATKAN: [o('BEADED', 'Beaded'), o('THREAD', 'Thread'), o('FABRIC', 'Fabric'), o('MIRROR', 'Mirror'), o('POM_POM', 'Pom-pom', ['pompom']), o('ZARI', 'Zari'), OTHER],
  BUTTONS: [o('METAL', 'Metal'), o('FABRIC_COVERED', 'Fabric covered', ['covered']), o('POTLI', 'Potli', ['potli button']), o('PEARL', 'Pearl', ['moti']), o('WOODEN', 'Wooden'), o('PLASTIC', 'Plastic'), o('STONE', 'Stone / kundan', ['kundan']), OTHER],
  DECORATIVE_MOTIFS: [o('ZARDOZI', 'Zardozi patch', ['zardosi']), o('MIRROR', 'Mirror (abhla)', ['abhla']), o('STONE', 'Stone / kundan', ['kundan']), o('SEQUIN', 'Sequin'), o('APPLIQUE', 'Applique patch', ['patch']), OTHER]
};

/* ── The details of a fabric ────────────────────────────────────────────────────────────────────────── */

const MATERIAL: Option[] = [
  o('PURE_SILK', 'Pure silk (mulberry)', ['pure silk', 'silk', 'mulberry silk', 'pattu']), o('TUSSAR', 'Tussar silk', ['tussar', 'tasar', 'tussah']),
  o('MUGA', 'Muga silk', ['muga']), o('ERI', 'Eri silk', ['eri']), o('ART_SILK', 'Art silk (viscose)', ['art silk', 'artificial silk', 'viscose', 'semi silk']),
  o('SILK_COTTON', 'Silk-cotton', ['silk cotton', 'sico']), o('COTTON', 'Cotton', ['pure cotton']), o('LINEN', 'Linen'), o('COTTON_LINEN', 'Cotton-linen', ['cotton linen']),
  o('GEORGETTE', 'Georgette'), o('CHIFFON', 'Chiffon'), o('CREPE', 'Crepe'), o('ORGANZA', 'Organza'), o('TISSUE', 'Tissue'), o('NET', 'Net'),
  o('VELVET', 'Velvet'), o('SATIN', 'Satin'), o('POLYESTER', 'Polyester'), o('BLEND', 'Blend', ['mixed']), OTHER
];

const g = (state: string, list: Option[]) => grouped(state, list);
const WEAVE: Option[] = [
  ...g('Tamil Nadu', [o('KANCHIPURAM', 'Kanchipuram', ['kanchi', 'kanjivaram', 'kanjeevaram', 'kancheepuram', 'kanchipuram silk']), o('ARANI', 'Arani silk', ['arani']), o('THIRUBUVANAM', 'Thirubuvanam silk', ['thirubuvanam']), o('SALEM', 'Salem silk', ['salem']), o('CHETTINAD', 'Chettinad cotton', ['chettinad']), o('KOVAI', 'Kovai cotton', ['kovai', 'coimbatore cotton']), o('CHINNALAPATTU', 'Chinnalapattu', ['chinnalampatti']), o('MADURAI_SUNGUDI', 'Madurai Sungudi', ['sungudi', 'madurai'])]),
  ...g('Andhra Pradesh / Telangana', [o('POCHAMPALLY', 'Pochampally ikat', ['pochampally', 'pochampalli', 'pochampally ikkat']), o('GADWAL', 'Gadwal', []), o('NARAYANPET', 'Narayanpet', []), o('VENKATAGIRI', 'Venkatagiri', []), o('UPPADA', 'Uppada', ['uppada jamdani']), o('MANGALAGIRI', 'Mangalagiri', []), o('DHARMAVARAM', 'Dharmavaram', []), o('CHIRALA', 'Chirala'), o('SIDDIPET_GOLLABHAMA', 'Siddipet Gollabhama', ['gollabhama'])]),
  ...g('Karnataka', [o('MYSORE_SILK', 'Mysore silk', ['mysore']), o('ILKAL', 'Ilkal', []), o('MOLAKALMURU', 'Molakalmuru', []), o('UDUPI', 'Udupi cotton', ['udupi'])]),
  ...g('Kerala', [o('KASAVU', 'Kasavu', ['kerala kasavu', 'settu mundu']), o('BALARAMAPURAM', 'Balaramapuram', []), o('KUTHAMPULLY', 'Kuthampully', []), o('KASARAGOD', 'Kasaragod', [])]),
  ...g('Maharashtra', [o('PAITHANI', 'Paithani', []), o('KARVATI_TUSSAR', 'Karvati tussar', ['karvati'])]),
  ...g('Gujarat', [o('PATOLA', 'Patola (Patan)', ['patola', 'patan patola']), o('GHARCHOLA', 'Gharchola', [])]),
  ...g('Rajasthan', [o('KOTA_DORIA', 'Kota doria', ['kota', 'kota doriya']), o('LEHERIYA', 'Leheriya', ['lehariya']), o('BAGRU', 'Bagru', []), o('SANGANERI', 'Sanganeri', ['sanganer'])]),
  ...g('Uttar Pradesh', [o('BANARASI', 'Banarasi', ['banaras', 'benarasi', 'benares', 'varanasi', 'banarasi silk']), o('LUCKNOWI_CHIKANKARI', 'Lucknowi chikankari', ['lucknowi', 'lucknow chikan'])]),
  ...g('Madhya Pradesh', [o('CHANDERI', 'Chanderi', []), o('MAHESHWARI', 'Maheshwari', ['maheshwar'])]),
  ...g('West Bengal', [o('BALUCHARI', 'Baluchari', ['baluchori']), o('TANT', 'Tant', ['taant']), o('JAMDANI', 'Jamdani'), o('DHANIAKHALI', 'Dhaniakhali', []), o('SHANTIPURI', 'Shantipuri', ['shantipur']), o('GARAD', 'Garad'), o('KORIAL', 'Korial'), o('MURSHIDABAD', 'Murshidabad silk', ['murshidabad'])]),
  ...g('Odisha', [o('SAMBALPURI', 'Sambalpuri', []), o('BOMKAI', 'Bomkai', []), o('BERHAMPURI', 'Berhampuri (Patta)', ['berhampuri', 'berhampur patta']), o('KOTPAD', 'Kotpad', []), o('KHANDUA', 'Khandua', [])]),
  ...g('Assam', [o('MEKHELA_CHADOR', 'Mekhela chador', ['mekhela', 'mekhla'])]),
  ...g('Bihar', [o('BHAGALPURI', 'Bhagalpuri (tussar)', ['bhagalpuri', 'bhagalpur silk'])]),
  ...g('Kashmir / Punjab', [o('PASHMINA', 'Pashmina', []), o('KANI', 'Kani', ['kani shawl']), o('SOZNI', 'Sozni'), o('PHULKARI', 'Phulkari', [])]),
  OTHER
];

const WEAVING: Option[] = [
  o('HANDLOOM', 'Handloom', ['hand woven', 'handwoven']), o('POWERLOOM', 'Powerloom', ['power loom', 'machine made']), o('KORVAI', 'Korvai', []),
  o('SINGLE_IKAT', 'Single ikat', ['ikat', 'ikkat']), o('DOUBLE_IKAT', 'Double ikat'), o('JAMDANI', 'Jamdani'), o('BROCADE', 'Brocade'),
  o('TANCHOI', 'Tanchoi'), o('JACQUARD', 'Jacquard'), o('PLAIN', 'Plain weave', ['plain']), OTHER
];
const BORDER_WIDTH: Option[] = [o('NONE', 'No border', ['borderless']), o('THIN', 'Thin (up to 2 in)', ['thin', 'small']), o('MEDIUM', 'Medium (2 to 4 in)', ['medium']), o('BROAD', 'Broad (over 4 in)', ['broad', 'big', 'wide', 'big border'])];
const PALLU: Option[] = [o('RICH', 'Rich / grand pallu', ['rich', 'grand', 'grand pallu', 'rich pallu']), o('RUNNING', 'Running (plain) pallu', ['running', 'plain pallu']), o('CONTRAST', 'Contrast pallu', ['contrast']), o('SELF', 'Self pallu', ['self']), o('ZARI', 'Zari pallu', ['zari']), OTHER];
const BODY: Option[] = [
  o('PLAIN', 'Plain'), o('BUTTAS', 'Buttas / buttis', ['butta', 'butti', 'buttis']), o('CHECKS', 'Checks (kattam)', ['checks', 'kattam', 'checked']),
  o('STRIPES', 'Stripes (seeru)', ['stripes', 'seeru', 'lines']), o('JAAL', 'Jaal (all-over)', ['jaal', 'jal', 'all over']), o('BROCADE', 'Brocade'),
  o('FLORAL', 'Floral', ['flowers']), o('TEMPLE', 'Temple motifs', ['temple']), o('PAISLEY', 'Mango / paisley', ['mango', 'paisley', 'maanga']),
  o('GEOMETRIC', 'Geometric'), o('IKAT', 'Ikat pattern', ['ikat']), OTHER
];
const ZARI: Option[] = [o('PURE', 'Pure / real zari', ['pure zari', 'real zari', 'silver zari', 'original zari']), o('TESTED', 'Tested zari', ['tested', 'copper zari']), o('HALF_FINE', 'Half-fine zari', ['half fine']), o('IMITATION', 'Imitation / metallic', ['imitation', 'metallic', 'fancy zari', '1g', '2g', '1 gram', '2 gram']), o('NONE', 'No zari', ['without zari'])];
const ZARI_COLOUR: Option[] = [o('GOLD', 'Gold', ['golden']), o('SILVER', 'Silver'), o('COPPER', 'Copper'), o('ANTIQUE', 'Antique', ['antique gold'])];
const WORK: Option[] = [
  ...grouped('Embroidery', [o('ZARDOZI', 'Zardozi', ['zardosi', 'zardozi work']), o('AARI', 'Aari', ['aari work', 'ari']), o('CHIKANKARI', 'Chikankari', ['chikan']), o('KANTHA', 'Kantha'), o('GOTA_PATTI', 'Gota patti', ['gota']), o('MIRROR', 'Mirror (abhla)', ['mirror work', 'abhla']), o('PHULKARI', 'Phulkari'), o('KASHIDA', 'Kashida'), o('SEQUIN', 'Sequin', ['sequence', 'sitara']), o('STONE', 'Stone / kundan', ['stone work', 'kundan']), o('CUTWORK', 'Cutwork'), o('THREAD', 'Thread work', ['thread']), o('MAGGAM', 'Maggam', ['maggam work'])]),
  ...grouped('Print', [o('BLOCK_PRINT', 'Block print', ['block']), o('KALAMKARI', 'Kalamkari'), o('AJRAKH', 'Ajrakh'), o('BAGRU_PRINT', 'Bagru print'), o('SANGANERI_PRINT', 'Sanganeri print'), o('BATIK', 'Batik'), o('SCREEN_PRINT', 'Screen print'), o('DIGITAL_PRINT', 'Digital print', ['digital'])]),
  ...grouped('Dye', [o('BANDHANI', 'Bandhani', ['bandhej', 'bandini']), o('LEHERIYA_DYE', 'Leheriya dye', ['leheriya']), o('SHIBORI', 'Shibori'), o('IKAT_DYE', 'Ikat dye'), o('TIE_DYE', 'Tie-dye', ['tie and dye'])]),
  OTHER
];
const OCCASION: Option[] = [o('BRIDAL', 'Bridal', ['bride']), o('WEDDING', 'Wedding / muhurtham', ['wedding', 'muhurtham', 'marriage']), o('FESTIVE', 'Festive', ['festival', 'pooja', 'puja']), o('PARTY', 'Party', ['party wear']), o('OFFICE', 'Office', ['office wear', 'formal']), o('DAILY', 'Daily wear', ['daily', 'casual', 'regular']), OTHER];
const BLOUSE: Option[] = [o('ATTACHED', 'Blouse piece attached', ['attached', 'with blouse', 'running blouse']), o('SEPARATE', 'Blouse piece separate', ['separate']), o('NONE', 'No blouse piece', ['without blouse', 'no blouse'])];

/** Each detail: its list (single or several), or a number / text. Keys are what the API sends and answers. */
/** type: the shop's list in Settings -> Catalogue (client_catalog_items.type) that holds this detail's words. */
type Field = { label: string; list?: Option[]; type?: string; many?: boolean; number?: { min: number; max: number; unit: string }; text?: number; mirror?: 'fabric' | 'weave' | 'border' | 'pattern' | 'craft' | 'occasions' | 'blouse' };
export const DETAILS: Record<string, Field> = {
  material: { label: 'Material', list: MATERIAL, type: 'MATERIAL', mirror: 'fabric' },
  weave: { label: 'Saree type / where it is from', list: WEAVE, type: 'WEAVE', mirror: 'weave' },
  weaving: { label: 'How it is woven', list: WEAVING, type: 'WEAVING' },
  border: { label: 'Border', list: BORDER_TYPES, type: 'BORDER', mirror: 'border' },
  borderWidth: { label: 'Border width', list: BORDER_WIDTH, type: 'BORDER_WIDTH' },
  pallu: { label: 'Pallu', list: PALLU, type: 'PALLU' },
  body: { label: 'Body design', list: BODY, type: 'PATTERN', mirror: 'pattern' },
  zari: { label: 'Zari', list: ZARI, type: 'ZARI' },
  zariColour: { label: 'Zari colour', list: ZARI_COLOUR, type: 'ZARI_COLOUR' },
  work: { label: 'Work on the fabric', list: WORK, type: 'DESIGN_TYPE', many: true, mirror: 'craft' },
  occasions: { label: 'Occasion', list: OCCASION, type: 'OCCASION', many: true, mirror: 'occasions' },
  blouse: { label: 'Blouse piece', list: BLOUSE, type: 'BLOUSE', mirror: 'blouse' },
  sareeLengthM: { label: 'Saree length', number: { min: 1, max: 12, unit: 'm' } },
  blouseLengthM: { label: 'Blouse piece length', number: { min: 0.1, max: 3, unit: 'm' } },
  silkMarkNo: { label: 'Silk Mark number', text: 40 },
  handloomMarkNo: { label: 'Handloom Mark number', text: 40 },
  indiaHandloomBrandNo: { label: 'India Handloom Brand number', text: 40 }
};
export const DETAIL_KEYS = Object.keys(DETAILS);
/** The kind types' list in Settings -> Catalogue; its category is the kind (BORDER, DORI...). */
export const KIND_TYPE = 'KIND_TYPE';
/** Lists that exist only for shops that sell fabric (shown in Settings only then). */
export const FABRIC_ONLY_TYPES = [KIND_TYPE, 'WEAVING', 'BORDER_WIDTH', 'PALLU', 'ZARI', 'ZARI_COLOUR'];
/** Every catalogue list these details use, with its ready-made words (OTHER is a fallback, never a word in a list). */
export function readyMade(): { type: string; category: string | null; words: Option[] }[] {
  const plain = (l: Option[]) => l.filter(x => x.key !== 'OTHER');
  return [
    ...Object.values(DETAILS).filter(f => f.list && f.type).map(f => ({ type: f.type!, category: null, words: plain(f.list!) })),
    ...Object.entries(KIND_TYPES).map(([kind, l]) => ({ type: KIND_TYPE, category: kind, words: plain(l) }))
  ];
}
/** The shop's words for one list (the ready-made ones it has, its own, hidden ones marked). */
export type ListFor = (type: string, category?: string | null) => Option[];
/** No shop lists: the ready-made words only (a shop that has not been given its lists yet, and tests). */
export const readyMadeOnly: ListFor = (type, category) => {
  if (type === KIND_TYPE) return category ? KIND_TYPES[category] ?? [] : [];
  return Object.values(DETAILS).find(f => f.type === type)?.list ?? [];
};

/* ── Matching words to keys ─────────────────────────────────────────────────────────────────────────── */

export const squash = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');
/** The option a word names (its key, label, or a spelling shops use), or null. */
export function findOption(list: Option[], word: unknown): Option | null {
  if (typeof word !== 'string' || !word.trim()) return null;
  const w = squash(word);
  return list.find(x => squash(x.key) === w || squash(x.label) === w || (x.aka ?? []).some(a => squash(a) === w)) ?? null;
}

/** A stored choice: the key, plus the shop's own words when it is OTHER. */
export type Choice = { key: string; text?: string };
export class DetailError extends Error { statusCode = 400; }

/** One word -> a choice. A known word becomes its key; anything else is kept as OTHER with the words. */
function choiceOf(list: Option[], v: unknown, what: string, open = true): Choice {
  const asObj = v && typeof v === 'object' && !Array.isArray(v) ? v as any : null;
  const word = asObj ? asObj.key ?? asObj.text : v;
  if (typeof word !== 'string' || !word.trim()) throw new DetailError(`${what}: give a word, for example "${list[0].label}".`);
  const found = findOption(list, word);
  // A shop's own word keeps its label with it, so a later rename or removal never loses what the item said.
  if (found && found.key !== 'OTHER') return found.own ? { key: found.key, text: found.label } : { key: found.key };
  const text = String((asObj?.text ?? (found ? '' : word)) || '').trim().slice(0, 60);
  if (!open) throw new DetailError(`${what}: "${String(word).slice(0, 40)}" is not one of ${list.filter(x => !x.hidden).map(x => x.label).join(', ')}.`);
  return text ? { key: 'OTHER', text } : { key: 'OTHER' };
}

/** The kind type for an item of `kind`: a choice, null to clear, or a refusal in words. */
export function kindTypeOf(kind: string | null, v: unknown, listFor: ListFor = readyMadeOnly): Choice | null {
  if (v === null || v === '') return null;
  const list = kind && (KIND_TYPES[kind] || listFor(KIND_TYPE, kind).length) ? listFor(KIND_TYPE, kind) : undefined;
  if (!list) throw new DetailError(kind ? `A ${kind.toLowerCase().replace(/_/g, ' ')} has no types to choose from. Leave kindType out.` : 'Give the item its kind before its kind type.');
  return choiceOf(list, v, 'Kind type');
}

/**
 * The fabric details sent with an item, cleaned. Only the details sent change (a detail sent as null is cleared);
 * the rest keep their value. Returns the merged details and what the product's own columns should now say.
 */
export function mergeDetails(before: unknown, sent: unknown, listFor: ListFor = readyMadeOnly): { details: Record<string, unknown>; mirrors: Record<string, unknown> } {
  if (sent == null || typeof sent !== 'object' || Array.isArray(sent)) throw new DetailError('fabricDetails must be an object, for example { "material": "Pure silk", "weave": "Kanchipuram" }.');
  const out: Record<string, unknown> = before && typeof before === 'object' && !Array.isArray(before) ? { ...(before as any) } : {};
  const mirrors: Record<string, unknown> = {};
  for (const [k, raw] of Object.entries(sent as Record<string, unknown>)) {
    const f = Object.prototype.hasOwnProperty.call(DETAILS, k) ? DETAILS[k] : undefined;
    if (!f) throw new DetailError(`"${k.slice(0, 40)}" is not a fabric detail. Use ${DETAIL_KEYS.join(', ')}.`);
    const clear = raw === null || raw === '' || (Array.isArray(raw) && raw.length === 0);
    let value: unknown = null;
    if (!clear) {
      const list = f.list ? listFor(f.type!, null) : [];
      const open = !!f.list?.some(x => x.key === 'OTHER');
      if (f.list && f.many) {
        const words = Array.isArray(raw) ? raw : [raw];
        if (words.length > 12) throw new DetailError(`${f.label}: at most 12.`);
        const seen = new Set<string>();
        value = words.map(w => choiceOf(list, w, f.label, open)).filter(c => { const id = c.key + '|' + (c.text ?? ''); if (seen.has(id)) return false; seen.add(id); return true; });
      } else if (f.list) value = choiceOf(list, raw, f.label, open);
      else if (f.number) {
        const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(raw) ? Number(raw) : NaN;
        if (!(n >= f.number.min && n <= f.number.max)) throw new DetailError(`${f.label} must be between ${f.number.min} and ${f.number.max} ${f.number.unit}.`);
        value = Math.round(n * 100) / 100;
      } else if (f.text) {
        if (typeof raw !== 'string' && typeof raw !== 'number') throw new DetailError(`${f.label} must be text.`);
        value = String(raw).trim().slice(0, f.text);
      }
    }
    if (value === null) delete out[k]; else out[k] = value;
    if (f.mirror) { const l = listFor(f.type!, null); mirrors[f.mirror] = f.many ? ((value as Choice[] | null) ?? []).map(c => labelOf(l, c, f.list!)) : value ? labelOf(l, value as Choice, f.list!) : null; }
  }
  // craft is one line of text on a product
  if (Array.isArray(mirrors.craft)) mirrors.craft = (mirrors.craft as string[]).join(', ') || null;
  return { details: out, mirrors };
}

/** A stored choice's words: the shop's list first (its renames), then the ready-made list, then the words kept with it. */
const labelOf = (list: Option[], c: Choice, ready: Option[] = []) => (c.key === 'OTHER' && c.text ? c.text : list.find(x => x.key === c.key)?.label ?? ready.find(x => x.key === c.key)?.label ?? c.text ?? c.key);
const shown = (list: Option[], c: Choice, ready: Option[] = []) => {
  const x = list.find(y => y.key === c.key) ?? ready.find(y => y.key === c.key);
  return { key: c.key, label: labelOf(list, c, ready), ...(c.key === 'OTHER' && c.text ? { text: c.text } : {}), ...(x?.group ? { group: x.group } : {}), ...(x?.own ? { own: true } : {}) };
};

/** The details as the boutique reads them: each with its key and label (and the shop's words for OTHER). */
export function detailsView(stored: unknown, listFor: ListFor = readyMadeOnly) {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
  const view: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(stored as Record<string, unknown>)) {
    const f = Object.prototype.hasOwnProperty.call(DETAILS, k) ? DETAILS[k] : undefined;
    if (!f || v == null) continue;
    const l = f.list ? listFor(f.type!, null) : [];
    view[k] = f.list ? (Array.isArray(v) ? (v as Choice[]).map(c => shown(l, c, f.list!)) : shown(l, v as Choice, f.list)) : v;
  }
  return view;
}
export function kindTypeView(kind: string | null, stored: unknown, listFor: ListFor = readyMadeOnly) {
  if (!stored || typeof stored !== 'object') return null;
  return shown(kind ? listFor(KIND_TYPE, kind) : [], stored as Choice, (kind && KIND_TYPES[kind]) || [OTHER]);
}

/** Everything, for a picker. */
export function detailOptions(listFor: ListFor = readyMadeOnly, kinds: string[] = Object.keys(KIND_TYPES), all = false) {
  const strip = (l: Option[]) => l.filter(x => all || !x.hidden).map(({ key, label, aka, group, own, hidden }) => ({ key, label, ...(group ? { group } : {}), ...(aka ? { alsoCalled: aka } : {}), ...(own ? { own: true } : {}), ...(hidden ? { hidden: true } : {}) }));
  return {
    kindTypes: kinds.map(kind => ({ kind, types: strip(listFor(KIND_TYPE, kind)) })).filter(k => k.types.length || all),
    details: Object.entries(DETAILS).map(([key, f]) => ({
      key, label: f.label, ...(f.type ? { list: f.type } : {}),
      ...(f.list ? { choose: f.many ? 'many' : 'one', open: f.list.some(x => x.key === 'OTHER'), options: strip(listFor(f.type!, null)) } : {}),
      ...(f.number ? { number: f.number } : {}), ...(f.text ? { textUpTo: f.text } : {})
    })),
    note: 'A word that is not in an open list is kept as OTHER with its text. Send a key, a label or a usual spelling ("Kanchi" is KANCHIPURAM). own: the shop added it. hidden (with ?all=1): switched off by the shop.'
  };
}
