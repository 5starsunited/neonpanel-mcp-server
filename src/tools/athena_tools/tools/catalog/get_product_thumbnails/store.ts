import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { config } from '../../../../../config';
import { logger } from '../../../../../logging/logger';

export type StoredThumbnail = { bytes: Buffer; updatedAt: string };

export interface ThumbnailStore {
  get(key: string): Promise<StoredThumbnail | null>;
  put(key: string, bytes: Buffer, imageUrl: string): Promise<StoredThumbnail>;
}

/** Small LRU on a Map: insertion order is recency order. */
export class MemoryThumbnailStore implements ThumbnailStore {
  private readonly entries = new Map<string, StoredThumbnail>();

  constructor(private readonly maxItems: number) {}

  async get(key: string): Promise<StoredThumbnail | null> {
    const hit = this.entries.get(key);
    if (!hit) return null;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  async put(key: string, bytes: Buffer): Promise<StoredThumbnail> {
    const entry = { bytes, updatedAt: new Date().toISOString() };
    this.remember(key, entry);
    return entry;
  }

  remember(key: string, entry: StoredThumbnail): void {
    if (this.maxItems <= 0) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxItems) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

/**
 * Memory first, then S3. S3 failures are logged and treated as a miss (on get) or
 * ignored (on put): a broken cache must never fail the tool.
 */
export class S3ThumbnailStore implements ThumbnailStore {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
    private readonly memory: MemoryThumbnailStore,
  ) {}

  async get(key: string): Promise<StoredThumbnail | null> {
    const cached = await this.memory.get(key);
    if (cached) return cached;
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      if (!res.Body) return null;
      const bytes = Buffer.from(await res.Body.transformToByteArray());
      const entry = {
        bytes,
        updatedAt: (res.LastModified ?? new Date()).toISOString(),
      };
      this.memory.remember(key, entry);
      return entry;
    } catch (error) {
      const name = (error as { name?: string })?.name;
      if (name !== 'NoSuchKey' && name !== 'NotFound') {
        logger.warn({ err: error, key }, 'Thumbnail S3 read failed; treating as cache miss');
      }
      return null;
    }
  }

  async put(key: string, bytes: Buffer, imageUrl: string): Promise<StoredThumbnail> {
    const entry = await this.memory.put(key, bytes);
    try {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: bytes,
          ContentType: 'image/jpeg',
          CacheControl: 'public, max-age=31536000, immutable',
          // S3 metadata must be US-ASCII; image URLs are, but cap the length.
          Metadata: { 'source-url': imageUrl.slice(0, 1024) },
        }),
      );
    } catch (error) {
      logger.warn({ err: error, key }, 'Thumbnail S3 write failed; kept in memory only');
    }
    return entry;
  }
}

let defaultStore: ThumbnailStore | undefined;

export function getDefaultThumbnailStore(): ThumbnailStore {
  if (defaultStore) return defaultStore;
  const memory = new MemoryThumbnailStore(config.thumbnails.memoryCacheItems);
  const bucket = config.thumbnails.bucket;
  defaultStore = bucket ? new S3ThumbnailStore(new S3Client({}), bucket, memory) : memory;
  return defaultStore;
}
