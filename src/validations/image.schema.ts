import { z } from 'zod';
import { ProductImageType } from '@prisma/client';

export const createImageSchema = z.object({
  url: z.string().url("Must be a valid URL"),
  /**
   * Which colour this photograph is OF.
   *
   * The column has existed since the beginning and not one of the 54 images in the database
   * carries it -- every photo has only ever been attached to the product as a whole. For a
   * shop selling one saree in five colours that is the wrong grain: the Images tab shows a
   * single pile, and nothing says which colour still has no picture of it.
   *
   * Optional, because a shot of the fabric or the border genuinely belongs to the product
   * rather than to one colour.
   */
  variantId: z.string().uuid().optional(),
  imageType: z.nativeEnum(ProductImageType).default(ProductImageType.GALLERY),
  /**
   * Whether Try-On made this picture or the shop took it.
   *
   * Defaults to false, so every existing caller keeps registering photographs as the shop's
   * own -- which is what they are. The gallery lists a shop's own photograph before the
   * generated ones, because a real picture of the real garment is the better one to lead with.
   */
  generated: z.boolean().default(false),
  /** The flat-lay a generated view came from. Checked against this product before it is saved. */
  generatedFromId: z.string().uuid().optional(),
  /**
   * Which of the four generated views this is.
   *
   * A fixed list, so try-on can ask for "the front one" and get an answer rather than a guess.
   * Absent for a photograph the shop took itself -- those are not a view of anything.
   */
  // No back view since 29 Oct; one sent is refused rather than stored where nothing shows it.
  view: z.enum(['front', 'left', 'right']).optional(),
  /**
   * Which garment piece this photograph is, from the slot it was uploaded into.
   *
   * The wizard asks a saree shop for the drape and, optionally, the blouse piece, and used to
   * discard which was which -- so the four-view job took "the primary, or else the first", and a
   * shop that added the blouse first had the blouse sent as the saree.
   *
   * A closed list, because these are the slots the form offers; anything else is a typo, and a
   * typo here silently costs a generation.
   */
  // pallu / border / work: a part of the saree (9 Dec: Add product's own Pallu box), sent to the studio as that part.
  slot: z.enum(['saree', 'blouse', 'full-dress', 'top', 'top-front', 'top-back', 'bottom', 'pallu', 'border', 'work']).optional(),
  orderIndex: z.number().int().default(0),
  storagePath: z.string().optional(),
  fileName: z.string().optional(),
  fileSize: z.number().int().optional(),
  altText: z.string().optional(),
  isPrimary: z.boolean().default(false)
});

export const updateImageSchema = z.object({
  altText: z.string().optional(),
  isPrimary: z.boolean().optional(),
  orderIndex: z.number().int().optional(),
  /*
   * Moving a photograph between "shown in the shop" and "kept as a reference".
   *
   * A product whose views Try-On generated keeps the flat-lay it was generated from as
   * RAW_UPLOAD, and the shop shows only COVER and GALLERY -- so five photographs here are four
   * online, correctly. A merchant who wants that fifth one shown after all had no way to say so:
   * the type could be set when a photograph was created and never afterwards.
   */
  imageType: z.nativeEnum(ProductImageType).optional()
});
