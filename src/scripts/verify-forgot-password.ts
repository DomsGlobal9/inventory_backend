/**
 * Forgot password (30 Dec 2026, services/password-reset): the link by email, choosing a new password, and every way a link
 * must be refused. This script is also the mailbox: the server under test is started with EMAIL_HOST=127.0.0.1,
 * EMAIL_PORT=MAIL_PORT, EMAIL_USE_TLS=false, so nothing leaves the machine. LOCAL ONLY, on throwaway shops:
 * VERIFY_API_URL, MAIL_PORT, WEBSITE_ORIGINS and RATE_LIMIT_MAX as on that server.
 */
import axios from 'axios';
import crypto from 'node:crypto';
import net from 'node:net';
import { decryptCredential } from '../lib/credentialEncryption';
import { prisma } from '../lib/prisma';
import { AuthService } from '../services/auth.service';
import { makeThrowawayShop } from './lib/throwaway-shop';

const BASE = process.env.VERIFY_API_URL || 'http://127.0.0.1:4036/api/v1';
const SITE = (process.env.WEBSITE_ORIGINS || 'http://127.0.0.1:4399').split(',')[0];
for (const k of ['DATABASE_URL', 'DIRECT_URL']) if (!/localhost:55433/.test(process.env[k] ?? '')) { console.error(`Refusing: ${k} is not the local database.`); process.exit(2); }
if (!/localhost|127\.0\.0\.1/.test(BASE)) { console.error('Refusing: VERIFY_API_URL is not a local server.'); process.exit(2); }

let passed = 0; const failures: string[] = [];
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (ok) { passed++; console.log(`  ok   ${name}`); } else { failures.push(name); console.log(`  FAIL ${name} :: ${JSON.stringify(detail)?.slice(0, 300)}`); }
};
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

/** The mailbox: just enough of a mail server to take what is sent. */
const mails: { to: string; raw: string }[] = [];
const mailbox = net.createServer(s => {
  let isData = false, buf = '', to = '';
  s.write('220 mailbox\r\n');
  s.on('error', () => {});
  s.on('data', d => {
    buf += d.toString('utf8');
    for (;;) {
      if (isData) {
        const end = buf.indexOf('\r\n.\r\n');
        if (end < 0) return;
        mails.push({ to, raw: buf.slice(0, end).replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) });
        buf = buf.slice(end + 5); isData = false; s.write('250 ok\r\n'); continue;
      }
      const nl = buf.indexOf('\r\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl); buf = buf.slice(nl + 2);
      if (/^EHLO/i.test(line)) s.write('250-mailbox\r\n250 AUTH PLAIN\r\n');
      else if (/^AUTH/i.test(line)) s.write('235 ok\r\n');
      else if (/^RCPT TO:<(.*?)>/i.test(line)) { to = RegExp.$1; s.write('250 ok\r\n'); }
      else if (/^DATA/i.test(line)) { isData = true; s.write('354 go\r\n'); }
      else if (/^QUIT/i.test(line)) s.end('221 bye\r\n');
      else s.write('250 ok\r\n');
    }
  });
});

