/**
 * Our fabric placement rules against CRM-B's OWN code, through the boutique API only (2 Dec 2026).
 * CRM-B's fabric_taxonomy.py (run as is by crmb_cases.py) decides the expected answer for every case: every valid
 * garment/section/slot, and wrong, blank, spaced, wrong-case and JavaScript-trick names. Each case goes through
 * PUT /items/{code}/placements on a throwaway boutique shop; ours must accept what CRM-B accepts (same cleaned keys,
 * same path) and refuse what it refuses, with a 400 in words -- never a 500. The garment list must match too.
 *
 *   DATABASE_URL/DIRECT_URL=local VERIFY_API_URL=http://localhost:4036/api/v1 BOUTIQUE_KEY_DIR=<dir> \
 *   CRMB_CASES=<crmb_cases.json> npx tsx src/scripts/verify-placements-vs-crmb.ts
 */
import fs from 'fs';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';

const BASE = process.env.VERIFY_API_URL || 'http://localhost:4036/api/v1';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) {
  if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
}
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }
const privateKey = fs.readFileSync(`${process.env.BOUTIQUE_KEY_DIR}/private.pem`, 'utf8');
const data = JSON.parse(fs.readFileSync(String(process.env.CRMB_CASES), 'utf8'));
const STAMP = Date.now().toString(36);
const T = `btqfx-${STAMP}`;
let good = 0, bad = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? good++ : bad++; if (!ok || process.env.VERBOSE) console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ` :: ${JSON.stringify(d)?.slice(0, 400)}`}`); };
const pass = () => jwt.sign({ sub: 'crm-b', scope: ['modules:boutique'], tenant: T, onBehalfOf: { userId: 'x', name: 'Cross-check', can: ['products:write', 'products:delete'] } },
  privateKey, { algorithm: 'RS256', audience: 'inventory', issuer: 'scaleezy-boutique-test', keyid: 'btq-1', expiresIn: '10m' });
let n = 0, waited = 0;
async function call(method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { Authorization: `Bearer ${pass()}` };
  if (method !== 'GET') headers['Idempotency-Key'] = `fx-${STAMP}-${++n}`;
  // Too many in one minute (the boutique's own limit, 429): wait and send it again with the same request id, as asked.
  for (let tries = 0; ; tries++) {
    headers.Authorization = `Bearer ${pass()}`;
    const r = await axios.request({ method, url: `${BASE}/internal/boutique${path}`, headers, data: body, validateStatus: () => true, timeout: 90_000 });
    if (r.status === 429 && tries < 20) { waited++; await new Promise(res => setTimeout(res, 1000 * (Number(r.headers['retry-after']) || 5))); continue; }
    return { status: r.status, data: r.data?.data, message: r.data?.message };
  }
}

async function run() {
  try {
    const l = await call('POST', '/link', { shopName: 'Placements vs CRM-B' });
    check('a throwaway boutique shop', [200, 201].includes(l.status), l);
    // One item per worker, so the cases run side by side without stepping on each other.
    const WORKERS = 6;
    for (let w = 0; w < WORKERS; w++) {
      const r = await call('PUT', `/items/FX-${w}`, { name: 'Cross-check silk', designGroup: `FX-${STAMP}`, kind: 'FABRIC', unit: 'METER', color: `C${w}`, sellingPrice: 100, purchasePrice: 50, gstPercent: 5, hsnCode: '5007' });
      if (r.status !== 201) check(`item FX-${w}`, false, r);
    }

    console.log('THE GARMENT LIST');
    const opt = await call('GET', '/placements/options');
    const ours = opt.data.garments.map((g: any) => ({ key: g.key, label: g.label, sectionLabel: g.sectionLabel, sections: g.sections.map((s: any) => ({ key: s.key, label: s.label, slots: s.slots })) }));
    check(`same garments in the same order (${ours.length} vs CRM-B ${data.tree.length})`, JSON.stringify(ours.map((g: any) => g.key)) === JSON.stringify(data.tree.map((g: any) => g.key)));
    for (const exp of data.tree) {
      const got = ours.find((g: any) => g.key === exp.key);
      check(`${exp.key}: same label, section label, sections and slots (keys and labels)`, JSON.stringify(got) === JSON.stringify(exp), { got, exp });
    }
    check(`same slots list (${opt.data.slots.length})`, JSON.stringify(opt.data.slots) === JSON.stringify(data.slots), { ours: opt.data.slots.length, crmb: data.slots.length });

    console.log(`EVERY CASE (${data.cases.length}), CRM-B's verdict vs ours`);
    let accepted = 0, refused = 0, serverErrors = 0;
    const queue = [...data.cases.entries()];
    await Promise.all(Array.from({ length: WORKERS }, async (_, w) => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [i, c] = next;
        const [garment, section, slot] = c.in;
        const r = await call('PUT', `/items/FX-${w}/placements`, { placements: [{ garment, section, slot }] });
        const label = `#${i} ${c.why}: ${JSON.stringify(c.in)}`;
        if (r.status >= 500) serverErrors++;
        if (c.ok) {
          accepted++;
          const p = r.data?.placements?.[0];
          check(`${label} accepted as ${c.path}`, r.status === 200 && r.data.placements.length === 1 && p.garment === c.out[0] && p.section === c.out[1] && p.slot === c.out[2] && p.path === c.path, { status: r.status, message: r.message, p, want: c });
        } else {
          refused++;
          check(`${label} refused in words`, r.status === 400 && /^Placement 1: /.test(r.message ?? ''), { status: r.status, message: r.message, crmb: c.msg });
        }
      }
    }));
    check(`CRM-B accepts ${data.cases.filter((c: any) => c.ok).length}, refuses ${data.cases.filter((c: any) => !c.ok).length}; we ran ${accepted} + ${refused}`, accepted + refused === data.cases.length);
    check(`no server error on any case (${serverErrors})`, serverErrors === 0);
    console.log(`  (waited out the per-minute limit ${waited} times)`);
  } finally {
    const ids = (await prisma.boutiqueLink.findMany({ where: { tenant: { startsWith: 'btqfx-' } }, select: { clientId: true } })).map(r => r.clientId);
    const tables = await prisma.$queryRaw<{ table_name: string }[]>`SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'client_id'`;
    for (let round = 0; round < 6; round++) {
      let left = 0;
      for (const t of tables) { try { await prisma.$executeRawUnsafe(`DELETE FROM "${t.table_name}" WHERE client_id = ANY($1)`, ids); } catch { left++; } }
      if (!left) break;
    }
    await prisma.boutiqueLink.deleteMany({ where: { tenant: { startsWith: 'btqfx-' } } }).catch(() => undefined);
    console.log(`  cleaned up ${ids.length} test shop(s)`);
  }
}
run().catch(e => { bad++; console.error('STOPPED:', e); }).finally(async () => { console.log(`${good} passed, ${bad} failed`); await prisma.$disconnect(); process.exit(bad ? 1 : 0); });
