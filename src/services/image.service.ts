import { markProductForShopify } from './shopify-products/dirty';
import { imageRepository } from '../repositories/image.repository';
import { productRepository } from '../repositories/product.repository';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { supabase } from '../lib/supabase';
import { MAX_PIXELS } from '../lib/imagePrep';
import { heavySlot } from '../lib/heavyWork';

/** A turned photo's longest side at most (see rotateImage): about three times the largest the shop shows. */
export const TURN_MAX = 3000;

export class ImageService {

  /**
   * Where a picture for this product goes, and the only place that answer is worked out.
   *
   * Never interpolate a client-supplied name into a path unsanitised: "../" or a leading slash
   * would escape the tenant prefix that is the whole point of this. Slash removal alone already
   * makes escape impossible, but collapsing dot runs keeps the stored object names sane too --
   * "../../etc/passwd" should not survive as "_.._.._etc_passwd".
   *
   * Pulled out of createUploadUrl when storeBytes arrived. Two copies of this would be two
   * places for the tenant boundary to drift, and that boundary is the entire reason the browser
   * stopped choosing its own paths.
   */
  private storagePathFor(clientId: string, productId: string, fileName: string) {
    const safeName = String(fileName || 'upload')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/\.{2,}/g, '.')
      .replace(/^[._-]+/, '')
      .slice(0, 120) || 'upload';
    return `${clientId}/${productId}/${Date.now()}_${safeName}`;
  }

  /**
   * Puts bytes we are already holding into storage.
   *
   * The browser's route is createUploadUrl and a signed PUT, because the browser is not trusted
   * to choose a path and its bytes are better off not passing through here at all. The photo-job
   * worker is not a browser: it is inside this process holding the picture it has just taken off
   * the stream, and signing a URL for itself to PUT to would be three network trips to do what
   * one call does.
   *
   * upsert is off. Every path carries a timestamp, so a collision would mean two pictures landing
   * in the same millisecond for the same product -- which is worth an error rather than one of
   * them silently replacing the other.
   */
  async storeBytes(productId: string, clientId: string, fileName: string, bytes: Buffer, contentType = 'image/jpeg') {
    const product = await productRepository.findById(productId, clientId);
    if (!product) throw { statusCode: 404, message: "Product not found" };

    const storagePath = this.storagePathFor(clientId, productId, fileName);

    const { error } = await supabase.storage
      .from('inventory-images')
      .upload(storagePath, bytes, { contentType, upsert: false });

    if (error) {
      throw { statusCode: 502, message: `Could not store the picture: ${error.message}` };
    }

    const { data: publicUrlData } = supabase.storage.from('inventory-images').getPublicUrl(storagePath);
    return { storagePath, publicUrl: publicUrlData.publicUrl, fileName, fileSize: bytes.length };
  }

  /**
   * Issues a short-lived, single-use upload URL scoped to a path THIS server computed.
   *
   * The browser used to build `${clientId}/${productId}/${file}` itself and write straight
   * to Supabase with the anon key. That put the tenant boundary entirely in the client's
   * hands: anyone could name another boutique's folder and write into it, and the anon key
   * carries no identity for a storage policy to check against. The backend already knows
   * the tenant from the JWT, which the browser cannot forge, so the path is derived here
   * and the client is never asked for -- nor trusted with -- a clientId.
   */
  async createUploadUrl(productId: string, clientId: string, fileName: string) {
    // A HEIC would be a broken photo in most browsers; the app turns it into a JPEG first (2 Dec 2026). Kept out here too.
    if (/\.(heic|heif)$/i.test(String(fileName || ''))) {
      throw { statusCode: 400, message: 'iPhone HEIC photos cannot be shown in most browsers. Share it as a JPEG and add it again.' };
    }
    const product = await productRepository.findById(productId, clientId);
    if (!product) throw { statusCode: 404, message: "Product not found" };

    const storagePath = this.storagePathFor(clientId, productId, fileName);

    const { data, error } = await supabase.storage
      .from('inventory-images')
      .createSignedUploadUrl(storagePath);

    if (error || !data) {
      // The storage's own words ("fetch failed", bucket names) mean nothing to a shop; keep them in the log.
      console.error('[upload] could not prepare upload:', error?.message || 'no answer from storage');
      throw { statusCode: 502, message: 'The picture could not be uploaded just now. Please try again in a minute.' };
    }

    const { data: publicUrlData } = supabase.storage.from('inventory-images').getPublicUrl(storagePath);

    return {
      storagePath,
      token: data.token,
      signedUrl: data.signedUrl,
      publicUrl: publicUrlData.publicUrl
    };
  }

  async addImage(productId: string, clientId: string, data: any) {
    const product = await productRepository.findById(productId, clientId);
    if (!product) throw { statusCode: 404, message: "Product not found" };

    // Defence in depth: even though createUploadUrl now generates the path, this endpoint
    // still accepts one from the request body. Reject anything outside this tenant's own
    // prefix so a crafted call cannot register another boutique's file against this
    // product (or point a product at a path it never owned).
    const requiredPrefix = `${clientId}/${productId}/`;
    if (data.storagePath && !String(data.storagePath).startsWith(requiredPrefix)) {
      throw { statusCode: 400, message: "storagePath does not belong to this product" };
    }

    /*
     * A photograph can name the colour it shows, but only a colour of THIS product.
     *
     * Checked rather than trusted: variantId arrives from the browser, and without this a
     * crafted call could hang one shop's photograph off another shop's variant. Scoped by
     * clientId AND productId, so neither a foreign tenant nor a different product of the same
     * tenant is reachable.
     */
    if (data.variantId) {
      const variant = await prisma.productVariant.findFirst({
        where: { id: data.variantId, clientId, productId },
        select: { id: true }
      });
      if (!variant) throw { statusCode: 400, message: 'That size/colour does not belong to this product.' };
    }

    /*
     * A generated view can only point at a flat-lay of THIS product.
     *
     * Same reasoning as variantId above: it arrives from the browser, and unchecked it would
     * let one shop's photograph claim to have been generated from another shop's.
     */
    if (data.generatedFromId) {
      const source = await prisma.productImage.findFirst({
        where: { id: data.generatedFromId, productId, product: { clientId } },
        select: { id: true }
      });
      if (!source) throw { statusCode: 400, message: 'That photograph does not belong to this product.' };
    }

    /*
     * The same photograph again, for the same colour, is not a second photograph (13 Nov 2026).
     *
     * Swathy Reddy's shop had 16 sarees showing one photograph twice: the same camera file (DSC3031.JPG, same
     * size) registered twice against the same variant a few seconds apart -- a photo that sat both in a slot and
     * in the extras, or a save that ran twice. Whatever the path (the wizard, the Images tab, bulk photos), the
     * answer is the photograph already there; the copy just uploaded is removed from storage unless something
     * else uses it. Generated views are left alone: each generation is its own picture.
     */
    const known = !data.generated && !!data.fileName && Number.isFinite(Number(data.fileSize)) && Number(data.fileSize) > 0;

    const imageData: Prisma.ProductImageUncheckedCreateInput = {
      productId,
      variantId: data.variantId ?? null,
      generated: data.generated ?? false,
      generatedFromId: data.generatedFromId ?? null,
      view: data.view ?? null,
      slot: data.slot ?? null,
      url: data.url,
      storagePath: data.storagePath,
      fileName: data.fileName,
      fileSize: data.fileSize,
      altText: data.altText,
      isPrimary: data.isPrimary,
      imageType: data.imageType,
      orderIndex: data.orderIndex
    };

    // One primary image per SET, and a variant is its own set -- clear any existing one
    // first so creating a new primary (e.g. every publish/regenerate cycle) doesn't just
    // stack up multiple PRIMARY badges instead of replacing the old one.
    //
    // Scoped by variant now that a photograph can name a colour: clearing on productId alone
    // would mean setting the primary shot of the red saree un-set the primary shot of the
    // blue one, and a shop with five colours could only ever have one primary between them.
    //
    // One transaction with the repeat check above: saves of the SAME photograph for the same colour queue behind
    // one another (a lock held for that photo only, released at commit), so three saves arriving together -- a
    // double tap, a slow network retrying -- see each other instead of each finding nothing and each saving.
    // Different photographs never wait for one another.
    const outcome = await prisma.$transaction(async (tx) => {
      if (known) {
        const key = `photo|${productId}|${data.variantId ?? ''}|${String(data.fileName)}|${Number(data.fileSize)}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
        const already = await tx.productImage.findFirst({
          where: { productId, variantId: data.variantId ?? null, generated: false, fileName: String(data.fileName), fileSize: Number(data.fileSize) },
          orderBy: { createdAt: 'asc' }
        });
        if (already) return { row: already, repeated: true };
      }
      if (imageData.isPrimary) {
        await tx.productImage.updateMany({
          where: { productId, variantId: imageData.variantId ?? null, isPrimary: true },
          data: { isPrimary: false }
        });
      }
      return { row: await tx.productImage.create({ data: imageData }), repeated: false };
    });

    if (outcome.repeated) {
      // The copy just uploaded is not needed: removed from storage unless something else uses it.
      if (data.storagePath && data.storagePath !== outcome.row.storagePath) {
        const used = await prisma.productImage.count({ where: { storagePath: data.storagePath } });
        if (used === 0) {
          const { error } = await supabase.storage.from('inventory-images').remove([data.storagePath]);
          if (error) console.warn('[images] could not remove a repeated upload; it stays as an unused file:', error.message);
        }
      }
      return outcome.row;
    }
    await markProductForShopify(productId);
    return outcome.row;
  }

  /**
   * Turn the shop's own photograph a quarter (or two, or three) to the right (30 Nov 2026, owner: "own uploaded pics
   * have no rotate option; if we rotate, it should turn here and in the shop").
   *
   * The FILE is turned, not just the picture on one screen: the online shop, Shopify, the till and the photo studio all
   * read the same file. Turned upright by the camera's own note first (what the browser showed the owner), then by
   * the turns asked for, and stored under a NEW name -- so no shop page, phone or CDN keeps showing a cached sideways
   * copy. Every row sharing the file (one photo of the red saree is on red/S, red/M, red/L) moves together.
   *
   * The old file is KEPT: a photo job waiting in the queue holds its address (photo_jobs.sourceImageUrl), and
   * deleting it would end that job. An unused file costs a little storage; a job that cannot read its photo costs a
   * shoot.
   *
   * fileName and fileSize are kept as they were: they are how a second upload of the same camera file is recognised
   * as this photo (addImage), and after turning it still is this photo.
   *
   * Only the shop's own photographs: the studio's views are made upright.
   */
  async rotateImage(id: string, clientId: string, turns: number) {
    if (!Number.isInteger(turns) || turns < 1 || turns > 3) throw { statusCode: 400, message: 'Turn by 1, 2 or 3 quarter turns.' };
    const image = await imageRepository.findById(id, clientId);
    if (!image) throw { statusCode: 404, message: 'Image not found' };
    if (image.generated) throw { statusCode: 400, message: 'Only your own photos can be turned. The studio’s photos are already upright.' };
    if (!image.storagePath || !image.productId || !image.storagePath.startsWith(`${clientId}/`)) {
      throw { statusCode: 400, message: 'This photo cannot be turned here. Delete it and upload it again the right way up.' };
    }

    const { data: blob, error: readError } = await supabase.storage.from('inventory-images').download(image.storagePath);
    if (readError || !blob) {
      console.error('[images] rotate: could not read the photo:', readError?.message || 'no data');
      throw { statusCode: 502, message: 'The photo could not be turned just now. Please try again in a minute.' };
    }
    const input = Buffer.from(await blob.arrayBuffer());

    /*
     * Memory (1 Dec, live server crashed three times as a photo was turned and retried): decoding a 24-megapixel
     * original whole, twice, with mozjpeg, took ~290MB on top of the app -- more than the server has. Now the
     * photo is first brought down to TURN_MAX px on its longest side while it is read (JPEG shrinks on load, so
     * the full-size picture is never held), then turned: ~60MB. TURN_MAX is still about three times the largest
     * the shop shows. And one turn at a time in this process, so two presses cannot double it.
     */
    let output: Buffer, ext: string, contentType: string;
    const release = await heavySlot();   // one picture job at a time in the server (lib/heavyWork.ts)
    try {
      const sharp = (await import('sharp')).default;
      const meta = await sharp(input, { limitInputPixels: MAX_PIXELS }).metadata();
      const upright = await sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'error', pages: 1 })
        .autoOrient()
        .resize({ width: TURN_MAX, height: TURN_MAX, fit: 'inside', withoutEnlargement: true })
        .png({ compressionLevel: 1 })   // lossless hand-over to the turn: no second JPEG loss
        .toBuffer();
      const turned = sharp(upright, { limitInputPixels: MAX_PIXELS }).rotate(90 * turns);
      if (meta.format === 'png') { output = await turned.png({ compressionLevel: 9 }).toBuffer(); ext = 'png'; contentType = 'image/png'; }
      else if (meta.format === 'webp') { output = await turned.webp({ quality: 90 }).toBuffer(); ext = 'webp'; contentType = 'image/webp'; }
      else { output = await turned.jpeg({ quality: 90 }).toBuffer(); ext = 'jpg'; contentType = 'image/jpeg'; }
    } catch {
      throw { statusCode: 400, message: 'This photo could not be read to turn it. Delete it and upload it again.' };
    } finally {
      release();
    }

    const base = String(image.fileName || 'photo').replace(/\.[a-z0-9]+$/i, '').slice(0, 80);
    const storagePath = this.storagePathFor(clientId, image.productId, `${base}-turned.${ext}`);
    const { error: writeError } = await supabase.storage.from('inventory-images').upload(storagePath, output, { contentType, upsert: false });
    if (writeError) {
      console.error('[images] rotate: could not store the turned photo:', writeError.message);
      throw { statusCode: 502, message: 'The photo could not be turned just now. Please try again in a minute.' };
    }
    const url = supabase.storage.from('inventory-images').getPublicUrl(storagePath).data.publicUrl;

    // Only if the photo is still the one that was read: two turns pressed on two screens at once must not lose one.
    const moved = await prisma.productImage.updateMany({
      where: { storagePath: image.storagePath, url: image.url, product: { clientId } },
      data: { url, storagePath }
    });
    if (moved.count === 0) {
      await supabase.storage.from('inventory-images').remove([storagePath]).catch(() => undefined);
      throw { statusCode: 409, message: 'This photo was just changed. Please look at it again and turn it if it still needs it.' };
    }
    await markProductForShopify(image.productId);
    return prisma.productImage.findUnique({ where: { id } });
  }

  async getImages(productId: string, clientId: string) {
    return imageRepository.findManyByProduct(productId, clientId);
  }

  async updateImage(id: string, clientId: string, data: any) {
    const image = await imageRepository.findById(id, clientId);
    if (!image) throw { statusCode: 404, message: "Image not found" };

    if (data.isPrimary) {
      return prisma.$transaction(async (tx) => {
        // Same scoping as addImage: the primary of one colour is not the primary of another.
        await tx.productImage.updateMany({
          where: { productId: image.productId, variantId: image.variantId, isPrimary: true, id: { not: id } },
          data: { isPrimary: false }
        });
        return tx.productImage.update({ where: { id }, data });
      }).then(async (row) => { if (image.productId) await markProductForShopify(image.productId); return row; });
    }

    const updated = await imageRepository.update(id, data);
    if (image.productId) await markProductForShopify(image.productId);
    return updated;
  }

  /*
   * Which part of the saree a shop photo shows (owner 9 Dec, "add pallu photo mark"): the catalog studio otherwise
   * guesses the pallu. Kept in `slot` (plain text, meant to grow). One photo is stored once with a row per size, so the
   * mark goes on every row of that photo; a colour has one pallu photo, so marking another moves the mark. Only the
   * shop's own photos -- never a generated view, a blouse piece or the main drape.
   */
  async setImagePart(id: string, clientId: string, part: string | null) {
    const PARTS = ['pallu', 'border', 'work'];
    if (part !== null && !PARTS.includes(part)) throw { statusCode: 400, message: 'Choose pallu, border or work, or nothing.' };
    const image = await imageRepository.findById(id, clientId);
    if (!image || !image.productId) throw { statusCode: 404, message: 'Image not found' };
    if (image.generated) throw { statusCode: 400, message: 'Mark one of your own photos, not a view the studio made.' };
    if (image.slot && !PARTS.includes(image.slot)) throw { statusCode: 400, message: 'This photo is marked as the main saree or a piece already. Mark another photo of this saree.' };
    const productId = image.productId;
    // Every row of the same photo (same file), whichever size it sits on.
    const sameFile = { productId, ...(image.storagePath ? { storagePath: image.storagePath } : { url: image.url }) };
    await prisma.$transaction(async (tx) => {
      if (part === 'pallu') {
        // The colour this photo belongs to: its variant's colour (a photo with no colour counts for the whole product).
        const v = image.variantId ? await tx.productVariant.findUnique({ where: { id: image.variantId }, select: { colorName: true } }) : null;
        const sameColour = v?.colorName
          ? (await tx.productVariant.findMany({ where: { productId, colorName: { equals: v.colorName, mode: 'insensitive' } }, select: { id: true } })).map(x => x.id)
          : null;
        await tx.productImage.updateMany({
          where: { productId, slot: 'pallu', NOT: sameFile, ...(sameColour ? { variantId: { in: sameColour } } : { variantId: null }) },
          data: { slot: null }
        });
      }
      await tx.productImage.updateMany({ where: sameFile, data: { slot: part } });
    });
    return { part };
  }

  async deleteImage(id: string, clientId: string) {
    const image = await imageRepository.findById(id, clientId);
    if (!image) throw { statusCode: 404, message: "Image not found" };

    /*
     * The file goes only when the LAST row using it goes.
     *
     * storagePath is {clientId}/{productId}/{filename} WITHIN the inventory-images bucket -- it
     * carries no bucket-name prefix, so it is passed to .remove() as-is rather than split apart.
     *
     * One photograph of the red saree is registered against red/S, red/M and red/L -- the bytes
     * are uploaded once and three rows point at them. Removing the file as soon as any one of
     * those rows was deleted would blank the other two: the shop would delete red/M's copy and
     * watch red/S and red/L turn into broken images.
     *
     * Counted inside the same call that deletes the row, and deliberately BEFORE it: if another
     * row shares the path there is nothing to do, and if this was the last one the file is
     * removed after the row is gone, so a failure here leaves an orphaned file rather than a
     * row pointing at nothing. An orphan costs storage; a row pointing at nothing is a broken
     * picture on a shop's product page.
     */
    let sharedWith = 0;
    if (image.storagePath) {
      sharedWith = await prisma.productImage.count({
        where: { storagePath: image.storagePath, id: { not: id } }
      });
    }

    const deleted = await imageRepository.delete(id, clientId);

    if (image.storagePath && sharedWith === 0) {
      try {
        const { error } = await supabase.storage.from('inventory-images').remove([image.storagePath]);
        if (error) {
          console.error("Failed to delete from Supabase:", error);
        }
      } catch (err) {
        console.error("Supabase deletion error:", err);
      }
    }

    if (image.productId) await markProductForShopify(image.productId);
    return deleted;

  }
}

export const imageService = new ImageService();
