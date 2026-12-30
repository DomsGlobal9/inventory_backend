/**
 * Requests to join passed on by www.scaleezy.com: the signature, what is refused and how it is said, one lead however often
 * a form is sent, and that Leads shows everything. LOCAL ONLY.
 *   VERIFY_ORIGIN=http://localhost:4046 WEBSITE_LEADS_KEY=<the server's> npx tsx src/scripts/verify-website-leads.ts
 */
import crypto from 'node:crypto';
import { prisma } from '../lib/prisma';
import { leadService } from '../services/lead.service';
import { PATH, signatureOf } from '../services/website-leads/signing';

const ORIGIN = process.env.VERIFY_ORIGIN || 'http://localhost:4046', KEY = process.env.WEBSITE_LEADS_KEY || '';
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
if (!/^http:\/\/localhost:\d+$/.test(ORIGIN) || KEY.length < 32) { console.error('Refusing: not a local server, or no key.'); process.exit(2); }

let passed = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, detail: unknown = '') => { if (ok) { passed++; console.log(`  ok   ${name}`); } else { failures.push(name); console.log(`  FAIL ${name} :: ${JSON.stringify(detail)?.slice(0, 300)}`); } };
const S = Date.now().toString(36), n = () => crypto.randomInt(1, 254);
const form = (o: Record<string, unknown> = {}) => ({ requestId: crypto.randomUUID(), companyName: `Web ${S}`, contactName: 'మీనా Rao', email: `Web-${S}@Example.com`, phone: '+91 98765 43210', message: 'Two shops', address: '12 MG Road, Hyderabad', source: 'request-access', visitorIp: `203.0.${n()}.${n()}`, modules: ['Inventory', 'pos', 'boutique', 'rocket'], alsoWants: ['Marketing', 'Marketing'], ...o });
type Opt = { key?: string; at?: number; raw?: string; path?: string; headers?: Record<string, string> };
const send = async (body: unknown, o: Opt = {}) => {
  const raw = JSON.stringify(body), at = String(o.at ?? Math.floor(Date.now() / 1000));
  const r = await fetch(ORIGIN + (o.path ?? PATH), { method: 'POST', body: o.raw ?? raw, headers: { 'Content-Type': 'application/json', 'X-Website-Timestamp': at, 'X-Website-Signature': signatureOf(o.key ?? KEY, at, Buffer.from(raw)), ...o.headers } });
  return { status: r.status, data: await r.json().catch(() => null) as any };
};
const mine = () => prisma.signupLead.findMany({ where: { companyName: { startsWith: `Web ${S}` } }, orderBy: { createdAt: 'asc' } });

async function main() {
  try {
    console.log('\n1. Who may');
    const now = Math.floor(Date.now() / 1000);
    check('another key: refused', (await send(form(), { key: 'x'.repeat(40) })).status === 401);
    check('two minutes old: refused', (await send(form(), { at: now - 120 })).status === 401);
    check('two minutes ahead: refused', (await send(form(), { at: now + 120 })).status === 401);
    check('changed on the way: refused', (await send(form(), { raw: JSON.stringify(form()) })).status === 401);
    check('no signature: refused', (await fetch(ORIGIN + PATH, { method: 'POST', body: '{}' })).status === 401);
    check('the key opens nothing else', (await send(form(), { path: '/api/internal/superadmin/leads' })).status !== 200 && (await send(form(), { path: '/api/internal/website/other' })).status === 404);
    check('nothing was saved', (await mine()).length === 0);

    console.log('\n2. A request');
    const first = form(), saved = await send(first);
    check('saved', saved.status === 201 && saved.data.success, saved);
    check('our numbers are not handed out', saved.data.data === undefined);
    const [lead] = await mine();
    check('our modules, and the rest beside them', lead?.modules.join() === 'inventory,pos' && lead.alsoWants.join() === 'boutique,Marketing', lead);
    check('address, page and visitor are kept', lead?.address === first.address && lead?.source === 'request-access' && lead?.sourceIp === first.visitorIp, lead);
    check('the name in any language, the email in small letters', lead?.contactName === 'మీనా Rao' && lead?.email === `web-${S}@example.com`);
    check('the phone is marked as not confirmed', lead?.phoneVerified === false && lead?.status === 'NEW');
    check('it stands in Leads', (await leadService.list({ search: `Web ${S}` })).items[0]?.id === lead?.id);

    console.log('\n3. The same form again');
    check('again: the same answer', (await send(first)).status === 201);
    const twin = form({ companyName: `Web ${S} twin` }), five = await Promise.all(Array.from({ length: 5 }, () => send(twin)));
    check('five at the same moment: all answered', five.every(r => r.status === 201), five.map(r => r.status));
    check('one lead for each form', (await mine()).length === 2);
    const same = form({ companyName: `Web ${S} later`, visitorIp: first.visitorIp });
    check('the same person with a new form is a new lead', (await send(same)).status === 201 && (await mine()).length === 3);

    console.log('\n4. What has to be corrected');
    const bad = await send(form({ companyName: 'x', email: 'meena', phone: '98765 43210 or 98480 22338', contactName: undefined, message: 'x'.repeat(1001), address: 'x'.repeat(501) }));
    check('400 with every box by its name', bad.status === 400 && Object.keys(bad.data.errors).sort().join() === 'address,companyName,contactName,email,message,phone', bad.data);
    check('each in words a visitor can read', Object.values(bad.data.errors as Record<string, string>).every(t => /^[A-Z]/.test(t) && !/expected|received|invalid input|undefined/i.test(t)), bad.data.errors);
    check('a form without its number is refused', (await send(form({ requestId: undefined }))).data.errors?.requestId !== undefined);
    check('not a form at all', (await send('hello')).status === 400 && (await send(null)).status === 400 && (await send([])).status === 400);
    check('nothing of it was saved', (await mine()).length === 3);
    const bare = await send({ requestId: crypto.randomUUID(), companyName: `Web ${S} bare`, contactName: 'Asha', email: 'a@example.com', phone: '9876543210', visitorIp: 'somewhere', modules: 'pos', message: null });
    check('only what is needed is enough', bare.status === 201, bare);

    console.log('\n5. Too many from one visitor');
    const ip = `198.51.${n()}.${n()}`, max = Number(process.env.SIGNUP_RATE_LIMIT_MAX) || 5, codes: number[] = [];
    if (max <= 20) {
      const kept = form({ visitorIp: ip, companyName: `Web ${S} many` });
      for (let i = 0; i <= max; i++) codes.push((await send(i ? form({ visitorIp: ip, companyName: `Web ${S} many` }) : kept)).status);
      check(`the first ${max} are taken, the next is not`, codes.filter(c => c === 201).length === max && codes[max] === 429, codes);
      check('a form already saved is still answered', (await send(kept)).status === 201);
      check('another visitor is not shut out', (await send(form())).status === 201);
    } else console.log(`  --   the limit is ${max} here, not tried`);
  } finally { await prisma.signupLead.deleteMany({ where: { companyName: { startsWith: `Web ${S}` } } }); await prisma.$disconnect(); }
  console.log(`\n${passed} passed, ${failures.length} failed`); if (failures.length) { console.log(failures.join('\n')); process.exitCode = 1; }
}
void main();
