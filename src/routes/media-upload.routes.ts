import cors from 'cors';
import express, { Router } from 'express';
import sharp from 'sharp';
import { MEDIA_BUCKET, mediaStorage } from '../lib/mediaStorage';
import { pathFromUploadToken } from '../lib/uploadToken';

/**
 * PUT /api/v1/media/upload?token=... -- where a browser sends a photo when photos are kept on our own storage, which
 * it cannot reach itself. The address comes from createSignedUploadUrl (lib/mediaStorage.ts) and is the permission: it
 * names one file and works once, for 15 minutes. No login and no cookie is read, so any origin may use it, as it could
 * with Supabase's link; the Boutique app does.
 */
const TYPES: Record<string, string> = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heif: 'image/avif' };
/** The app shrinks photos to under 15 MB, the Boutique app to 10; a little more than either, and refused in words. */
const LIMIT = 20 * 1024 * 1024;
const no = (res: express.Response, status: number, message: string) => res.status(status).json({ success: false, message });

const router = Router();
router.use(cors({ origin: '*', credentials: false, methods: ['PUT'] }));
router.put('/upload', (req, res, next) => {
  // Before the photo itself is read: without a good link nobody can make the server take 20 MB.
  const path = pathFromUploadToken(req.query.token);
  if (!path) return no(res, 403, 'This upload link is too old. Please add the picture again.');
  if (Number(req.headers['content-length'] ?? 0) > LIMIT) return no(res, 413, 'That picture is too large. Choose one under 15 MB.');
  res.locals.path = path;
  return next();
}, express.raw({ type: () => true, limit: LIMIT }), async (req, res) => {
  // What the file is, not what it says it is: this address then shows it to the world.
  const meta = Buffer.isBuffer(req.body) ? await sharp(req.body).metadata().catch(() => null) : null;
  const type = TYPES[meta?.format ?? ''];
  if (!type || (meta!.format === 'heif' && meta!.compression !== 'av1')) return no(res, 415, 'That file is not a picture we can show. Use a JPEG, PNG or WebP picture.');
  const { error } = await mediaStorage.from(MEDIA_BUCKET).upload(res.locals.path, req.body, { contentType: type, upsert: false });
  if (!error) return res.json({ success: true });
  if (/already exists/.test(error.message)) return no(res, 409, 'This upload link was used already. Please add the picture again.');
  console.error('[media] an upload could not be saved:', error.message);
  return no(res, 502, 'The picture could not be saved just now. Please try again in a minute.');
});
export default router;
