import { randomBytes } from 'node:crypto';
import { prisma } from '../../lib/prisma';
import { env } from '../../config/env';
import { badRequest, notFound } from '../../utils/httpError';
import { normalisePhone } from '../../lib/phone';
import { tryOnUsageService } from '../tryon';
import { shopperTryOnProductService } from '../shopper-tryon';
import { asksForNumber } from '../shopper-tryon/who.service';

/**
 * FITTING ROOM (28 Dec 2026): from "I like these" on the shop floor to "see them on me", and back.
 *
 * On CRM's Shop floor a customer picks pieces on the salesperson's screen. CRM asks here for a fitting room: one link
 * that opens those pieces together in Try-On on the customer's OWN phone (their photo is never taken on the shop's). What they try on
 * and like there comes back to the same room, and CRM shows it to the salesperson, who brings the pieces.
 *
 *   - One room per visit (CRM's `ref`). Asked again, the same link stays and its pieces change, so a QR already on the
 *     customer's phone keeps working, and what was tried or liked is kept.
 *   - The code is the only key: 80 random bits, for 12 hours. It opens these pieces and nothing else about the shop or
 *     the customer: never a name or number, and never a price the shop did not already show them.
 *   - The salesperson already has the customer's number: it is sent by CRM (a trusted server), so the customer is not
 *     asked to prove it again. With no number the shop's own rule stays: Try-On asks for it first.
 */
const LASTS_MS = 12 * 3_600_000;
export const ROOM_MAX = 10;               // Try-On's own list holds ten
const CODE = /^[A-HJ-NP-Z2-9]{16}$/;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I: 32 letters, so a byte maps evenly
const newCode = () => [...randomBytes(16)].map(b => ALPHABET[b % 32]).join('');

type Why = 'NOT_FOUND' | 'NOT_ON_SALE' | 'NO_PHOTO';

/** Whether this shop can offer Try-On now, and why not: CRM shows the words to the salesperson only when it is USED_UP. */
export async function available(clientId: string): Promise<{ available: boolean; reason: 'NOT_SET_UP' | 'USED_UP' | null; message: string | null }> {
  if (!env.SHOPPER_TRYON_GATEWAY_URL || !env.SHOPPER_TRYON_APP_URL) return { available: false, reason: 'NOT_SET_UP', message: 'Try-On is not set up yet. Please contact ScaleEzy.' };
  const usage = await tryOnUsageService.summary(clientId, undefined, 'SHOPPER_TRYON');
  if (usage.switchedOff) return { available: false, reason: 'NOT_SET_UP', message: 'Try-On is switched off for this shop. Please contact ScaleEzy.' };
  if (usage.overLimit) return { available: false, reason: 'USED_UP', message: 'This month\'s try-ons are used up. Ask ScaleEzy to raise the limit.' };
  return { available: true, reason: null, message: null };
}

const linkOf = (clientId: string, code: string) =>
  `${env.SHOPPER_TRYON_APP_URL!.replace(/\/+$/, '')}/try/${encodeURIComponent(clientId)}/list?room=${code}`;

