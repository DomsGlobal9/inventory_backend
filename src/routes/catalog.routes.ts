import { Router, Request, Response } from 'express';
import { prisma } from '../lib/prisma';

import { usageCountsForClient, usageCountFor } from '../services/catalog-usage.service';
import { resolveColorMetadata, readColorMetadata } from '../lib/catalogMetadata';
import { HttpError, badRequest } from '../utils/httpError';
import { tenantMiddleware } from '../middleware/tenant.middleware';
import { requirePermission } from '../middleware/permission.middleware';
import { ensureLists } from '../services/fabric-details';

const router = Router();
router.use(tenantMiddleware);

// GET /api/v1/catalog/config
// Returns all active catalog config values grouped by type for the current tenant
router.get('/config', requirePermission('product:view'), async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId;
    // A shop that sells fabric gets the ready-made fabric words once (services/fabric-details).
    await ensureLists(clientId).catch(e => console.error('[catalog] fabric lists not given', e));

    const items = await prisma.clientCatalogItem.findMany({
      where: { 
        clientId,
        isActive: true 
      },
      orderBy: [{ type: 'asc' }, { sortOrder: 'asc' }],
      select: {
        type: true,
        value: true,
        label: true,
        category: true,
        metadata: true,
        sortOrder: true,
      }
    });

    // Group by type, naming colour shades on the way out. See catalogMetadata.readColorMetadata:
    // rows written before shades had names still hold bare hex strings, and the pickers read
    // `shade.name`, so this is what stops the app depending on a backfill having run.
    const grouped = items.reduce((acc: Record<string, any[]>, item: any) => {
      if (!acc[item.type]) acc[item.type] = [];
      acc[item.type].push(
        item.type === 'COLOR'
          ? { ...item, metadata: readColorMetadata(item.metadata, item.label) ?? item.metadata }
          : item
      );
      return acc;
    }, {});

    res.json({ success: true, data: grouped });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to load catalog config' });
  }
});

// GET /api/v1/catalog/items
// Returns all items (active and inactive) for the current tenant
router.get('/items', requirePermission('product:view'), async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId;
    // A shop that sells fabric gets the ready-made fabric words once (services/fabric-details).
    await ensureLists(clientId).catch(e => console.error('[catalog] fabric lists not given', e));

    const items = await prisma.clientCatalogItem.findMany({
      where: { clientId },
      orderBy: [{ type: 'asc' }, { sortOrder: 'asc' }],
    });

    // Seven grouped queries for the whole catalogue, rather than one count per entry. See
    // catalog-usage.service.ts -- a typical tenant has 72 entries, and this screen used to
    // open 72 simultaneous counts against a pool of about 17.
    const usage = await usageCountsForClient(clientId);
    const itemsWithUsage = items.map(item => ({
      ...item,
      metadata: item.type === 'COLOR'
        ? (readColorMetadata(item.metadata, item.label) ?? item.metadata)
        : item.metadata,
      usageCount: usage.countFor(item)
    }));

    res.json({ success: true, data: itemsWithUsage });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to load catalog items' });
  }
});

// POST /api/v1/catalog/items
// Add a new custom item for the client
router.post('/items', requirePermission('admin:catalog'), async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId;
    const { type, value, label, category, metadata, sortOrder } = req.body;

    const cleanLabel = String(label ?? '').trim();
    if (!type || !cleanLabel) {
      throw badRequest('A catalog item needs a type and a label.');
    }

    // The screen derives this when the field is left blank; a caller that is not the screen
    // got a raw Prisma error instead -- "Argument `value` is missing", quoting the source file
    // and its absolute path back to whoever asked. Same rule, applied server-side.
    const cleanValue = String(value ?? '').trim() || cleanLabel.toUpperCase().replace(/\s+/g, '_');

    // A colour added here is a colour the product form will offer, so its details are checked
    // and its shades named before they are stored rather than after. Everything else keeps
    // passing metadata through: only COLOR has a shape anything depends on.
    const storedMetadata = type === 'COLOR' ? resolveColorMetadata(metadata, null) : metadata;

    // A new entry goes at the END of its list (30 Nov 2026): with 0 it jumped in front of the shop's set order,
    // so "Sangeet" added in Settings showed before "Wedding" on Add product.
    let order = Number(sortOrder) || 0;
    if (!order) {
      const last = await prisma.clientCatalogItem.aggregate({ where: { clientId, type }, _max: { sortOrder: true } });
      order = (last._max.sortOrder ?? 0) + 10;
    }

    const item = await prisma.clientCatalogItem.create({
      data: {
        clientId,
        type,
        value: cleanValue,
        label: cleanLabel,
        category,
        metadata: storedMetadata,
        sortOrder: order,
        isSystem: false,
        isActive: true,
      }
    });

    res.status(201).json({ success: true, data: item });
  } catch (error: any) {
    // A rejected hex or an over-long shade list is the shopkeeper's typo, not a server fault.
    // Reported as a 500 it would be filed against the tenant as a backend crash -- see
    // utils/httpError.
    if (error instanceof HttpError) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    // The raw error is logged, not returned. A Prisma failure's message quotes the query and
    // the absolute path of the source file, and that went straight to the browser.
    console.error('[catalog] create failed', error);
    res.status(500).json({ success: false, message: 'Failed to create catalog item' });
  }
});

