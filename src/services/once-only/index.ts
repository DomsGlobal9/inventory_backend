/**
 * A change sent twice is made once (29 Dec 2026).
 *
 * On a phone the answer to a save is easily lost, and the app cannot tell "not saved" from "saved, but I did not hear". It
 * sends the same change again with the same Idempotency-Key and gets the first answer, without the change being made again.
 * A caller that sends no key (the website) is not touched.
 *
 * Whether a change was made is never guessed. If the server stopped half-way, or failed, a repeat is told so and the person
 * looks before saving again; a refusal (4xx) saved nothing, so its key is free again.
 */
import crypto from 'crypto';
import type { Prisma } from '@prisma/client';
import { NextFunction, Request, Response } from 'express';
import { decryptCredential, encryptCredential } from '../../lib/credentialEncryption';
import { prisma } from '../../lib/prisma';

const SAVING = 0, UNKNOWN = -1;
/** Longer than any ordinary save; after it the one saving is taken to have stopped. */
const SAVING_MS = 2 * 60_000;
const KEPT_MS = 2 * 24 * 3_600_000;
const LARGEST_ANSWER = 256 * 1024;
const CHANGES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const SAY = {
  key: 'The app sent this in a way we could not read. Update the app and try again.',
  reused: 'This was already used for a different change. Please try again.',
  saving: 'This is still being saved. Please wait a moment.',
  unknown: 'We could not confirm that this was saved. Check it before you save again.',
  saved: 'This was already saved.'
};
const no = (res: Response, status: number, reason: string, message: string) => res.status(status).json({ success: false, reason, message });

/** The change itself: the same key for another change is a mistake in the app, and must not get this one's answer. */
function fingerprintOf(req: Request): string {
  const body = req.is('multipart/form-data') ? 'files' : Buffer.isBuffer(req.body) ? req.body : JSON.stringify(req.body ?? null);
  return crypto.createHash('sha256').update(`${req.method} ${req.originalUrl}\n`).update(body).digest('hex');
}

export async function onceOnly(req: Request, res: Response, next: NextFunction) {
  const key = req.get('Idempotency-Key');
  const user = (req as any).user;
  if (key === undefined || !CHANGES.has(req.method) || !user?.id) return next();
  if (!/^[A-Za-z0-9._:-]{8,100}$/.test(key)) return no(res, 400, 'bad_key', SAY.key);

  try {
    const mine = { clientId: user.clientId as string, userId: user.id as string, key };
    const where = { clientId_userId_key: mine };
    const fingerprint = fingerprintOf(req);
    const { count } = await prisma.onceRequest.createMany({ data: [{ ...mine, fingerprint }], skipDuplicates: true });

    if (!count) {
      const seen = await prisma.onceRequest.findUnique({ where });
      res.set('Idempotent-Replay', 'true');
      if (!seen) { res.set('Retry-After', '1'); return no(res, 409, 'still_saving', SAY.saving); } // refused this very moment: its key is free again
      if (seen.fingerprint !== fingerprint) return no(res, 409, 'key_reused', SAY.reused);
      if (seen.status === SAVING && Date.now() - seen.createdAt.getTime() < SAVING_MS) { res.set('Retry-After', '2'); return no(res, 409, 'still_saving', SAY.saving); }
      if (seen.status === SAVING || seen.status === UNKNOWN) return no(res, 409, 'save_unknown', SAY.unknown);
      if (seen.status === 204) return res.status(204).end();
      if (seen.answer === null) return res.status(seen.status).json({ success: true, repeated: true, message: SAY.saved });
      return res.status(seen.status).type('application/json').send(decryptCredential(seen.answer));
    }

    // The answer is kept before it is sent: the other way round, the app could ask again before it is there.
    const keep = async (status: number, answer: string | null) => {
      if (status >= 400 && status < 500) await prisma.onceRequest.deleteMany({ where: mine });
      else await prisma.onceRequest.update({ where, data: status >= 500
        ? { status: UNKNOWN }
        : { status, answer: answer !== null && answer.length <= LARGEST_ANSWER ? encryptCredential(answer) : null } });
    };
    const failed = (err: any) => console.error('once-only: could not keep an answer', err?.message);

    const send = res.send.bind(res);
    let state: 'open' | 'keeping' | 'sent' = 'open';
    res.send = ((body?: any) => {
      if (state === 'sent') return send(body);
      if (state === 'keeping') return res;
      // Express turns an object into text and calls send again with it.
      if (body !== null && typeof body === 'object' && !Buffer.isBuffer(body)) return send(body);
      state = 'keeping';
      // `onceNoAnswer`: a route whose answer must not be kept, such as the name of a customer just erased.
      const json = !res.locals.onceNoAnswer && typeof body === 'string' && /json/.test(String(res.get('Content-Type') ?? ''));
      keep(res.statusCode, json ? body : null).catch(failed).finally(() => { state = 'sent'; send(body); });
      return res;
    }) as typeof res.send;
    // Answered without send: a file, or an empty 204.
    res.on('finish', () => { if (state === 'open') { state = 'sent'; keep(res.statusCode, null).catch(failed); } });
    next();
  } catch (err) { next(err); }
}

/**
 * A customer was erased, and a kept answer may name them. They are encrypted, so which ones cannot be searched: all of the
 * shop's lose their content. That each change was made stays known, so a repeat still changes nothing.
 */
export const forgetAnswers = (tx: Prisma.TransactionClient, clientId: string) =>
  tx.onceRequest.updateMany({ where: { clientId, answer: { not: null } }, data: { answer: null } });

/** Housekeeping. */
export const forgetOldRequests = async (now: Date) => (await prisma.onceRequest.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - KEPT_MS) } } })).count;