/** Make (or change) the fitting room of one visit. */
export async function open(clientId: string, body: any, now = new Date()) {
  const ref = typeof body?.ref === 'string' ? body.ref.trim() : '';
  if (!ref || ref.length > 100) throw badRequest('Say which visit this is for (ref).');
  if (!Array.isArray(body?.variantIds) || !body.variantIds.every((v: unknown) => typeof v === 'string')) throw badRequest('Say which pieces to try on (variantIds).');
  const ids: string[] = [...new Set<string>(body.variantIds.map((v: string) => v.trim()).filter(Boolean))];
  if (!ids.length) throw badRequest('Choose at least one piece to try on.');
  if (ids.length > ROOM_MAX) throw badRequest(`Up to ${ROOM_MAX} pieces can be tried on at a time. Take a few off first.`);
  let phone: string | null = null;
  if (body.customerPhone != null && body.customerPhone !== '') {
    const n = normalisePhone(body.customerPhone);
    if (!n.ok) throw badRequest(n.reason);
    phone = n.value;
  }
  const can = await available(clientId);
  if (!can.available) throw Object.assign(new Error(can.message!), { statusCode: 409 });

  const variants = await prisma.productVariant.findMany({
    where: { clientId, id: { in: ids } },
    select: { id: true, productId: true, variantCode: true, product: { select: { productCode: true, status: true, trashedAt: true, sellInShop: true } } }
  });
  const byId = new Map(variants.map(v => [v.id, v]));
  const leftOut: { variantId: string; why: Why }[] = [];
  const fits: { variantId: string; productId: string }[] = [];
  for (const id of ids) {
    const v = byId.get(id);
    if (!v) { leftOut.push({ variantId: id, why: 'NOT_FOUND' }); continue; }
    if (v.product.status !== 'ACTIVE' || v.product.trashedAt || !v.product.sellInShop) { leftOut.push({ variantId: id, why: 'NOT_ON_SALE' }); continue; }
    // The same answer the try-on itself will give, asked now and not after the customer has taken a photo.
    const garment = await shopperTryOnProductService.resolve(clientId, v.product.productCode, v.variantCode);
    if (!garment) { leftOut.push({ variantId: id, why: 'NO_PHOTO' }); continue; }
    fits.push({ variantId: id, productId: v.productId });
  }
  if (!fits.length) throw badRequest('These pieces cannot be tried on: they have no photo yet.');

  const expiresAt = new Date(now.getTime() + LASTS_MS);
  const save = () => prisma.$transaction(async tx => {
    const r = await tx.fittingRoom.upsert({
      where: { clientId_ref: { clientId, ref } },
      create: { code: newCode(), clientId, ref, phone, expiresAt },
      update: { phone, expiresAt }
    });
    await tx.fittingRoomPiece.deleteMany({ where: { roomCode: r.code, variantId: { notIn: fits.map(f => f.variantId) } } });
    for (const [position, f] of fits.entries()) {
      await tx.fittingRoomPiece.upsert({
        where: { roomCode_variantId: { roomCode: r.code, variantId: f.variantId } },
        create: { roomCode: r.code, ...f, position }, update: { position }
      });
    }
    return r;
  });
  // Two taps at once both make the visit's first room: one wins, the other then finds it there.
  const room = await save().catch(e => { if ((e as { code?: string })?.code === 'P2002') return save(); throw e; });
  return { ...(await state(clientId, room.code, now)), link: linkOf(clientId, room.code), leftOut };
}

const find = async (clientId: string, code: unknown) => typeof code === 'string' && CODE.test(code)
  ? prisma.fittingRoom.findFirst({ where: { code, clientId }, include: { pieces: { orderBy: { position: 'asc' } } } })
  : null;

/** For the salesperson's screen: opened yet, and what was tried on and liked. */
export async function state(clientId: string, code: unknown, now = new Date()) {
  const room = await find(clientId, code);
  if (!room) throw notFound('That fitting room was not found.');
  return {
    code: room.code, expiresAt: room.expiresAt.toISOString(), ended: room.expiresAt <= now, openedAt: room.openedAt?.toISOString() ?? null,
    pieces: room.pieces.map(p => ({ variantId: p.variantId, productId: p.productId, triedAt: p.triedAt?.toISOString() ?? null, likedAt: p.likedAt?.toISOString() ?? null }))
  };
}

export type LiveRoom = { code: string; phone: string | null };

/** The room a page says it is in, when it is real and has not ended. Anything else is simply no room. */
export async function live(clientId: string, code: unknown, now = new Date()): Promise<LiveRoom | null> {
  if (typeof code !== 'string' || !CODE.test(code)) return null;
  return prisma.fittingRoom.findFirst({ where: { code, clientId, expiresAt: { gt: now } }, select: { code: true, phone: true } });
}

/**
 * The pieces, for the customer's phone. One per garment and colour: size M and size L of one saree are the same picture,
 * and trying it on (or liking it) counts for both. No name, number, price or stock.
 */