// PATCH /api/v1/catalog/items/:id
// Update an existing item (e.g., label, sortOrder, isActive)
router.patch('/items/:id', requirePermission('admin:catalog'), async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId;
    const id = req.params.id as string;
    const { label, value, category, metadata, sortOrder, isActive } = req.body;

    // Ensure item belongs to client
    const existing = await prisma.clientCatalogItem.findFirst({
      where: { id, clientId }
    });

    if (!existing) {
      return res.status(404).json({ success: false, message: 'Item not found' });
    }

    // Merged against what is already stored, never replaced. The edit form sends
    // `metadata: { hex }` when someone corrects a colour's spelling, and a wholesale
    // replacement deleted every shade that colour had -- silently, with no way back.
    const storedMetadata = existing.type === 'COLOR'
      ? resolveColorMetadata(metadata, existing.metadata)
      : (metadata !== undefined ? metadata : existing.metadata);

    const item = await prisma.clientCatalogItem.update({
      where: { id },
      data: {
        label: label !== undefined ? label : existing.label,
        value: value !== undefined ? value : existing.value,
        category: category !== undefined ? category : existing.category,
        metadata: storedMetadata,
        sortOrder: sortOrder !== undefined ? sortOrder : existing.sortOrder,
        isActive: isActive !== undefined ? isActive : existing.isActive,
      }
    });

    res.json({ success: true, data: item });
  } catch (error: any) {
    if (error instanceof HttpError) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    console.error('[catalog] update failed', error);
    res.status(500).json({ success: false, message: 'Failed to update catalog item' });
  }
});

// DELETE /api/v1/catalog/items/:id
// Soft delete an item
router.delete('/items/:id', requirePermission('admin:catalog'), async (req: Request, res: Response) => {
  try {
    const clientId = (req as any).clientId;
    const id = req.params.id as string;

    // Ensure item belongs to client
    const existing = await prisma.clientCatalogItem.findFirst({
      where: { id, clientId }
    });

    if (!existing) {
      return res.status(404).json({ success: false, message: 'Item not found' });
    }

    // A ready-made fabric word is switched off, never removed, so it can always come back (16 Dec 2026).
    const meta = existing.metadata as any;
    if (meta && typeof meta === 'object' && meta.readyMade) {
      return res.status(400).json({ success: false, message: `"${existing.label}" is a ready-made word, so it cannot be deleted. Disable it instead.` });
    }

    // Read fresh rather than trusted from the browser: the count the screen was showing may
    // be minutes old, and someone else may have used this colour since.
    const usageCount = await usageCountFor(clientId, existing);
    
    if (usageCount > 0) {
      return res.status(400).json({ 
        success: false, 
        message: `Cannot delete this item. It is currently used by ${usageCount} ${usageCount === 1 ? 'product or variant' : 'products or variants'}. Disable it instead.` 
      });
    }

    const item = await prisma.clientCatalogItem.delete({
      where: { id }
    });

    res.json({ success: true, message: 'Item deleted successfully', data: item });
  } catch (error: any) {
    console.error('[catalog] delete failed', error);
    res.status(500).json({ success: false, message: 'Failed to delete catalog item' });
  }
});

export default router;
