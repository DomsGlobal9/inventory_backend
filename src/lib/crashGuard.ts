/*
 * Nothing a user does may stop the server (owner, 1 Dec 2026: "whatever the user did, it shouldn't crash").
 *
 * 1. Express 4 does not catch a promise that an async route handler rejects. Without this, one route that throws
 *    outside its own try/catch became an "unhandled rejection", and since Node 15 that ends the whole process:
 *    every shop, the till and the shops' online orders down for the ~20s Render takes to start it again. Here
 *    every handler's returned promise is caught and handed to next(err), so the error handler answers THAT
 *    request with a plain message and every other request carries on. (The same idea as the express-async-errors
 *    package, in a dozen lines and no new dependency.)
 * 2. Anything that still escapes -- a timer, a background job, an event listener -- is written to the log and the
 *    server keeps running, instead of the process ending for everyone.
 *
 * Memory is the other way a process dies, and no handler can catch that: see lib/heavyWork.ts.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Layer = require('express/lib/router/layer');

let installed = false;

export function installCrashGuard(): void {
  if (installed) return;
  installed = true;

  const original = Layer.prototype.handle_request;
  Layer.prototype.handle_request = function guarded(this: any, req: any, res: any, next: (err?: unknown) => void) {
    const fn = this.handle;
    if (typeof fn !== 'function' || fn.length > 3) return original.call(this, req, res, next);   // error handlers: as before
    try {
      const out = fn(req, res, next);
      if (out && typeof out.then === 'function') {
        out.then(undefined, (err: unknown) => next(err ?? new Error('A request failed with no reason given.')));
      }
    } catch (err) {
      next(err);
    }
  };

  process.on('unhandledRejection', (reason) => {
    console.error('[guard] a promise failed with nobody waiting for it -- logged, server kept running:', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[guard] an error escaped -- logged, server kept running:', err);
  });
}
