import { refuseIfOnCredit } from './supplier-credit';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { generateSequentialCode } from '../utils/codeGenerator';
import { notFound, conflict, badRequest } from '../utils/httpError';
import { normalisePhone } from '../lib/phone';

/** "  Surat  Silk Mills " and "surat silk mills" are the same supplier to a person. */
const tidyName = (name: string) => name.trim().replace(/\s+/g, ' ');
const nameKey = (name: string) => tidyName(name).toLowerCase();

/**
 * Refuses a name another supplier of this shop already has, locked for the rest of the transaction.
 *
 * Two suppliers called the same thing were saved without a word, and the purchase order picker
 * then listed "Surat Silk Mills" twice with nothing to tell them apart -- orders, spend and the
 * preferred-supplier star split across two records of one business. There is no unique index on
 * the name (and no schema change for one), so the lock is what stops two people adding the same
 * supplier at the same moment.
 */
async function refuseTakenName(tx: Prisma.TransactionClient, clientId: string, name: string, exceptId?: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`supplier-name:${clientId}`}))`;
  const others = await tx.supplier.findMany({
    where: { clientId, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { name: true, supplierCode: true, isActive: true }
  });
  const key = nameKey(name);
  const same = others.find(s => nameKey(s.name) === key);
  if (same) {
    throw conflict(same.isActive
      ? `${same.name} is already a supplier (${same.supplierCode}). Use that one, or give this one a different name.`
      : `${same.name} is already a supplier (${same.supplierCode}), switched off. Switch it back on instead, or give this one a different name.`);
  }
}

/** Four round trips at about a second each: Prisma's 5-second default is too tight. */
const SLOW_DB = { maxWait: 15000, timeout: 30000 };


/**
 * A supplier's phone, tidied like a customer's (20 Dec 2026): "70322 22707", "+91 7032222707" and "07032222707" are one
 * number, stored as +917032222707, so it is shown one way and a second supplier with it can be noticed. Purchase orders
 * go to suppliers on WhatsApp, so it must be a real mobile; an empty box clears it.
 */
function tidyPhone(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || String(raw).trim() === '') return null;
  const r = normalisePhone(raw);
  if (!r.ok) throw badRequest(r.reason.replace("the customer's", "the supplier's"));
  return r.value;
}
/** Another supplier already on this number: said, and saved only when the person says it is right (samePhoneOk). */
async function askSamePhone(tx: Prisma.TransactionClient, clientId: string, phone: string | null | undefined, ok: unknown, exceptId?: string) {
  if (!phone || ok === true) return;
  const other = await tx.supplier.findFirst({ where: { clientId, phone, ...(exceptId ? { id: { not: exceptId } } : {}) }, select: { name: true, supplierCode: true } });
  if (other) throw conflict(`${other.name} (${other.supplierCode}) already has this number. Save anyway if both really share it.`);
}

export class SupplierService {
  async createSupplier(clientId: string, input: { name: string; email?: string; phone?: string; address?: string; samePhoneOk?: boolean }) {
    const { samePhoneOk, ...data } = input;
    const name = tidyName(data.name);
    const phone = tidyPhone(data.phone);
    return prisma.$transaction(async (tx) => {
      await refuseTakenName(tx, clientId, name);
      await askSamePhone(tx, clientId, phone, samePhoneOk);
      // Numbered after the name check, so a refused supplier uses no number.
      const supplierCode = await generateSequentialCode(clientId, 'SUP', 'SUPPLIER', tx as any);
      return tx.supplier.create({
        data: {
          clientId,
          supplierCode,
          ...data,
          ...(phone !== undefined ? { phone } : {}),
          name,
        },
      });
    }, SLOW_DB);
  }

  async getSuppliers(clientId: string) {
    return prisma.supplier.findMany({
      where: { clientId },
      orderBy: { createdAt: 'desc' },
      include: {
        _count: { select: { purchaseOrders: true } }
      }
    });
  }

  async getSupplierById(clientId: string, id: string) {
    const supplier = await prisma.supplier.findFirst({
      where: { id, clientId },
      include: {
        purchaseOrders: {
          orderBy: { createdAt: 'desc' },
          take: 20
        },
        _count: {
          select: { purchaseOrders: true }
        }
      }
    });

    if (!supplier) return null;

    // Calculate aggregates
    const allPos = await prisma.purchaseOrder.findMany({
      where: { supplierId: id, clientId }
    });

    const openOrders = allPos.filter(po => ['DRAFT', 'SENT', 'PARTIALLY_RECEIVED'].includes(po.status)).length;
    // Money really committed (20 Dec 2026): a draft never sent and a cancelled order are not spend.
    const totalSpend = allPos.filter(po => po.status !== 'DRAFT' && po.status !== 'CANCELLED').reduce((sum, po) => sum + Number(po.totalAmount || 0), 0);
    const lastOrderDate = allPos.length > 0 ? allPos.reduce((latest, po) => po.createdAt > latest ? po.createdAt : latest, new Date(0)) : null;

    return {
      ...supplier,
      metrics: {
        openOrders,
        totalSpend,
        lastOrderDate,
        totalOrders: allPos.length
      }
    };
  }

  async updateSupplier(clientId: string, id: string, input: { name?: string; email?: string; phone?: string; address?: string; isActive?: boolean; samePhoneOk?: boolean }) {
    const { samePhoneOk, ...data } = input;
    return prisma.$transaction(async (tx) => {
      const current = await tx.supplier.findFirst({ where: { id, clientId }, select: { name: true, phone: true } });
      if (!current) throw notFound('Supplier not found');
      // The edit form sends every box with every save. A phone is tidied and checked only when it really changed, so a
      // supplier saved long ago with an odd number can still have its address fixed.
      const typed = data.phone === undefined ? undefined : (data.phone === null || String(data.phone).trim() === '' ? null : String(data.phone));
      const changed = typed !== undefined && (typed ?? '').replace(/\D/g, '').slice(-10) !== (current.phone ?? '').replace(/\D/g, '').slice(-10);
      const phone = changed ? tidyPhone(typed) : undefined;
      if (changed) await askSamePhone(tx, clientId, phone, samePhoneOk, id);
      const { phone: _drop, ...rest } = data;
      const write = { ...rest, ...(changed ? { phone } : {}) };
      if (data.name === undefined) return tx.supplier.update({ where: { id, clientId }, data: write });
      const name = tidyName(data.name);
      // A shop that already had two suppliers of one name (from before this rule) must still be able to fix
      // a phone number on either of them: only a real rename is checked.
      if (nameKey(current.name) !== nameKey(name)) await refuseTakenName(tx, clientId, name, id);
      return tx.supplier.update({ where: { id, clientId }, data: { ...write, name } });
    }, SLOW_DB);
  }

  async deleteSupplier(clientId: string, id: string) {
    const supplier = await prisma.supplier.findUnique({ 
      where: { id, clientId },
      include: { purchaseOrders: true } 
    });
    
    if (!supplier) throw notFound("Supplier not found");
    // Credit deliveries are this supplier's history too (30 Nov 2026): open ones must be settled, and settled ones kept.
    await refuseIfOnCredit(prisma as any, clientId, { supplierId: id });
    if (await prisma.consignment.count({ where: { clientId, supplierId: id } })) {
      throw Object.assign(new Error('This supplier has credit deliveries, so it is kept for their history. Switch it off instead.'), { statusCode: 409 });
    }
    
    if (supplier.purchaseOrders.length > 0) {
      throw new Error("Cannot delete supplier with historical purchase orders. Deactivate instead.");
    }

    return prisma.supplier.delete({
      where: { id, clientId }
    });
  }
}

export const supplierService = new SupplierService();
