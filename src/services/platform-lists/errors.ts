import { prisma } from '../../lib/prisma';
import { metaOf, skipOf, type PageAsk } from './page';
import { shopsCalled, withShopNames } from './shops';

const DAYS = 90, MOST_KINDS = 5000, EXAMPLES = 6;

/** The one line that says what went wrong: a database or loading error in plain words, else the error's own last line. */
export function headline(message: string): string {
  const m = message.trim();
  if (/can't reach database|connection pool|server has closed the connection/i.test(m)) return 'The database could not be reached';
  if (/dynamically imported module|loading (css )?chunk|preload css/i.test(m)) return 'A page did not load, usually just after an update';
  if (/statement timeout|transaction already closed|unable to start a transaction/i.test(m)) return 'The database took too long to answer';
  const lines = m.split(/\n+/).map(l => l.trim()).filter(Boolean);
  const said = lines[/^invalid .*invocation/i.test(lines[0] ?? '') ? lines.length - 1 : 0];
  return said?.replace(/ Available options are marked.*$/i, '') || 'An error with no message';
}

type Kind = { clientId: string | null; source: string; title: string; times: number; last: Date; messages: string[] };

/** The same thing going wrong ten times is one line with its count, newest first. */
export async function errorsPage(ask: PageAsk) {
  const since = new Date(Date.now() - DAYS * 86_400_000);
  const [found, shops] = await Promise.all([
    prisma.$queryRaw<{ client_id: string | null; source: string; message: string; times: number; last: Date }[]>`
      SELECT client_id, source, message, COUNT(*)::int AS times, MAX(created_at) AS last
        FROM client_error_logs WHERE created_at >= ${since}
       GROUP BY client_id, source, message ORDER BY last DESC LIMIT ${MOST_KINDS}`,
    shopsCalled(ask.q)
  ]);
  const kinds = new Map<string, Kind>();
  for (const f of found) {
    const title = headline(f.message), key = JSON.stringify([f.client_id, f.source, title]);
    const kind = kinds.get(key);
    if (kind) { kind.times += f.times; kind.messages.push(f.message); }
    else kinds.set(key, { clientId: f.client_id, source: f.source, title, times: f.times, last: f.last, messages: [f.message] });
  }
  const q = ask.q.toLowerCase(), named = new Set(shops);
  const all = [...kinds.values()].filter(k => !q || k.title.toLowerCase().includes(q) || k.clientId?.toLowerCase().includes(q) || (!!k.clientId && named.has(k.clientId)));
  const counts = { all: all.length, BACKEND: all.filter(k => k.source === 'BACKEND').length, FRONTEND: all.filter(k => k.source === 'FRONTEND').length };
  const list = ask.show === 'all' ? all : all.filter(k => k.source === ask.show);
  const meta = metaOf(ask, list.length, counts);
  const page = list.slice(skipOf(meta), skipOf(meta) + meta.pageSize);

  // The newest few of each kind on this page, in one question.
  const messages = page.flatMap(k => k.messages);
  const examples = messages.length ? await prisma.$queryRaw<{ id: string; client_id: string | null; source: string; message: string; stack: string | null; route: string | null; status_code: number | null; user_email: string | null; created_at: Date }[]>`
    SELECT id, client_id, source, message, stack, route, status_code, user_email, created_at FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY client_id, source, message ORDER BY created_at DESC) AS place
        FROM client_error_logs WHERE created_at >= ${since} AND message = ANY(${messages})) newest
     WHERE place <= ${EXAMPLES} ORDER BY created_at DESC` : [];
  const rows = page.map(({ messages: said, ...k }) => ({
    ...k,
    examples: examples.filter(e => e.client_id === k.clientId && e.source === k.source && said.includes(e.message)).slice(0, EXAMPLES)
      .map(e => ({ id: e.id, message: e.message, stack: e.stack, route: e.route, statusCode: e.status_code, userEmail: e.user_email, createdAt: e.created_at }))
  }));
  return { rows: await withShopNames(rows), meta };
}
