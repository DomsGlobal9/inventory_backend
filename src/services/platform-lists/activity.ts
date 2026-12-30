import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { ACTION_LABELS, ADMIN_ACTION_LABELS, AUDIT_NOISE, describeAdminAction, describeActivity } from '../audit-feed.service';
import { SECURITY_ONLY } from '../security-log';
import { metaOf, skipOf, type PageAsk } from './page';
import { shopsCalled, withShopNames } from './shops';

const like = (q: string) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;
const codesSaying = (labels: Record<string, string>, q: string) => Object.entries(labels).filter(([, words]) => words.toLowerCase().includes(q)).map(([code]) => code);

/** Which rows of each of the three tables belong on this list; null leaves a table out. */
async function wheres(ask: PageAsk) {
  const q = ask.q.toLowerCase(), text = like(q);
  const shops = await shopsCalled(q);
  const inShops = (column: Prisma.Sql) => (shops.length ? Prisma.sql`OR ${column} IN (${Prisma.join(shops)})` : Prisma.empty);
  const said = codesSaying(ACTION_LABELS, q), adminSaid = codesSaying(ADMIN_ACTION_LABELS, q);
  const quiet = Prisma.join([...AUDIT_NOISE, ...SECURITY_ONLY].map(([entity, action]) => `${entity}:${action}`));
  const ours = ask.show !== 'shops', theirs = ask.show !== 'ours', passwords = ask.show === 'passwords';
  return {
    visits: ours && !passwords ? Prisma.sql`SELECT 'visit' AS kind, s.id, s.started_at AS at FROM platform_admin_sessions s JOIN platform_admins p ON p.id = s.platform_admin_id
      WHERE ${q ? Prisma.sql`(LOWER(p.name) LIKE ${text} OR LOWER(p.email) LIKE ${text} OR LOWER(s.client_id) LIKE ${text} ${inShops(Prisma.sql`s.client_id`)})` : Prisma.sql`TRUE`}` : null,
    changes: theirs ? Prisma.sql`SELECT 'change' AS kind, a.id, a.created_at AS at FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
      WHERE (a.entity_type || ':' || a.action) NOT IN (${quiet}) ${passwords ? Prisma.sql`AND a.action LIKE '%PASSWORD%'` : Prisma.empty}
      ${q ? Prisma.sql`AND (LOWER(u.name) LIKE ${text} OR LOWER(a.client_id) LIKE ${text} ${inShops(Prisma.sql`a.client_id`)}
        ${said.length ? Prisma.sql`OR (a.entity_type || ':' || a.action) IN (${Prisma.join(said)})` : Prisma.empty})` : Prisma.empty}` : null,
    ours: ours ? Prisma.sql`SELECT 'ours' AS kind, c.id, c.created_at AS at FROM platform_admin_actions c
      WHERE ${passwords ? Prisma.sql`c.action LIKE '%PASSWORD%'` : Prisma.sql`TRUE`}
      ${q ? Prisma.sql`AND (LOWER(c.admin_name) LIKE ${text} OR LOWER(c.target_label) LIKE ${text} OR LOWER(c.target_id) LIKE ${text} ${inShops(Prisma.sql`c.target_id`)}
        ${adminSaid.length ? Prisma.sql`OR c.action IN (${Prisma.join(adminSaid)})` : Prisma.empty})` : Prisma.empty}` : null
  };
}

/** Who changed what: our own team and every shop's people, newest first. Three tables, cut in the database by time. */
export async function activityPage(ask: PageAsk) {
  const parts = Object.values(await wheres(ask)).filter((p): p is Prisma.Sql => !!p);
  const feed = Prisma.join(parts, ' UNION ALL ');
  const [counted] = await prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM (${feed}) feed`;
  const meta = metaOf(ask, counted?.n ?? 0);
  const page = await prisma.$queryRaw<{ kind: 'visit' | 'change' | 'ours'; id: string }[]>`SELECT kind, id FROM (${feed}) feed ORDER BY at DESC, id LIMIT ${meta.pageSize} OFFSET ${skipOf(meta)}`;
  const ids = (kind: string) => ({ id: { in: page.filter(p => p.kind === kind).map(p => p.id) } });
  const [visits, changes, actions] = await Promise.all([
    prisma.platformAdminSession.findMany({ where: ids('visit'), include: { platformAdmin: { select: { name: true } } } }),
    prisma.auditLog.findMany({ where: ids('change'), select: { id: true, clientId: true, userId: true, action: true, entityType: true, createdAt: true } }),
    prisma.platformAdminAction.findMany({ where: ids('ours') })
  ]);
  const people = new Map((await prisma.user.findMany({ where: { id: { in: changes.map(c => c.userId).filter((id): id is string => !!id) } }, select: { id: true, name: true } })).map(u => [u.id, u.name]));
  const rows = new Map<string, { id: string; type: string; title: string; clientId: string; actorName: string; timestamp: Date; endedAt?: Date | null; action?: string }>();
  for (const v of visits) rows.set(v.id, { id: v.id, type: 'ADMIN_SESSION', title: '', clientId: v.clientId, actorName: v.platformAdmin.name, timestamp: v.startedAt, endedAt: v.endedAt });
  for (const c of changes) {
    const actorName = (c.userId && people.get(c.userId)) || 'A user';
    rows.set(c.id, { id: c.id, type: 'USER_ACTIVITY', title: describeActivity(actorName, c.entityType, c.action), clientId: c.clientId, actorName, timestamp: c.createdAt, action: c.action });
  }
  for (const a of actions) rows.set(a.id, { id: a.id, type: 'ADMIN_ACTION', title: describeAdminAction(a), clientId: a.targetType === 'CLIENT' ? a.targetId ?? '' : '', actorName: a.adminName, timestamp: a.createdAt, action: a.action });
  return { rows: await withShopNames(page.flatMap(p => rows.get(p.id) ?? [])), meta };
}
