import type { Request } from 'express';

/**
 * Requests that came through the Super Admin door (routes/super-admin-door.routes.ts) with a good signature. A set kept
 * by this server and not a header or a property of the request: nothing a caller sends can put itself in it.
 */
const proven = new WeakSet<Request>();
export const markProven = (req: Request) => { proven.add(req); };
export const isProven = (req: Request) => proven.has(req);