const post = (path: string, data: any = {}, headers: Record<string, string> = {}) => axios.post(`${BASE}${path}`, data, { headers: { Origin: SITE, ...headers }, validateStatus: () => true, timeout: 30_000 });
const cookie = (r: any) => String((r.headers['set-cookie'] ?? []).find((c: string) => c.startsWith('token=')) ?? '').split(';')[0];
const session = (c: string) => axios.get(`${BASE}/auth/session`, { headers: { Cookie: c }, validateStatus: () => true }).then(r => r.status);
const secretsIn = (raw: string) => [...new Set([...raw.matchAll(/reset-password#([A-Za-z0-9_-]{43})/g)].map(m => m[1]))];
/** Asks for a link and waits for its email; null when none comes. */
async function ask(email: string, ms = 5000) {
  const before = mails.length;
  const r = await post('/auth/forgot-password', { email });
  for (let t = 0; t < ms && mails.length === before; t += 50) await wait(50);
  const mail = mails[before];
  return { r, mail, secrets: mail ? secretsIn(mail.raw) : [] };
}

async function main() {
  await new Promise<void>(r => mailbox.listen(Number(process.env.MAIL_PORT || 4025), '127.0.0.1', r));
  const [shop, other] = [await makeThrowawayShop('Forgot'), await makeThrowawayShop('ForgotTwo')];
  const S = Date.now().toString(36), at = (n: string) => `${n}-${S}@mailbox.local`;
  try {
    const old = `Old-${S}-pw`;
    const find = (role: string, clientId = shop.clientId) => prisma.user.findFirstOrThrow({ where: { clientId, roles: { some: { role: { name: role } } } } });
    const set = async (role: string, email: string, clientId = shop.clientId) => prisma.user.update({ where: { id: (await find(role, clientId)).id }, data: { email, password: await AuthService.hashPassword(old) } });
    const owner = await set('SUPER_ADMIN', at('owner')), sales = await set('SALES', at('sales')), stock = await set('WAREHOUSE', at('stock'));
    const login = (email: string, password: string, more = {}) => post('/auth/login', { email, password, ...more });

    console.log('\n1. Asking for a link');
    const a = await ask(at('Owner'));
    check('answered at once, and the email comes (whatever the capitals)', a.r.status === 200 && a.mail?.to === owner.email, a.r.data);
    check('one link, to the website, with the secret after the #', a.secrets.length === 1 && a.mail!.raw.includes(`${SITE}/reset-password#${a.secrets[0]}`));
    check('the subject names Inventory and CRM', /^Subject: ScaleEzy Inventory and CRM password/m.test(a.mail!.raw));
    check('the mail holds no password', !a.mail!.raw.includes(old));
    const row = await prisma.passwordReset.findFirstOrThrow({ where: { userId: owner.id } });
    check('only a hash of the secret is kept', row.id === crypto.createHash('sha256').update(a.secrets[0]).digest('hex') && !JSON.stringify(row).includes(a.secrets[0]));
    check('it ends after 30 minutes', Math.abs(row.expiresAt.getTime() - Date.now() - 30 * 60_000) < 15_000);
    const nobody = await ask(at('nobody'), 1200);
    check('an email nobody has: told so, and no email', nobody.r.status === 404 && nobody.r.data?.reason === 'no_login' && /No Inventory or CRM login/.test(nobody.r.data?.message) && !nobody.mail);
    for (const bad of [undefined, '', 'owner', 'a@b', { x: 1 }, 'x'.repeat(260) + '@a.co']) check(`not an email (${JSON.stringify(bad)?.slice(0, 16)}): asked to check it`, (await post('/auth/forgot-password', { email: bad })).status === 400);
    await prisma.user.update({ where: { id: stock.id }, data: { status: 'INACTIVE' as any } });
    const off = await ask(stock.email, 1200);
    check('a login that is switched off: told there is none, and no email', off.r.status === 404 && !off.mail);

    console.log('\n2. Choosing a new password');
    const fresh = `New ${S} pässword`;
    const [before, phone] = [cookie(await login(owner.email, old)), await login(owner.email, old, { device: { installId: crypto.randomUUID(), name: 'Test phone', platform: 'android' } })];
    check('signed in on a computer before', await session(before) === 200);
    for (const [bad, why] of [['short', 'too short'], ['          ', 'only spaces'], ['x'.repeat(80), 'too long'], [undefined, 'missing'], [12345678, 'not text']] as const) {
      check(`${why}: refused, and the link stays good`, (await post('/auth/reset-password', { token: a.secrets[0], password: bad })).status === 400);
    }
    const saved = await post('/auth/reset-password', { token: a.secrets[0], password: fresh });
    check('saved', saved.status === 200 && saved.data.success === true, saved.data);
    check('it does not sign anybody in', !cookie(saved));
    check('the old password no longer works', (await login(owner.email, old)).status === 401);
    const now = await login(owner.email, fresh);
    check('the new password works', now.status === 200 && now.data.success === true, now.data);
    check('the computer that was signed in is signed out', await session(before) === 401);
    const renewal = phone.data?.data?.pass?.renewalToken;
    check('the phone too', !!renewal && (await post('/auth/device/renew', { renewalToken: renewal })).status === 401, phone.data);
    check('the copy the shop owner sees is the new one', decryptCredential((await prisma.user.findUniqueOrThrow({ where: { id: owner.id } })).passwordEncrypted!) === fresh);
    await wait(300);
    check('the Security log says it', await prisma.auditLog.count({ where: { clientId: shop.clientId, entityId: owner.id, action: 'PASSWORD_RESET' } }) === 1);
    check('nobody else in the shop changed', (await login(sales.email, old)).status === 200);

    console.log('\n3. Links that must be refused');
    const gone = async (name: string, token: unknown) => { const r = await post('/auth/reset-password', { token, password: 'Another-pw-1' }); check(name, r.status === 410 && r.data.reason === 'link_ended', r.data); };
    await gone('used once already', a.secrets[0]);
    await gone('made up', crypto.randomBytes(32).toString('base64url'));
    await gone('the hash from the table', row.id);
    await gone('missing', undefined);
    await gone('not text', { $ne: '' });
    const late = await ask(sales.email);
    await prisma.passwordReset.updateMany({ where: { userId: sales.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await gone('older than 30 minutes', late.secrets[0]);
    const [one, two] = [await ask(sales.email), await ask(sales.email)];
    check('asked twice: two emails, and the second does not end the first', one.secrets.length === 1 && two.secrets.length === 1 && one.secrets[0] !== two.secrets[0]);
    check('the first still works', (await post('/auth/reset-password', { token: one.secrets[0], password: 'Sales-pw-12' })).status === 200);
    await gone('the second ends when the first was used', two.secrets[0]);
    check('a fourth email in half an hour is not sent, with the same answer', await ask(sales.email, 1200).then(x => x.r.status === 200 && !x.mail));
    const mk = async (userId: string) => { const secret = crypto.randomBytes(32).toString('base64url'); const u = await prisma.user.findUniqueOrThrow({ where: { id: userId } }); await prisma.passwordReset.create({ data: { id: crypto.createHash('sha256').update(secret).digest('hex'), userId, clientId: u.clientId, sessionVersion: u.sessionVersion, expiresAt: new Date(Date.now() + 60_000) } }); return secret; };
    const together = await mk(sales.id);
    const both = await Promise.all([1, 2, 3, 4].map(n => post('/auth/reset-password', { token: together, password: `Together-${n}-pw` })));
    check('used four times at the same moment: exactly one is saved', both.filter(r => r.status === 200).length === 1 && both.filter(r => r.status === 410).length === 3, both.map(r => r.status));
    const offLink = await mk(stock.id);
    await gone('the login was switched off after asking', offLink);
    const setByOwner = await mk(sales.id);
    const team = await post(`/team/members/${sales.id}/password`, { customPassword: 'Owner-set-1' }, { Cookie: cookie(now), Origin: process.env.FRONTEND_URL || 'http://localhost:5173' });
    check('the owner sets a password in Settings: works as before', team.status === 200 && (await login(sales.email, 'Owner-set-1')).status === 200, team.data);
    await gone('and that ends a link sent before', setByOwner);
    const mine = await post('/auth/me/password', { currentPassword: fresh, newPassword: 'Changed-by-me-1' }, { Cookie: cookie(now), Origin: process.env.FRONTEND_URL || 'http://localhost:5173' });
    check('the owner changes their own in Settings: works as before, still signed in here', mine.status === 200 && await session(cookie(mine)) === 200 && (await login(owner.email, 'Changed-by-me-1')).status === 200, mine.data);

    console.log('\n4. Locked out by wrong guesses');
    for (let i = 0; i < 8; i++) await login(owner.email, 'wrong');
    check('locked, even with the right password', (await login(owner.email, 'Changed-by-me-1')).status === 429);
    await post('/auth/reset-password', { token: await mk(owner.id), password: 'After-lock-12' });
    check('after a new password it opens at once', (await login(owner.email, 'After-lock-12')).status === 200);

    console.log('\n5. One email in two shops');
    const shared = at('shared');
    const [p1, p2] = [await set('SUPER_ADMIN', shared, other.clientId), await prisma.user.update({ where: { id: stock.id }, data: { email: shared, status: 'ACTIVE', password: await AuthService.hashPassword(old) } })];
    const s = await ask(shared, 5000);
    await wait(500);
    check('one email with a link for each shop', s.secrets.length === 2 && mails.filter(m => m.to === shared).length === 1, s.secrets.length);
    check('the first link changes one shop only', (await post('/auth/reset-password', { token: s.secrets[0], password: 'One-shop-12' })).status === 200 && (await login(shared, 'One-shop-12')).data.success === true && (await login(shared, old)).data.success === true);
    check('the second link still works for the other', (await post('/auth/reset-password', { token: s.secrets[1], password: 'Two-shop-12' })).status === 200 && (await login(shared, old)).status === 401);
    check('both logins changed', (await prisma.user.count({ where: { id: { in: [p1.id, p2.id] }, sessionVersion: { gt: 0 } } })) === 2);

    console.log('\n6. Who may ask');
    const allow = async (path: string, origin: string) => (await axios.options(`${BASE}${path}`, { headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' }, validateStatus: () => true })).headers['access-control-allow-origin'];
    for (const p of ['/auth/forgot-password', '/auth/reset-password']) check(`the website may call ${p}, a stranger's page may not`, await allow(p, SITE) === SITE && await allow(p, 'https://evil.example') !== 'https://evil.example');
    check('the website still may not touch anything else', await allow('/auth/me/password', SITE) !== SITE);
    check('a browser already signed in can use it from the website', (await post('/auth/forgot-password', { email: at('nobody') }, { Cookie: cookie(now) })).data?.reason === 'no_login');
  } finally {
    await prisma.passwordReset.deleteMany({ where: { clientId: { in: [shop.clientId, other.clientId] } } });
    await shop.remove(); await other.remove();
    mailbox.close();
  }
  console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `: ${failures.join('; ')}` : ''}`);
}
main().then(() => process.exit(failures.length ? 1 : 0), e => { console.error('STOPPED', e?.message || e); process.exit(1); });
