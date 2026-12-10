/**
 * Does the Pallu photo from Add product really go to the photo studio, as the pallu? (owner, 10 Dec 2026)
 *
 * A stand-in studio writes down the exact request the job sends; nothing is made and nothing is charged. The photos are
 * stored the way Add product stores them (slot saree / blouse / pallu / border / none), in an order that used to go wrong:
 * the pallu first. Local database only.
 *   DATABASE_URL=<local> DIRECT_URL=<local> npx tsx src/scripts/verify-pallu-reaches-studio.ts
 */
import http from 'node:http';

for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
const PORT = 4069;
// Set before anything reads the settings: the stand-in is the only studio this script can reach.
process.env.CATALOG_TRYON_GATEWAY_URL = `http://localhost:${PORT}`;
process.env.CATALOG_TRYON_API_KEY = 'local-stand-in-key';

const CLIENT = `pallu-${Date.now()}`;
let good = 0, bad = 0;
const check = (n: string, ok: boolean, d: unknown = '') => { ok ? good++ : bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ' :: ' + JSON.stringify(d)?.slice(0, 600)}`); };
const url = (s: string) => `https://example.com/${s}.jpg`;
const asked: any[] = [];
const studio = http.createServer((req, res) => {
  let raw = ''; req.on('data', c => raw += c);
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url?.includes('/usage')) return res.end(JSON.stringify({ monthlyLimit: null }));
    if (req.url?.includes('generate-catalog')) asked.push(JSON.parse(raw));
    res.statusCode = 400; res.end(JSON.stringify({ error: 'stand-in: nothing is made here' }));
  });
});

async function main() {
  await new Promise<void>(r => studio.listen(PORT, r));
  const { prisma } = await import('../lib/prisma');
  const { photoJobQueue } = await import('../services/photo-jobs/queue');
  const { PhotoJobRunner } = await import('../services/photo-jobs/runner');
  const send = async (code: string, photos: [string | null, string][]) => {
    const p = await prisma.product.create({ data: { clientId: CLIENT, productCode: code, slug: `${code}-${CLIENT}`.toLowerCase(), title: code, category: 'WOMEN' as any, productType: 'READY_TO_WEAR' as any, dressType: 'Saree', basePrice: 5000 as any, status: 'ACTIVE' as any } });
    const v = await prisma.productVariant.create({ data: { productId: p.id, clientId: CLIENT, colorName: 'Red', size: 'Free', variantCode: `${code}-V`, sku: `${code}-${CLIENT}`, sellingPrice: 5000 as any } });
    for (const [i, [slot, name]] of photos.entries()) await prisma.productImage.create({ data: { productId: p.id, variantId: v.id, imageType: 'GALLERY' as any, orderIndex: i, url: url(name), isPrimary: i === 0, slot } });
    const { made, refused } = await photoJobQueue.enqueue({ clientId: CLIENT, productId: p.id, kind: 'VIEWS', colours: ['Red'] } as any);
    if (!made.length) throw new Error(JSON.stringify(refused));
    const n = asked.length;
    await PhotoJobRunner.runJob(made[0]);
    return asked[n];
  };
  try {
    console.log('PALLU ADDED FIRST, THEN THE SAREE, A BLOUSE, A BORDER AND A PLAIN PHOTO');
    const a = await send('PALLU-A', [['pallu', 'pallu'], ['saree', 'saree'], ['blouse', 'blouse'], ['border', 'border'], [null, 'plain']]);
    console.log('    sent:', JSON.stringify({ saree: a?.saree, blouse: a?.blouse, sareeExtras: a?.sareeExtras, productShots: a?.productShots }));
    check('the Saree photo is sent as the saree', a?.saree === url('saree'), a);
    check('the Pallu photo is sent, marked as the pallu, first', a?.sareeExtras?.[0]?.image === url('pallu') && a?.sareeExtras?.[0]?.part === 'pallu', a?.sareeExtras);
    check('the Border photo is sent, marked as the border', a?.sareeExtras?.[1]?.image === url('border') && a?.sareeExtras?.[1]?.part === 'border', a?.sareeExtras);
    check('the plain photo goes as a plain extra', a?.sareeExtras?.[2] === url('plain'), a?.sareeExtras);
    check('the Blouse photo goes as the blouse, not as an extra', JSON.stringify(a).includes('blouse.jpg') && !JSON.stringify(a?.sareeExtras).includes('blouse.jpg'), a);
    check('the 3 product photos are asked for in the same run', a?.productShots === true, a);

    console.log('SAREE AND PALLU ONLY');
    const b = await send('PALLU-B', [['saree', 'saree2'], ['pallu', 'pallu2']]);
    check('one extra: the pallu', b?.saree === url('saree2') && b?.sareeExtras?.length === 1 && b.sareeExtras[0].part === 'pallu', b);

    console.log('SAREE, PALLU AND FIVE PLAIN PHOTOS (the studio takes 3 extras)');
    const c = await send('PALLU-C', [['saree', 's'], [null, 'p1'], [null, 'p2'], [null, 'p3'], [null, 'p4'], [null, 'p5'], ['pallu', 'late-pallu']]);
    check('the pallu is never the one left out', c?.sareeExtras?.length === 3 && c.sareeExtras[0].image === url('late-pallu') && c.sareeExtras[0].part === 'pallu', c?.sareeExtras);
  } finally {
    await prisma.photoJob.deleteMany({ where: { clientId: CLIENT } });
    await prisma.productImage.deleteMany({ where: { product: { clientId: CLIENT } } });
    await prisma.productVariant.deleteMany({ where: { clientId: CLIENT } });
    await prisma.product.deleteMany({ where: { clientId: CLIENT } });
    for (const t of ['tryon_failures', 'tryon_usage', 'try_on_usage']) await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE client_id = $1`, CLIENT).catch(() => undefined);
    studio.close(); await prisma.$disconnect();
  }
}
main().catch(e => { bad++; console.error('CRASH', e); }).finally(() => { console.log(`${good} passed, ${bad} problems`); process.exit(bad ? 1 : 0); });
