#!/usr/bin/env node
// Render's build command for Inventory runs `npx prisma generate`. The forwarder has no database, so this does nothing.
console.log('No database here: "prisma ' + process.argv.slice(2).join(' ') + '" does nothing in the forwarder.');
