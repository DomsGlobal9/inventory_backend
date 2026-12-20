import { shopifyOrderUpdates } from '../services/shopify-orders';
import { Request, Response } from 'express';
import { salesOrderService } from '../services/sales-order.service';
import { filterOrders, orderFilterQuery } from '../services/order-filters';
import { collectPayment, collectBody, undoPayment, undoBody } from '../services/order-payments';
import { prisma } from '../lib/prisma';
import { createOrderSchema, createFullOrderSchema } from '../validations/sales-order.schema';
import { respondWithError } from '../utils/respondWithError';
import { requestsManualDiscount } from '../services/pricing';
import { grants, holdsEverything } from '../config/permissions';
import { onlineShopNotices } from '../services/online-shop';
import * as onlinePayments from '../services/payments/online-payment.service';

export const createOrder = async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId as string;

    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || 'Validation error', errors: parsed.error.issues });
    }

    let locationId = parsed.data.locationId;
    if (!locationId) {
      const defaultLoc = await prisma.stockLocation.findFirst({ where: { clientId, code: 'MAIN-STORE' } });
      if (!defaultLoc) {
        return res.status(400).json({ success: false, message: "locationId is required (no MAIN-STORE default configured for this tenant)" });
      }
      locationId = defaultLoc.id;
    }

    const order = await salesOrderService.createDraftOrder(clientId, locationId, parsed.data.customerId as string);
    res.status(201).json(order);
  } catch (error: any) {
    return respondWithError(res, error, { status: 400 });
  }
};

export const createFullOrder = async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId as string;

    /*
     * Taking money off by hand needs its own permission -- checked BEFORE validation.
     *
     * Conditional, because an ordinary order must not require it: most orders arrive from a
     * website or a till with no manual discount on them at all, and gating the whole route
     * would stop every one of them.
     *
     * Before validation, deliberately. A cashier who is not allowed to do this should be told
     * that, not handed a validation message that teaches them the shape the field wants.
     */
    if (requestsManualDiscount(req.body)) {
      const user = (req as any).user;
      const allowed =
        holdsEverything(user?.permissions, user?.roles) ||
        grants(user?.permissions ?? [], 'offer:manual_discount');

      if (!allowed) {
        return res.status(403).json({
          success: false,
          message:
            'You do not have permission to take money off at the till. ' +
            'Ask a manager to approve it.',
          requiredPermission: 'offer:manual_discount'
        });
      }
    }

    const parsed = createFullOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || 'Validation error', errors: parsed.error.issues });
    }

    let locationId = parsed.data.locationId;

    const user = (req as any).user;
    const order = await salesOrderService.createFullOrder(clientId, locationId, parsed.data as any, parsed.data.channel ?? 'POS', {
      userId: user?.id ?? null,
      mayExceedManualLimit:
        holdsEverything(user?.permissions, user?.roles) ||
        grants(user?.permissions ?? [], 'offer:manual_discount_unlimited')
    });
    res.locals.auditAction = 'CREATED';
    res.locals.auditEntityId = order.id;
    res.status(201).json(order);
  } catch (error: any) {
    return respondWithError(res, error, { status: 400 });
  }
};

export const getOrders = async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId as string;
    /*
     * The Orders page's search, filters, counts, paging and export (services/order-filters). Every
     * other caller -- the app, the POS link's checks -- gets the plain list below, unchanged.
     */
    if (req.query.facets === '1') {
      const asked = orderFilterQuery.safeParse(req.query);
      if (!asked.success) {
        res.status(400).json({ success: false, message: 'Those filters could not be read. Clear them and try again.' });
        return;
      }
      /*
       * The shop's sales money (16 Dec 2026, owner: found testing the Logistics role on sphl). Seeing orders is
       * not seeing sales: a packer needs each order, not "₹5,42,372 in sales · ₹47,478 due" or a spreadsheet of
       * every order's money. Those are for whoever may see the Sales page, or takes payment at the counter.
       * Each order's own amount stays (cash on delivery is collected by the person who carries it).
       */
      const user = (req as any).user;
      const seesSales = holdsEverything(user?.permissions, user?.roles)
        || ['analytics:sales', 'sales_order:counter_sale'].some(p => grants(user?.permissions ?? [], p));
      if (asked.data.export && !seesSales) {
        res.status(403).json({
          success: false,
          message: 'You do not have permission to: download every order with its money. Ask whoever manages your team.',
          requiredPermission: 'analytics:sales'
        });
        return;
      }
      const found: any = await filterOrders(clientId, asked.data);
      if (!seesSales && found.summary) found.summary = { count: found.summary.count, capped: found.summary.capped };
      if (!found.ids) { res.json(found); return; }
      const rows = found.ids.length ? await salesOrderService.getOrders(clientId, { ids: found.ids }) : [];
      const byId = new Map(rows.map((o: any) => [o.id, o]));
      const { ids, ...rest } = found;
      res.json({ ...rest, orders: ids.map((id: string) => byId.get(id)).filter(Boolean).map((o: any) => (found.shown?.[o.id] ? { ...o, shownStatus: found.shown[o.id] } : o)) });
      return;
    }
    const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const filters = { status: text(req.query.status), search: text(req.query.search), source: text(req.query.source) };
    const orders = await salesOrderService.getOrders(clientId, filters);
    res.json(orders);
  } catch (error: any) {
    return respondWithError(res, error, { status: 500 });
  }
};

