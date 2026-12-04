import { createHash } from 'node:crypto';
import sharp from 'sharp';

export const THUMBNAIL_SIZES = [48, 96, 160] as const;
export type ThumbnailSize = (typeof THUMBNAIL_SIZES)[number];

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 6000;

/**
 * Hosts we are willing to download product images from. The URLs come from our own
 * snapshot table, but we still refuse anything else so the server can never be made
 * to fetch internal addresses.
 */
const ALLOWED_HOST_SUFFIXES = ['.media-amazon.com', '.ssl-images-amazon.com', '.amazonaws.com'];

export function isAllowedImageUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return ALLOWED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** NeonPanel stores a generic placeholder for items with no real image. */
export function isPlaceholderImageUrl(raw: string): boolean {
  return /\/placeholders\//i.test(raw);
}

/**
 * Amazon's image CDN serves a downscaled copy when the file name carries a size token
 * (`71xNGC541NL.jpg` → `71xNGC541NL._SL320_.jpg`). Fetching that instead of the full
 * 1500 px original cuts the download by 10–50×. Returns null for non-Amazon URLs or
 * URLs that already carry a token.
 */
export function amazonDownscaledUrl(raw: string, edge: number): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!url.hostname.toLowerCase().endsWith('.media-amazon.com')) return null;
  const match = url.pathname.match(/^(.*\/images\/I\/[^/.]+)\.(jpg|jpeg|png)$/i);
  if (!match) return null;
  url.pathname = `${match[1]}._SL${edge}_.${match[2]}`;
  return url.toString();
}

export function thumbnailCacheKey(imageUrl: string, size: ThumbnailSize): string {
  const hash = createHash('sha1').update(imageUrl).digest('hex');
  return `thumbs/${hash}/${size}.jpg`;
}

async function fetchBytes(url: string): Promise<Buffer> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: 'error',
    headers: { Accept: 'image/*' },
  });
  if (!res.ok) {
    throw new Error(`Image download failed (HTTP ${res.status}).`);
  }
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > MAX_SOURCE_BYTES) {
    throw new Error('Image is too large to thumbnail.');
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_SOURCE_BYTES) {
    throw new Error('Image is too large to thumbnail.');
  }
  return buf;
}

/** Downloads the source image, preferring Amazon's downscaled variant. */
export async function downloadSourceImage(imageUrl: string, size: ThumbnailSize): Promise<Buffer> {
  if (!isAllowedImageUrl(imageUrl)) {
    throw new Error('Image host is not allowed.');
  }
  // Ask for 2× the target edge so the resize still has detail to work with.
  const small = amazonDownscaledUrl(imageUrl, size * 2);
  if (small) {
    try {
      return await fetchBytes(small);
    } catch {
      // Fall back to the original URL below.
    }
  }
  return fetchBytes(imageUrl);
}

/** Fits the image inside size×size on a white square and encodes it as JPEG. */
export async function makeThumbnail(source: Buffer, size: ThumbnailSize): Promise<Buffer> {
  return sharp(source, { failOn: 'none' })
    .rotate()
    .resize(size, size, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .jpeg({ quality: 80, mozjpeg: true })
    .toBuffer();
}
