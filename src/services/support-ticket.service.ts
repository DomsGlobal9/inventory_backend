import { prisma } from '../lib/prisma';
import { generateSequentialCode } from '../utils/codeGenerator';
import { grants, holdsEverything } from '../config/permissions';
import { tellTicketNews } from './live/support-chat';
import { tellQuietly } from './phone-notices';

/**
 * Whether this person sees every ticket the shop has raised, or only their own.
 *
 * Tickets were open to everyone signed in: a cashier with no permissions at all could read, and reply
 * to, what the owner wrote to support about money, staff or a customer. Anyone can still raise a
 * ticket and follow their own; the whole list belongs to the owner and to whoever manages the team.
 */
export function seesAllTickets(user: any): boolean {
  return holdsEverything(user?.permissions, user?.roles) || grants(user?.permissions ?? [], 'admin:users');
}

// Shared by both the client-facing controller (a tenant user managing their own client's
// tickets) and the platform-admin controller (cross-tenant) -- the two callers differ only
// in whether a clientId filter is applied, not in the underlying operations.
export class SupportTicketService {
  async createTicket(params: {
    clientId: string;
    userId: string;
    userName: string;
    userEmail: string;
    subject: string;
    description: string;
    category?: string;
    priority?: string;
    linkedErrorId?: string;
  }) {
    // A reference the customer can quote back. Uses the same race-safe sequence table as
    // product and variant codes, so two people raising a ticket at the same moment cannot be
    // given the same number.
    const ticketNumber = await generateSequentialCode(params.clientId, 'TCK', 'SUPPORT_TICKET');

    const ticket = await prisma.supportTicket.create({
      data: {
        ticketNumber,
        clientId: params.clientId,
        createdByUserId: params.userId,
        createdByName: params.userName,
        createdByEmail: params.userEmail,
        subject: params.subject,
        category: (params.category as any) || 'OTHER',
        priority: (params.priority as any) || 'NORMAL',
        linkedErrorId: params.linkedErrorId,
        messages: {
          create: { authorType: 'CLIENT', authorName: params.userName, body: params.description }
        }
      },
      include: { messages: { orderBy: { createdAt: 'asc' } } }
    });
    tellTicketNews({ ticket, message: ticket.messages[0] });
    return ticket;
  }

  /** A shop's tickets; only one person's when `createdByUserId` is given. */
  async listTicketsForClient(clientId: string, createdByUserId?: string) {
    return prisma.supportTicket.findMany({
      where: { clientId, ...(createdByUserId ? { createdByUserId } : {}) },
      orderBy: { updatedAt: 'desc' },
      include: { _count: { select: { messages: true } } }
    });
  }

  async listAllTickets() {
    return prisma.supportTicket.findMany({
      orderBy: { updatedAt: 'desc' },
      include: { _count: { select: { messages: true } } }
    });
  }

  async getTicket(ticketId: string, clientId?: string) {
    const ticket = await prisma.supportTicket.findUnique({
      where: { id: ticketId },
      include: { messages: { orderBy: { createdAt: 'asc' } } }
    });
    // clientId is passed for client-side reads only -- a tenant user must never be able to
    // pull another tenant's ticket by guessing/incrementing an id.
    if (!ticket || (clientId && ticket.clientId !== clientId)) return null;
    return ticket;
  }

  async addMessage(ticketId: string, params: { id?: string; authorType: 'CLIENT' | 'PLATFORM_ADMIN'; authorName: string; body: string }, clientId?: string) {
    const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
    if (!ticket || (clientId && ticket.clientId !== clientId)) return null;

    // The same message sent again: the first try was saved but its answer never got back to the sender.
    if (params.id) {
      const saved = await prisma.supportTicketMessage.findUnique({ where: { id: params.id } });
      if (saved) return saved.ticketId === ticketId && saved.authorType === params.authorType ? saved : null;
    }

    const [message, updated] = await prisma.$transaction([
      prisma.supportTicketMessage.create({ data: { ticketId, ...params } }),
      // A reply reopens a resolved/closed ticket implicitly when it comes from the client
      // side (they're telling you it's not actually resolved); a platform-admin reply just
      // bumps updatedAt so it re-sorts to the top of the queue without changing status.
      prisma.supportTicket.update({
        where: { id: ticketId },
        data: params.authorType === 'CLIENT' && (ticket.status === 'RESOLVED' || ticket.status === 'CLOSED')
          ? { status: 'OPEN', updatedAt: new Date() }
          : { updatedAt: new Date() }
      })
    ]);

    tellTicketNews({ ticket: updated, message });
    if (params.authorType === 'PLATFORM_ADMIN' && ticket.createdByUserId) tellQuietly({
      clientId: ticket.clientId, key: `support:${message.id}`, kind: 'support', title: 'ScaleEzy replied to you', body: 'Open Support to read the answer.',
      screen: 'support', id: ticketId, audience: { userIds: [ticket.createdByUserId] }
    });
    return message;
  }

  async updateStatus(ticketId: string, status: string) {
    const ticket = await prisma.supportTicket.update({ where: { id: ticketId }, data: { status: status as any } });
    tellTicketNews({ ticket });
    return ticket;
  }
}

export const supportTicketService = new SupportTicketService();
