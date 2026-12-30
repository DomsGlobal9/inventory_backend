import { Prisma } from '@prisma/client';
import { isIP } from 'net';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { contactFields, wantedApps } from '../../validations/lead.schema';

const MAX_ALSO = 10;
/** Everything asked for that is no app of ours: Boutique is another team's, and the website sells services too. */
const otherWishes = (modules: unknown, also: unknown): string[] => {
  const list = (v: unknown) => (Array.isArray(v) ? v : []).slice(0, 20).map(x => String(x).replace(/\s+/g, ' ').trim().slice(0, 60)).filter(Boolean);
  const boutique = list(modules).some(m => m.toLowerCase() === 'boutique') ? ['boutique'] : [];
  return [...new Set([...boutique, ...list(also).map(x => (x.toLowerCase() === 'boutique' ? 'boutique' : x))])].slice(0, MAX_ALSO);
};
const optionalText = (max: number, tooLong: string) => z.string().trim().max(max, tooLong).nullish().transform(v => v || null);

export const websiteLeadSchema = z.object({
  ...contactFields,
  message: contactFields.message.nullable(),
  requestId: z.string().uuid('This form has no valid number. Please open the page again.'),
  visitorIp: z.string().nullish().transform(v => (v && isIP(v) ? v : null)),
  userAgent: z.string().nullish().transform(v => v?.slice(0, 500) || null),
  address: optionalText(500, 'Address is too long'),
  source: z.string().nullish().transform(v => v?.trim().slice(0, 100) || null),
  modules: z.unknown().optional(),
  alsoWants: z.unknown().optional(),
}).transform(({ modules, alsoWants, ...rest }) => ({ ...rest, modules: wantedApps.parse(modules), alsoWants: otherWishes(modules, alsoWants) }));

export type WebsiteLead = z.output<typeof websiteLeadSchema>;

/** One sentence for each box the visitor has to correct, under the name the website sent. */
export function whatToCorrect(error: z.ZodError): Record<string, string> {
  const said: Record<string, string> = {};
  for (const issue of error.issues) {
    const field = String(issue.path[0] ?? 'form');
    said[field] ??= issue.code === 'invalid_type' ? 'Please fill this in' : issue.message;
  }
  return said;
}

export const isSaved = async (requestId: string) => (await prisma.signupLead.count({ where: { requestId } })) > 0;

/** Saves it once, however often the same form arrives. Nobody proved the phone with a code, and Leads says so. */
export async function saveWebsiteLead({ visitorIp, message, ...lead }: WebsiteLead): Promise<void> {
  try {
    await prisma.signupLead.create({ data: { ...lead, message: message || null, sourceIp: visitorIp, phoneVerified: false } });
  } catch (e) {
    // The same form a second time, at the same moment.
    if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
  }
}
