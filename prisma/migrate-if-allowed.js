/**
 * `npm run build` step: apply database migrations ONLY where that is meant to happen (3 Dec 2026, engineering audit C2).
 *
 * The build used to run `prisma migrate deploy` everywhere. On a developer's computer `backend/.env` points at the LIVE
 * database (the real local app on 4006 uses it on purpose), so building locally changed production. Now:
 *   - on Render (it sets RENDER=true for every service, build included) -> migrate, exactly as before;
 *   - ALLOW_MIGRATE=1                                                  -> migrate (a deliberate choice);
 *   - anywhere else                                                    -> skip, and say so.
 * To migrate a local database, run `npx prisma migrate deploy` with BOTH DATABASE_URL and DIRECT_URL set to it.
 */
const { execSync } = require('child_process');

const onRender = process.env.RENDER === 'true' || !!process.env.RENDER_SERVICE_ID;
const allowed = process.env.ALLOW_MIGRATE === '1';

if (!onRender && !allowed) {
  console.log('[migrate] Skipped: not on Render. Migrations run only on Render deploys (or with ALLOW_MIGRATE=1).');
  process.exit(0);
}
console.log(`[migrate] Running prisma migrate deploy (${onRender ? 'Render' : 'ALLOW_MIGRATE=1'}).`);
execSync('npx prisma migrate deploy', { stdio: 'inherit' });