export async function forShopper(clientId: string, code: unknown, now = new Date()) {
  const room = await live(clientId, code, now);
  if (!room) return null;
  const rows = await prisma.fittingRoomPiece.findMany({ where: { roomCode: room.code }, orderBy: { position: 'asc' } });
  const variants = await prisma.productVariant.findMany({ where: { clientId, id: { in: rows.map(r => r.variantId) } }, select: { id: true, variantCode: true, product: { select: { productCode: true } } } });
  const byId = new Map(variants.map(v => [v.id, v]));
  const seen = new Set<string>();
  const pieces: { productCode: string; variantCode: string; title: string; colourName: string | null; imageUrl: string; liked: boolean }[] = [];
  for (const r of rows) {
    const v = byId.get(r.variantId);
    const g = v && await shopperTryOnProductService.resolve(clientId, v.product.productCode, v.variantCode);
    if (!v || !g) continue; // deleted or taken off sale since
    const same = `${r.productId}|${g.colourName ?? v.variantCode}`;
    if (seen.has(same)) continue;
    seen.add(same);
    pieces.push({ productCode: g.productCode, variantCode: v.variantCode, title: g.title, colourName: g.colourName ?? null, imageUrl: g.imageUrl, liked: !!r.likedAt });
  }
  await prisma.fittingRoom.updateMany({ where: { code: room.code, openedAt: null }, data: { openedAt: now } });
  return { room: room.code, pieces, needsNumber: room.phone ? false : await asksForNumber(clientId) };
}

/** The rows of a room that are this garment in this colour, in any size. */
async function rowsOf(clientId: string, room: LiveRoom, productCode: string, variantCode: unknown) {
  const variants = await prisma.productVariant.findMany({ where: { clientId, product: { clientId, productCode } }, select: { id: true, variantCode: true, colorName: true } });
  const chosen = variants.find(v => v.variantCode === variantCode);
  if (variantCode && !chosen) return [];
  return (chosen ? variants.filter(v => (chosen.colorName ? v.colorName === chosen.colorName : v.id === chosen.id)) : variants).map(v => v.id);
}

/** Whether this garment is one of the room's: only those may use the room to skip the number step. */
export async function holds(clientId: string, room: LiveRoom, productCode: string, variantCode: unknown) {
  const ids = await rowsOf(clientId, room, productCode, variantCode);
  return ids.length > 0 && (await prisma.fittingRoomPiece.count({ where: { roomCode: room.code, variantId: { in: ids } } })) > 0;
}

export async function tried(clientId: string, room: LiveRoom, productCode: string, variantCode: unknown, now = new Date()) {
  const { count } = await prisma.fittingRoomPiece.updateMany({ where: { roomCode: room.code, variantId: { in: await rowsOf(clientId, room, productCode, variantCode) } }, data: { triedAt: now } });
  return count > 0;
}

export async function liked(clientId: string, room: LiveRoom, productCode: string, variantCode: unknown, on: boolean, now = new Date()) {
  const { count } = await prisma.fittingRoomPiece.updateMany({ where: { roomCode: room.code, variantId: { in: await rowsOf(clientId, room, productCode, variantCode) } }, data: { likedAt: on ? now : null } });
  return count > 0;
}

/**
 * A room has a heart per colour; the customer has one per garment. With the red still loved, taking the heart off the
 * green must not take the garment off their page: this is the colour that is still loved, or null.
 */
export async function otherColourLiked(clientId: string, room: LiveRoom, productCode: string) {
  const mine = await prisma.productVariant.findMany({ where: { clientId, product: { clientId, productCode } }, select: { id: true, variantCode: true } });
  const row = await prisma.fittingRoomPiece.findFirst({ where: { roomCode: room.code, variantId: { in: mine.map(v => v.id) }, likedAt: { not: null } }, orderBy: { likedAt: 'desc' }, select: { variantId: true } });
  return mine.find(v => v.id === row?.variantId)?.variantCode ?? null;
}

/** Rooms nobody can open any more (kept 7 days, so an open visit can still be read). Called by housekeeping. */
export async function forgetOldRooms(now = new Date()) {
  const { count } = await prisma.fittingRoom.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 7 * 86_400_000) } } });
  return count;
}
