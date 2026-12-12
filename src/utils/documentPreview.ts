import sharp from 'sharp';

/**
 * LOGICFY (owner, 2026-12-12): a PDF sent from logicfy's send screen carries a picture of its
 * first page and its page count in the Chatwoot message's
 * `content_attributes.logicfy_doc_preview = { image: "data:image/jpeg;base64,…", pages: N }`
 * (Chatwoot app/javascript/dashboard/routes/dashboard/logicfy/utils/pdfPreview.js). WhatsApp
 * shows a document's preview and "N pages" from the message itself (`jpegThumbnail`,
 * `pageCount`), so the gateway passes them on: the customer sees the PDF the way a PDF sent
 * from a phone looks.
 *
 * The picture rides inside the message, so it is kept small: at most THUMB_MAX_WIDTH wide,
 * JPEG. A phone-sent PDF on staging carried a 339x480 (~33 kB) one; ours is the page's top
 * strip, about 480x145 and a few kB.
 */
export type DocumentPreview = {
  jpegThumbnail: Buffer;
  thumbnailWidth: number;
  thumbnailHeight: number;
  pageCount?: number;
};

export const THUMB_MAX_WIDTH = 480;
// A strip of page 1 is ~10-40 kB as Chatwoot stores it; anything far bigger is not ours.
const MAX_SOURCE_BYTES = 512 * 1024;
const DATA_IMAGE = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i;

/** A positive whole page count, or undefined. */
export function parsePageCount(pages: unknown): number | undefined {
  const n = typeof pages === 'string' && /^\d+$/.test(pages.trim()) ? Number(pages) : pages;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 100000) return undefined;
  return n;
}

/** The raw bytes of a data:image URL, or null when it is anything else (a link, junk, too big). */
export function decodeDataImage(image: unknown): Buffer | null {
  if (typeof image !== 'string' || image.length > MAX_SOURCE_BYTES * 1.4) return null;
  const match = DATA_IMAGE.exec(image.trim());
  if (!match) return null;
  const bytes = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
  if (!bytes.length || bytes.length > MAX_SOURCE_BYTES) return null;
  return bytes;
}

/**
 * The document preview for a Chatwoot message's content_attributes, or null when it has none
 * or it is not usable. Never throws: a bad preview must not stop the file from being sent.
 */
export async function documentPreviewFromAttributes(contentAttributes: any): Promise<DocumentPreview | null> {
  const raw = contentAttributes?.logicfy_doc_preview;
  if (!raw || typeof raw !== 'object') return null;

  const pageCount = parsePageCount(raw.pages);
  const source = decodeDataImage(raw.image);
  if (!source) return null;

  try {
    const { data, info } = await sharp(source)
      .rotate()
      .resize({ width: THUMB_MAX_WIDTH, withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 70, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    return { jpegThumbnail: data, thumbnailWidth: info.width, thumbnailHeight: info.height, pageCount };
  } catch {
    return null;
  }
}
