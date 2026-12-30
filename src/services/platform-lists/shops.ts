import { prisma } from '../../lib/prisma';

/** What each of these shops calls itself in its Settings, else the name it joined with. */
export async function shopNames(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const clientId = { in: [...new Set(ids.filter((id): id is string => !!id))] };
  if (!clientId.in.length) return new Map();
  const [joined, settings] = await Promise.all([
    prisma.platformClient.findMany({ where: { clientId }, select: { clientId: true, name: true } }),
    prisma.clientSettings.findMany({ where: { clientId }, select: { clientId: true, businessName: true } })
  ]);
  const names = new Map(joined.map(c => [c.clientId, c.name.trim()]));
  for (const s of settings) if (s.businessName?.trim()) names.set(s.clientId, s.businessName.trim());
  return names;
}

/** The shops whose name has these letters in it. */
export async function shopsCalled(q: string): Promise<string[]> {
  if (!q) return [];
  const contains = { contains: q, mode: 'insensitive' as const };
  const [joined, settings] = await Promise.all([
    prisma.platformClient.findMany({ where: { name: contains }, select: { clientId: true } }),
    prisma.clientSettings.findMany({ where: { businessName: contains }, select: { clientId: true } })
  ]);
  return [...new Set([...joined, ...settings].map(c => c.clientId))];
}

export async function withShopNames<T extends { clientId?: string | null }>(rows: T[]): Promise<(T & { shopName: string | null })[]> {
  const names = await shopNames(rows.map(r => r.clientId));
  return rows.map(r => ({ ...r, shopName: (r.clientId && names.get(r.clientId)) || null }));
}