/** Money collected later -- pay on delivery, an order typed in by hand -- recorded against the order (services/order-payments). */
export const collectOrderPayment = async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId as string;
    const body = collectBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ success: false, message: 'Enter the amount and how it was paid.' });
      return;
    }
    const out = await collectPayment(clientId, (req as any).user?.id ?? null, req.params.id as string, body.data);
    res.json({ success: true, data: out });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500 });
  }
};

/** A payment recorded by mistake, cancelled by a minus row with a reason: the account owner only. */
export const undoOrderPayment = async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId as string;
    const user = (req as any).user;
    if (!user || !holdsEverything(user.permissions, user.roles)) {
      res.status(403).json({ success: false, message: 'Only the account owner can undo a payment.' });
      return;
    }
    const body = undoBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ success: false, message: 'Say why the payment is being undone, in a few words.' });
      return;
    }
    const out = await undoPayment(clientId, user.id ?? null, req.params.id as string, req.params.paymentId as string, body.data);
    res.json({ success: true, data: out });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500 });
  }
};

export const getOrderById = async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId as string;
    const order: any = await salesOrderService.getOrderById(clientId, req.params.id as string);
    // A Shopify order: what Shopify has been told about it (shipped, delivered, paid) and anything to do.
    const found = order?.data ?? order;
    if (found?.sourceSystem === 'SHOPIFY') found.shopifyUpdates = await shopifyOrderUpdates.forOrder(clientId, found.id);
    res.json(order);
  } catch (error: any) {
    return respondWithError(res, error, { status: 404 });
  }
};

export const updateOrder = async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId as string;
    /*
     * Money off a draft, typed straight into the order. The same walk-round the /full route had: a
     * salesperson makes a draft at the catalogue price and then edits the discount to anything, with
     * no reason and no till limit. Only a manager may set it this way; everyone else takes money off
     * by hand, with a reason, when the sale is made.
     */
    const user = (req as any).user;
    const mayOverride = holdsEverything(user?.permissions, user?.roles) || grants(user?.permissions ?? [], 'offer:manual_discount_unlimited');
    if (!mayOverride && req.body && Number(req.body.discountAmount ?? 0) > 0) {
      return res.status(403).json({
        success: false,
        message: 'Taking money off an order needs a reason: use a discount by hand, or ask a manager.',
        requiredPermission: 'offer:manual_discount_unlimited'
      });
    }
    const order = await salesOrderService.updateOrder(clientId, req.params.id as string, req.body);
    res.json(order);
  } catch (error: any) {
    return respondWithError(res, error, { status: 400 });
  }
};

export const deleteOrder = async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId as string;
    await salesOrderService.deleteOrder(clientId, req.params.id as string);
    res.json({ success: true });
  } catch (error: any) {
    return respondWithError(res, error, { status: 400 });
  }
};

export const addOrderItem = async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId as string;
    const { variantId, quantity } = req.body;
    const item = await salesOrderService.addOrderItem(clientId, req.params.id as string, variantId, quantity);
    res.status(201).json(item);
  } catch (error: any) {
    return respondWithError(res, error, { status: 400 });
  }
};

export const removeOrderItem = async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId as string;
    await salesOrderService.removeOrderItem(clientId, req.params.id as string, req.params.itemId as string);
    res.json({ success: true });
  } catch (error: any) {
    return respondWithError(res, error, { status: 400 });
  }
};

export const confirmOrder = async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId as string;
    const order = await salesOrderService.confirmOrder(clientId, req.params.id as string);
    res.json(order);
  } catch (error: any) {
    return respondWithError(res, error, { status: 400 });
  }
};

export const cancelOrder = async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId as string;
    const order = await salesOrderService.cancelOrder(clientId, req.params.id as string);
    /*
     * A customer who bought online is waiting for a box, and cancelling it here told them nothing.
     *
     * Composed at the controller rather than inside cancelOrder, which is the one writer POS,
     * Shopify and the online shop all share and which must stay ignorant of any of them. The call
     * is safe for every order: one that did not come from the shop is skipped.
     */
    void onlineShopNotices.orderCancelled(clientId, req.params.id as string, 'SHOP');
    /*
     * And if it was paid online, the money goes back -- awaited, so the screen can say "refund
     * started" rather than leaving the owner to wonder whether cancelling returned anything. Safe for
     * every order: one not paid online answers null, and it never throws.
     */
    const refund = await onlinePayments.afterCancelled(clientId, req.params.id as string, (req as any).user?.id ?? null);
    res.json(refund ? { ...order, onlineRefund: refund } : order);
  } catch (error: any) {
    return respondWithError(res, error, { status: 400 });
  }
};

/** "Try again" on a Shopify update that failed or was skipped (the shop fixed the cause in Shopify). */
export const retryShopifyUpdate = async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId as string;
    res.json({ success: true, data: await shopifyOrderUpdates.retry(clientId, String(req.params.id), String(req.params.updateId)) });
  } catch (error: any) {
    return respondWithError(res, error, { status: 500 });
  }
};
