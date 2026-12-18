import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { dispatchService } from '../services/dispatch.service';
import { shippingFor } from '../services/shipping';
import { isOn as onLogistics } from '../services/logistics/parcels';
import { respondWithError } from '../utils/respondWithError';

export const createDispatch = async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId as string;
    const { salesOrderId, items, courier } = req.body;
    /*
     * A shop on ScaleEzy Logistics sends orders out by packing them (Shelves -> Pick: box, weight, Packed), which is
     * what tells Logistics to book the courier. Sending one out here would leave a parcel nobody books -- refused,
     * saying where to go instead (28 Oct 2026). Except the customer collecting it at the shop (9 Dec): nothing is
     * sent, so Logistics has no part in it, and without this a Logistics shop could not hand an order over at all.
     */
    if (courier?.method !== 'PICKUP' && await onLogistics(clientId)) {
      return res.status(409).json({ success: false, message: 'This shop ships with ScaleEzy Logistics. Pick and pack the order (Shelves → Pick) so Logistics books the courier.' });
    }
    /*
     * A shop WITHOUT Logistics ships it itself (owner 9 Dec: "when Logistics is off we still need the must-haves"):
     * who carries it -- a courier with its tracking number, the shop's own delivery, or the customer collecting it --
     * is written on the parcel. Checked first, so a wrong courier or a number already used sends nothing out.
     */
    const shipping = await shippingFor(clientId, courier);
    // The customer's page, written with the dispatch itself (services/shipping/track-link). Never stops a dispatch.
    const { trackLinkFor, sendParcelNotice } = await import('../services/shipping/track-link');
    const trackLink = typeof salesOrderId === 'string' ? await trackLinkFor(clientId, salesOrderId).catch(() => null) : null;
    const dispatch: any = await dispatchService.createDispatch(clientId, salesOrderId, items, shipping, trackLink);
    // Collected at the shop: handed over, so delivered now.
    if (courier?.method === 'PICKUP' && dispatch?.id) {
      await prisma.dispatch.update({ where: { id: dispatch.id }, data: { status: 'DELIVERED', deliveredAt: new Date() } });
    }
    /*
     * Our tracking page for the customer, and (owner 18 Dec 2026) the "on its way" WhatsApp with it, from the shop's
     * own number -- unless the person sending it unticks "Send ... on WhatsApp". After the dispatch is saved: WhatsApp
     * being down never stops an order going out; the reply says what happened so the screen can say it.
     */
    let notified: string | null = null;
    if (dispatch?.id) {
      if (shipping && courier?.method !== 'PICKUP' && courier?.notify !== false) notified = await sendParcelNotice(clientId, dispatch.id, 'SENT');
    }
    res.status(201).json({ ...dispatch, notified });
  } catch (error: any) {
    return respondWithError(res, error, { status: 400 });
  }
};
