import { LeadStatus, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { normalisePhone } from '../lib/phone';
import { makeClient, readOnboardingForm } from './onboarding';
import { signupVerify, SignupVerifyError } from './signup-verify';

/** Leads whose shop is being made this moment. */
const converting = new Set<string>();

/**
 * Signup enquiries from the public marketing form.
 *
 * The deliberate constraint here is that submitting the form provisions NOTHING -- no
 * client, no workspace, no login, no roles. It writes one row. Everything that creates a
 * tenant stays behind the platform admin's authentication and happens at convert() time,
 * which is what stops an unauthenticated endpoint being usable to spawn workspaces.
 */
export class LeadService {
  async create(data: {
    companyName: string;
    contactName: string;
    email: string;
    phone: string;
    message?: string;
    modules?: string[];
    sells?: string | null;
    sourceIp?: string;
    userAgent?: string;
  }) {
    /*
     * THE NUMBER HAS TO BE PROVED -- but only while we are able to ask.
     *
     * The form took a phone and never checked it, so an enquiry could carry anything and whoever
     * rang it found out the hard way. A code now goes to it on WhatsApp from ScaleEzy's own number.
     *
     * The condition is the careful part. Refusing every unproved number would mean that the day
     * ScaleEzy's WhatsApp drops the signup form turns away every real customer who tries. So the
     * gate is only closed while a code could actually have been sent; when it could not, the
     * enquiry is taken and written down as unproved, and the console shows which is which rather
     * than pretending they are the same.
     *
     * TWO DIFFERENT QUESTIONS, and they were tangled together at first.
     *
     * Whether this number IS proved is a fact about the number, and it is read every time. Whether
     * we COULD have asked is a fact about ScaleEzy's WhatsApp this minute, and it decides only
     * whether an unproved enquiry is refused.
     *
     * Reading the first through the second -- which is what "proved = couldAsk ? isVerified()"
     * did -- meant somebody who proved their number and then took a minute over the rest of the
     * form had their enquiry filed as unproved if the link dropped in between. The proof was real;
     * only our ability to have asked for it had gone.
     */
    const proved = await signupVerify.isVerified(data.phone).catch(() => false);
    const couldAsk = proved ? false : await signupVerify.mustProve().catch(() => false);
    if (couldAsk && !proved) {
      throw new SignupVerifyError('Confirm your phone number first -- we have sent you a code on WhatsApp.');
    }

    const lead = await prisma.signupLead.create({
      data: {
        companyName: data.companyName.trim(),
        contactName: data.contactName.trim(),
        email: data.email.trim().toLowerCase(),
        phone: data.phone.trim(),
        phoneVerified: proved,
        message: data.message?.trim() || null,
        modules: data.modules ?? [],
        sells: data.sells ?? null,
        sourceIp: data.sourceIp || null,
        userAgent: data.userAgent?.slice(0, 500) || null
      }
    });

    // The caller is anonymous, so it is told only that the enquiry landed. Returning the
    // row would hand a stranger our ids and let them enumerate what we hold.
    return { id: lead.id };
  }

  async list(params: { status?: LeadStatus; search?: string; page?: number; limit?: number }) {
    const page = Math.max(1, params.page || 1);
    const limit = Math.min(100, Math.max(1, params.limit || 25));

    const where: Prisma.SignupLeadWhereInput = {};
    if (params.status) where.status = params.status;
    if (params.search?.trim()) {
      const q = params.search.trim();
      where.OR = [
        { companyName: { contains: q, mode: 'insensitive' } },
        { contactName: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q } }
      ];
    }

    const [items, total, counts] = await Promise.all([
      prisma.signupLead.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit
      }),
      prisma.signupLead.count({ where }),
      // Board counts are over ALL leads, not the current filter -- they are the thing you
      // use to pick a filter, so narrowing them by the active one makes them useless.
      prisma.signupLead.groupBy({ by: ['status'], _count: { id: true } })
    ]);

    return {
      items,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
        countsByStatus: Object.fromEntries(counts.map(c => [c.status, c._count.id]))
      }
    };
  }

  async update(id: string, data: { status?: LeadStatus; notes?: string }) {
    const lead = await prisma.signupLead.findUnique({ where: { id } });
    if (!lead) throw Object.assign(new Error('Lead not found'), { statusCode: 404 });

    // CONVERTED is set by convert() alongside the workspace it produced. Allowing it to be
    // set by hand would claim a workspace exists with no convertedClientId to point at.
    if (data.status === LeadStatus.CONVERTED) {
      throw Object.assign(
        new Error('Use the convert action to onboard this lead -- it creates the workspace and credentials.'),
        { statusCode: 400 }
      );
    }

    return prisma.signupLead.update({
      where: { id },
      data: {
        ...(data.status ? { status: data.status } : {}),
        ...(data.notes !== undefined ? { notes: data.notes.trim() || null } : {})
      }
    });
  }

  /**
   * Accepts the lead and runs the ordinary onboarding, returning the same credential payload
   * the Onboarding screen produces. Guarded against double-conversion, which would otherwise
   * create a second workspace and orphan the first.
   */
  async convert(id: string, overrides: { companyName?: string; adminName?: string; adminEmail?: string; phone?: string; modules?: string[]; sells?: string | null } = {}, admin?: { id?: string; name?: string }) {
    // Two presses at once (two tabs, two people) would each pass the check below and make two shops.
    if (converting.has(id)) throw Object.assign(new Error('This shop is being made right now. Refresh in a moment to see it.'), { statusCode: 409 });
    converting.add(id);
    try { return await this.makeShop(id, overrides, admin); } finally { converting.delete(id); }
  }

  private async makeShop(id: string, overrides: Parameters<LeadService['convert']>[1] = {}, admin?: { id?: string; name?: string }) {
    const lead = await prisma.signupLead.findUnique({ where: { id } });
    if (!lead) throw Object.assign(new Error('Lead not found'), { statusCode: 404 });
    if (lead.status === LeadStatus.CONVERTED) {
      throw Object.assign(
        new Error(`This lead was already converted to workspace "${lead.convertedClientId}".`),
        { statusCode: 409 }
      );
    }

    // The number they gave -- and, since the form started asking for a code, proved. Overridable like the rest, because
    // whoever converts the lead may be correcting a typo. A landline is the shop's phone but not the owner's mobile.
    const phone = overrides.phone?.trim() || lead.phone;
    const mobile = normalisePhone(phone);
    const modules = overrides.modules ?? (lead.modules.length ? lead.modules : undefined);
    const form = readOnboardingForm({
      companyName: overrides.companyName?.trim() || lead.companyName,
      adminName: overrides.adminName?.trim() || lead.contactName,
      adminEmail: overrides.adminEmail?.trim() || lead.email,
      ownerPhone: mobile.ok ? mobile.value : undefined, modules,
      sells: overrides.sells ?? lead.sells
    }, { mobileOptional: true });
    if ('problem' in form) throw Object.assign(new Error(form.problem), { statusCode: 400 });
    const result = await makeClient(form, admin, phone);

    // Recorded after onboarding succeeds: marking it converted first would strand the lead
    // in a state claiming a workspace that was never created.
    await prisma.signupLead.update({
      where: { id },
      data: {
        status: LeadStatus.CONVERTED,
        convertedClientId: result.clientId,
        convertedAt: new Date()
      }
    });

    return result;
  }
}

export const leadService = new LeadService();
