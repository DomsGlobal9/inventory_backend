import { Request, Response, NextFunction } from 'express';
import { parseBody } from '../validations/parseBody';
import { productService } from '../services/product.service';
import { createProductSchema, updateProductSchema, productQuerySchema } from '../validations/product.schema';
import { filterProducts, productFilterQuery } from '../services/product-filters';

export class ProductController {
  
  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const clientId = (req as any).clientId as string;
      const validatedData = parseBody(createProductSchema, req.body);
      const product = await productService.createProduct(clientId, validatedData);
      res.status(201).json({ success: true, data: product });
    } catch (error) {
      next(error);
    }
  }

  async getAll(req: Request, res: Response, next: NextFunction) {
    try {
      const clientId = (req as any).clientId as string;
      // The Products page's search, filters and counts; every other caller gets the plain list below.
      if (req.query.facets === '1') {
        res.status(200).json({ success: true, ...(await filterProducts(clientId, productFilterQuery.parse(req.query))) });
        return;
      }
      const queryParams = productQuerySchema.parse(req.query);

      const result = await productService.getProducts(clientId, queryParams);
      res.status(200).json({ success: true, ...result });
    } catch (error) {
      next(error);
    }
  }

  async getOne(req: Request, res: Response, next: NextFunction) {
    try {
      const clientId = (req as any).clientId as string;

      // Where the try-on page should send the shopper when they press Back, and which screen
      // asked for this link. Both optional; both validated against an allow-list inside
      // scanUrlFor, so passing them straight through here is safe and a bad value simply
      // does not appear in the URL.
      const product = await productService.getProductById(req.params.id as string, clientId, {
        returnUrl: typeof req.query.returnUrl === 'string' ? req.query.returnUrl : null,
        source: typeof req.query.source === 'string' ? req.query.source : null
      });

      res.status(200).json({ success: true, data: product });
    } catch (error) {
      next(error);
    }
  }

  async update(req: Request, res: Response, next: NextFunction) {
    try {
      const clientId = (req as any).clientId as string;
      const validatedData = parseBody(updateProductSchema, req.body);
      const product = await productService.updateProduct(req.params.id as string, clientId, validatedData);
      res.status(200).json({ success: true, data: product });
    } catch (error) {
      next(error);
    }
  }

  /**
   * What a new base price would carry with it, before anything is saved.
   *
   * So the screen can say "changes 1 of 2 variants" while the shopkeeper is still deciding,
   * rather than reporting it once the money has already moved.
   */
  async priceImpact(req: Request, res: Response, next: NextFunction) {
    try {
      const clientId = (req as any).clientId as string;
      const basePrice = Number(req.query.basePrice);
      if (!Number.isFinite(basePrice) || basePrice < 0) {
        return res.status(400).json({ success: false, message: 'Give the new price as a number.' });
      }
      const out = await productService.variantsFollowingBase(req.params.id as string, clientId, basePrice);
      res.status(200).json({ success: true, data: out });
    } catch (error) {
      next(error);
    }
  }

  /** Publish or unpublish a selection at once. See productService.bulkSetStatus. */
  /** POST /products/bulk-sell-online { ids, on }: "Sell online" on or off for many (PLAN-sell-online.md). */
  async bulkSellOnline(req: Request, res: Response, next: NextFunction) {
    try {
      const clientId = (req as any).clientId as string;
      const { ids, on } = req.body ?? {};
      if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ success: false, message: 'Choose at least one product.' });
      if (ids.length > 500) return res.status(400).json({ success: false, message: 'Change at most 500 products at a time.' });
      if (!ids.every((id: unknown) => typeof id === 'string')) return res.status(400).json({ success: false, message: 'Product ids must be text.' });
      if (typeof on !== 'boolean') return res.status(400).json({ success: false, message: '"on" is true or false.' });
      const result = await productService.bulkSetSellOnline(clientId, ids, on);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  /** Bin, restore or delete forever many products at once (9 Dec). Up to 500 ids, all text. */
  private bulkIds(req: Request, res: Response): string[] | null {
    const ids = (req.body ?? {}).ids;
    if (!Array.isArray(ids) || ids.length === 0) { res.status(400).json({ success: false, message: 'Choose at least one product.' }); return null; }
    if (ids.length > 500) { res.status(400).json({ success: false, message: 'Choose at most 500 products at a time.' }); return null; }
    if (!ids.every((id: unknown) => typeof id === 'string')) { res.status(400).json({ success: false, message: 'Product ids must be text.' }); return null; }
    return [...new Set(ids as string[])];
  }

  async bulkTrash(req: Request, res: Response, next: NextFunction) {
    try { const ids = this.bulkIds(req, res); if (!ids) return; res.json({ success: true, data: await productService.bulkTrash((req as any).clientId, ids) }); }
    catch (error) { next(error); }
  }

  async bulkRestore(req: Request, res: Response, next: NextFunction) {
    try { const ids = this.bulkIds(req, res); if (!ids) return; res.json({ success: true, data: await productService.bulkRestore((req as any).clientId, ids) }); }
    catch (error) { next(error); }
  }

  async bulkDeleteForever(req: Request, res: Response, next: NextFunction) {
    try { const ids = this.bulkIds(req, res); if (!ids) return; res.json({ success: true, data: await productService.deleteForeverMany((req as any).clientId, ids) }); }
    catch (error) { next(error); }
  }

  async bulkStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const clientId = (req as any).clientId as string;
      const { ids, status } = req.body ?? {};

      if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ success: false, message: 'Choose at least one product.' });
      }
      // A ceiling, for the same reason the importer has one: this writes and queues a
      // storefront event per product, and one request must not become everyone's outage.
      if (ids.length > 200) {
        return res.status(400).json({ success: false, message: 'Publish at most 200 products at a time.' });
      }
      if (status !== 'ACTIVE' && status !== 'DRAFT') {
        return res.status(400).json({ success: false, message: 'Status must be ACTIVE or DRAFT.' });
      }
      if (!ids.every((id: unknown) => typeof id === 'string')) {
        return res.status(400).json({ success: false, message: 'Product ids must be text.' });
      }

      const result = await productService.bulkSetStatus(clientId, ids, status);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async archive(req: Request, res: Response, next: NextFunction) {
    try {
      const clientId = (req as any).clientId as string;
      await productService.archiveProduct(req.params.id as string, clientId);
      res.status(200).json({ success: true, message: "Product archived successfully" });
    } catch (error) {
      next(error);
    }
  }

  async restore(req: Request, res: Response, next: NextFunction) {
    try {
      const clientId = (req as any).clientId as string;
      await productService.restoreProduct(req.params.id as string, clientId);
      res.status(200).json({ success: true, message: "Product restored successfully" });
    } catch (error) {
      next(error);
    }
  }

  async trash(req: Request, res: Response, next: NextFunction) {
    try {
      const clientId = (req as any).clientId as string;
      await productService.trashProduct(req.params.id as string, clientId);
      res.status(200).json({ success: true, message: "Product moved to trash successfully" });
    } catch (error) {
      next(error);
    }
  }

  async hardDelete(req: Request, res: Response, next: NextFunction) {
    try {
      const clientId = (req as any).clientId as string;
      await productService.hardDeleteProduct(req.params.id as string, clientId);
      res.status(200).json({ success: true, message: "Product permanently deleted" });
    } catch (error: any) {
      // Pass the specific rejection reason to the frontend, at the status it was raised with.
      //
      // This was a flat 400. The repository already distinguishes the two cases -- "you cannot
      // delete this yet" is a 400, "there is no such product" is a 404 -- and flattening them
      // meant a stale tab deleting something twice was told its request was malformed, and the
      // frontend could not tell "refresh, it is already gone" from "this is blocked for a reason".
      res.status(error.statusCode || 400).json({ success: false, message: error.message });
    }
  }
}

export const productController = new ProductController();
