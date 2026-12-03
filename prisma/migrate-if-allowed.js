/**
 * `npm run build` step: apply database migrations ONLY where that is meant to happen (3 Dec 2026, engineering audit C2).
 *
 * The build used to run `prisma migrate deploy` everywhere. On a developer's computer `backend/.env` points at the LIVE
 * database (the real local app on 4006 uses it on purpose), so building locally changed production. Now:
 *   - on Render (RENDER=true, or a Linux build machine)             -> migrate, exactly as before;
 *   - ALLOW_MIGRATE=1                                                  -> migrate (a deliberate choice);
 *   - anywhere else                                                    -> skip, and say so.
 * To migrate a local database, run `npx prisma migrate deploy` with BOTH DATABASE_URL and DIRECT_URL set to it.
 */
const { execSync } = require('child_process');

// Render builds on Linux and sets RENDER=true; developer computers here are Windows/macOS. Either signal means "the
// server", so a Render build always migrates even if its build step does not see RENDER.
const onRender = process.env.RENDER === 'true' || !!process.env.RENDER_SERVICE_ID || process.platform === 'linux';
const allowed = process.env.ALLOW_MIGRATE === '1';

if (!onRender && !allowed) {
  console.log('[migrate] Skipped: not on Render. Migrations run only on Render deploys (or with ALLOW_MIGRATE=1).');
  process.exit(0);
}
console.log(`[migrate] Running prisma migrate deploy (${onRender ? 'Render' : 'ALLOW_MIGRATE=1'}).`);
execSync('npx prisma migrate deploy', { stdio: 'inherit' });
