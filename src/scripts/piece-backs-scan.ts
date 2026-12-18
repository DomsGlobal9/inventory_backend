// LOCAL: run the back-in-stock scan now for one shop (or all), and print what it made or closed. The server does this
// every five minutes when background jobs are on.   npx tsx src/scripts/piece-backs-scan.ts [clientId]
import { prisma } from '../lib/prisma';
import { scanShop, scanAll } from '../services/piece-backs';
(async () => {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '')) { console.error('refusing: local database only'); process.exit(1); }
  const id = process.argv[2];
  console.log(JSON.stringify(id ? [await scanShop(id)] : await scanAll(), null, 1));
  await prisma.$disconnect();
})();
