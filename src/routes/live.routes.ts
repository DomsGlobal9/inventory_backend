import { Router, Request, Response } from 'express';
import { subscribe, liveStatus } from '../services/live';
import { newsForScreen, onTicketNews, type TicketNews } from '../services/live/support-chat';
import { seesAllTickets } from '../services/support-ticket.service';
import { whoIsStillHere } from '../middleware/auth.middleware';
import { adminStillHere } from '../middleware/platform-admin.middleware';

/**
 * GET /api/v1/live -- server-sent events for the signed-in person's shop (12 Nov 2026, PLAN-live.md).
 *
 * Each message is `data: {"topics":["orders","stock"]}`: something of that kind changed in this shop. The screen
 * reloads what it shows through the usual routes, with this person's permissions; nothing about the change itself
 * is sent. A comment every 20 s keeps proxies (Render's) from closing a quiet line, and `retry` tells the browser
 * to come back after 3 s if it does drop.
 *
 * Support messages are the exception (24 Dec 2026): `event: support` carries the message, so a chat keeps up with
 * the people typing. Because it carries text, the person is checked again before each one.
 */
const router = Router();
const HEARTBEAT_MS = 20_000;

function openLine(req: Request, res: Response) {
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders?.();
  const write = (text: string) => { if (!res.writableEnded) res.write(text); };
  const send = (event: string, data: unknown) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const stops: (() => void)[] = [];
  const beat = setInterval(() => write(`: ${Date.now()}\n\n`), HEARTBEAT_MS);
  const close = () => { clearInterval(beat); stops.splice(0).forEach(stop => stop()); };
  req.on('close', close);
  res.on('error', close);
  return {
    write, send,
    whenClosed: (stop: () => void) => { stops.push(stop); },
    end: () => { close(); res.end(); }
  };
}

/**
 * Sends ticket news down a line, in order. `allowed` answers 'yes', 'no' (not theirs to see) or 'gone' (signed out:
 * the line is closed). If it cannot be asked just now nothing is sent; the screen's own refresh brings it.
 */
function passTicketNews(line: ReturnType<typeof openLine>, wants: (news: TicketNews) => boolean, allowed: (news: TicketNews) => Promise<'yes' | 'no' | 'gone'>) {
  let queue: Promise<unknown> = Promise.resolve();
  line.whenClosed(onTicketNews(news => {
    if (!wants(news)) return;
    queue = queue.then(async () => {
      const answer = await allowed(news);
      if (answer === 'gone') line.end();
      else if (answer === 'yes') line.send('support', newsForScreen(news));
    }).catch(() => undefined);
  }));
}

router.get('/', (req: Request, res: Response) => {
  const clientId = ((req as any).clientId ?? (req as any).user?.clientId) as string | undefined;
  if (!clientId) return res.status(401).json({ success: false, message: 'Sign in first.' });

  const line = openLine(req, res);
  const stop = subscribe(clientId, topics => line.write(`data: ${JSON.stringify({ topics })}\n\n`));
  if (!stop) {
    line.send('busy', { message: 'Too many screens are open for this shop.' });
    return line.end();
  }
  line.whenClosed(stop);
  passTicketNews(line, news => news.ticket.clientId === clientId, async ({ ticket }) => {
    const user = await whoIsStillHere(req);
    if (!user || user.clientId !== clientId) return 'gone';
    return seesAllTickets(user) || ticket.createdByUserId === user.id ? 'yes' : 'no';
  });
  line.write('retry: 3000\n');
  // `support`: this server sends support messages down this line, so the chat need not keep asking.
  line.send('ready', { listening: liveStatus().listening, support: true });
});

/** GET /api/v1/admin/live -- the Platform Console's line: support news of every shop. */
export const consoleLive = (req: Request, res: Response) => {
  const line = openLine(req, res);
  passTicketNews(line, () => true, async () => (await adminStillHere(req)) ? 'yes' : 'gone');
  line.write('retry: 3000\n');
  line.send('ready', { support: true });
};

export default router;
