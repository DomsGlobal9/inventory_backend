/**
 * Support chat at chat speed (24 Dec 2026).
 *
 * Screens used to ask "anything new?" every 3 seconds (the Console's list every 25). Now a message is handed to
 * the open screens the moment it is saved, with its text, so nobody has to ask for it. Unlike the other live
 * topics this carries content, so each line checks who is listening before every message (routes/live.routes).
 *
 * Screens on this server are told directly. Another server (two run for a minute during a deploy) hears ids on the
 * database channel and reads the message itself: a notification may not exceed 8000 bytes, and a message may.
 */
import crypto from 'node:crypto';
import type { SupportTicket, SupportTicketMessage } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { onSignal, sendSignal } from './index';

export type TicketNews = {
  ticket: Pick<SupportTicket, 'id' | 'clientId' | 'createdByUserId' | 'status' | 'updatedAt'>;
  message?: SupportTicketMessage;
};
type Listener = (news: TicketNews) => void;

const SIGNAL = 'support';
const THIS_SERVER = crypto.randomUUID();
const listeners = new Set<Listener>();

function deliver(news: TicketNews) {
  for (const l of listeners) { try { l(news); } catch { /* one screen's broken line never stops the others */ } }
}

/** Hear every ticket's news; the caller decides who may see it. Returns the way to stop. */
export function onTicketNews(fn: Listener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Call after the change is saved. Never throws and never makes the sender wait. */
export function tellTicketNews(news: TicketNews) {
  deliver(news);
  sendSignal(news.ticket.clientId, SIGNAL, { ticket: news.ticket.id, message: news.message?.id, from: THIS_SERVER })
    .catch(err => console.warn('[support-chat] other servers were not told:', err?.message));
}

/** What a screen is sent. */
export const newsForScreen = ({ ticket, message }: TicketNews) =>
  ({ ticketId: ticket.id, status: ticket.status, updatedAt: ticket.updatedAt, ...(message ? { message } : {}) });

onSignal(SIGNAL, (_clientId, about) => {
  if (about.from === THIS_SERVER || typeof about.ticket !== 'string') return;
  void (async () => {
    const [ticket, message] = await Promise.all([
      prisma.supportTicket.findUnique({ where: { id: about.ticket } }),
      about.message ? prisma.supportTicketMessage.findUnique({ where: { id: about.message } }) : null
    ]);
    if (ticket) deliver({ ticket, message: message ?? undefined });
  })().catch(() => { /* the screens' own slow refresh picks it up */ });
});
