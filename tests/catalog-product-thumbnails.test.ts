import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createRpcDispatcher } from '../src/mcp';
import {
  amazonDownscaledUrl,
  isAllowedImageUrl,
  isPlaceholderImageUrl,
  makeThumbnail,
  thumbnailCacheKey,
} from '../src/tools/athena_tools/tools/catalog/get_product_thumbnails/image';
import {
  buildThumbnailQuery,
  executeThumbnailTool,
  parseThumbnailInput,
  type ThumbnailToolDeps,
} from '../src/tools/athena_tools/tools/catalog/get_product_thumbnails/register';
import {
  pickImageUrl,
  summarizeThumbnailResult,
  type SnapshotImageRow,
} from '../src/tools/athena_tools/tools/catalog/get_product_thumbnails/service';
import { MemoryThumbnailStore } from '../src/tools/athena_tools/tools/catalog/get_product_thumbnails/store';

const URL_US = 'https://m.media-amazon.com/images/I/41BB5zk8NxL.jpg';
const URL_UK = 'https://m.media-amazon.com/images/I/710o4YUy-aL.jpg';
const PLACEHOLDER =
  'https://s3-neonpanel-prod-s3bucketneonpanelprod8e44ef42-17e9beh92h5j0.s3.us-east-1.amazonaws.com/public/placeholders/product.png';

const ROWS: SnapshotImageRow[] = [
  { child_asin: 'B08DJ652YL', country_code: 'US', inventory_id: 8882, asin_img_path: URL_US },
  { child_asin: 'B08DJ652YL', country_code: 'UK', inventory_id: '9479', asin_img_path: URL_UK },
  { child_asin: 'B000PLACE1', country_code: 'US', inventory_id: 7000, asin_img_path: PLACEHOLDER },
];

const context = { accessToken: 'a', userToken: 'u', scopes: [], subject: 's', payload: {} } as any;

function fakeDeps(overrides: Partial<ThumbnailToolDeps> = {}) {
  const store = new MemoryThumbnailStore(100);
  const rendered: string[] = [];
  const deps: ThumbnailToolDeps = {
    canAccess: async (companyId) => companyId === 106,
    loadRows: async () => ROWS,
    store: () => store,
    render: async (url, size) => {
      rendered.push(`${url}@${size}`);
      return Buffer.from(`jpeg:${url}:${size}`);
    },
    ...overrides,
  };
  return { deps, rendered };
}

test('input validation: 1-50 items, known sizes, well-formed keys', () => {
  const ok = parseThumbnailInput({ company_id: 106, items: [{ asin: 'b08dj652yl', marketplace: 'us' }] });
  assert.equal(ok.size, 96);
  assert.deepEqual(ok.items[0], { asin: 'B08DJ652YL', marketplace: 'US' });

  const fiftyOne = Array.from({ length: 51 }, () => ({ inventory_id: 1 }));
  assert.throws(() => parseThumbnailInput({ company_id: 106, items: fiftyOne }), /invalid_input/);
  assert.throws(() => parseThumbnailInput({ company_id: 106, items: [] }), /invalid_input/);
  assert.throws(
    () => parseThumbnailInput({ company_id: 106, items: [{ inventory_id: 1 }], size: 64 }),
    /invalid_input: size/,
  );
  assert.throws(() => parseThumbnailInput({ company_id: 106, items: [{ asin: "x' OR 1=1" }] }), /invalid_input/);
  assert.throws(
    () => parseThumbnailInput({ company_id: 106, items: [{ asin: 'B08DJ652YL', inventory_id: 1 }] }),
    /invalid_input/,
  );
});

test('SQL is scoped to the one company and carries only the requested keys', () => {
  const template = 'c={{company_id}} a={{asins_array}} i={{inventory_ids_array}}';
  const sql = buildThumbnailQuery(template, {
    company_id: 106,
    size: 96,
    items: [{ asin: 'B08DJ652YL', marketplace: 'US' }, { inventory_id: 9479 }],
  });
  assert.equal(
    sql,
    "c=106 a=CAST(['B08DJ652YL'] AS Array(String)) i=CAST([toInt64(9479)] AS Array(Int64))",
  );
  const empty = buildThumbnailQuery(template, { company_id: 5, size: 48, items: [{ inventory_id: 1 }] });
  assert.match(empty, /a=CAST\(\[\] AS Array\(String\)\)/);
});

test('pickImageUrl prefers the requested marketplace, falls back, and ignores placeholders', () => {
  assert.deepEqual(pickImageUrl({ asin: 'B08DJ652YL', marketplace: 'UK' }, ROWS), { found: true, url: URL_UK });
  assert.deepEqual(pickImageUrl({ asin: 'B08DJ652YL', marketplace: 'DE' }, ROWS), { found: true, url: URL_US });
  assert.deepEqual(pickImageUrl({ inventory_id: 9479 }, ROWS), { found: true, url: URL_UK });
  assert.deepEqual(pickImageUrl({ asin: 'B000PLACE1' }, ROWS), { found: true, url: null });
  assert.deepEqual(pickImageUrl({ asin: 'B0NOTHERE1' }, ROWS), { found: false, url: null });
});

test('image host allowlist, placeholder detection, Amazon downscale URL, cache key', () => {
  assert.equal(isAllowedImageUrl(URL_US), true);
  assert.equal(isAllowedImageUrl(PLACEHOLDER), true);
  assert.equal(isAllowedImageUrl('http://m.media-amazon.com/images/I/x.jpg'), false);
  assert.equal(isAllowedImageUrl('https://169.254.169.254/latest/meta-data'), false);
  assert.equal(isAllowedImageUrl('https://evil.example.com/m.media-amazon.com.jpg'), false);
  assert.equal(isPlaceholderImageUrl(PLACEHOLDER), true);
  assert.equal(isPlaceholderImageUrl(URL_US), false);
  assert.equal(
    amazonDownscaledUrl('https://m.media-amazon.com/images/I/41PaA+BHHfL.jpg', 192),
    'https://m.media-amazon.com/images/I/41PaA+BHHfL._SL192_.jpg',
  );
  assert.equal(amazonDownscaledUrl('https://m.media-amazon.com/images/I/41BB5zk8NxL._SL500_.jpg', 192), null);
  assert.equal(amazonDownscaledUrl(PLACEHOLDER, 192), null);
  assert.match(thumbnailCacheKey(URL_US, 96), /^thumbs\/[0-9a-f]{40}\/96\.jpg$/);
  assert.notEqual(thumbnailCacheKey(URL_US, 96), thumbnailCacheKey(URL_UK, 96));
});

test('makeThumbnail fits inside size x size on white and stays small', async () => {
  const wide = await sharp({
    create: { width: 1200, height: 400, channels: 4, background: { r: 200, g: 30, b: 30, alpha: 1 } },
  })
    .png()
    .toBuffer();
  for (const size of [48, 96, 160] as const) {
    const thumb = await makeThumbnail(wide, size);
    const meta = await sharp(thumb).metadata();
    assert.equal(meta.format, 'jpeg');
    assert.equal(meta.width, size);
    assert.equal(meta.height, size);
    assert.ok(thumb.length < 8 * 1024, `thumbnail at ${size}px is ${thumb.length} bytes`);
    // Corner is padding: white, not the red source.
    const { data } = await sharp(thumb).raw().extract({ left: 0, top: 0, width: 1, height: 1 }).toBuffer({
      resolveWithObject: true,
    });
    assert.ok(data[0] > 240 && data[1] > 240 && data[2] > 240);
  }
});

test('forbidden company fails the whole call before any lookup', async () => {
  let looked = false;
  const { deps } = fakeDeps({
    loadRows: async () => {
      looked = true;
      return ROWS;
    },
  });
  await assert.rejects(
    executeThumbnailTool({ company_id: 999, items: [{ asin: 'B08DJ652YL' }] }, context, deps),
    /forbidden/,
  );
  assert.equal(looked, false);
});

test('statuses per item, input order kept, second call served from cache', async () => {
  const { deps, rendered } = fakeDeps();
  const args = {
    company_id: 106,
    size: 48,
    items: [
      { asin: 'B0NOTHERE1' },
      { asin: 'B08DJ652YL', marketplace: 'US' },
      { asin: 'B000PLACE1' },
      { inventory_id: 8882 }, // same image as item 2: one render
    ],
  };

  const first = await executeThumbnailTool(args, context, deps);
  assert.deepEqual(
    first.items.map((i) => [i.status, i.source]),
    [
      ['not_found', undefined],
      ['ok', 'neonpanel'],
      ['not_found', undefined],
      ['ok', 'neonpanel'],
    ],
  );
  assert.deepEqual(first.items[1].key, { asin: 'B08DJ652YL', marketplace: 'US' });
  assert.equal(first.items[1].mime, 'image/jpeg');
  assert.equal(Buffer.from(first.items[1].data!, 'base64').toString(), `jpeg:${URL_US}:48`);
  assert.equal(first.items[1].image_url, URL_US);
  assert.ok(first.items[1].updated_at);
  assert.equal(first.items[0].data, undefined);
  assert.deepEqual(rendered, [`${URL_US}@48`]);

  const second = await executeThumbnailTool(args, context, deps);
  assert.equal(second.items[1].source, 'cache');
  assert.equal(second.items[3].source, 'cache');
  assert.equal(rendered.length, 1);
});

test('a failed render marks only that item as error', async () => {
  const { deps } = fakeDeps({
    render: async (url) => {
      if (url === URL_UK) throw new Error('Image download failed (HTTP 404).');
      return Buffer.from('ok');
    },
  });
  const out = await executeThumbnailTool(
    {
      company_id: 106,
      items: [
        { asin: 'B08DJ652YL', marketplace: 'UK' },
        { asin: 'B08DJ652YL', marketplace: 'US' },
      ],
    },
    context,
    deps,
  );
  assert.equal(out.items[0].status, 'error');
  assert.match(out.items[0].message!, /404/);
  assert.equal(out.items[1].status, 'ok');
});

test('text summary never contains image bytes', () => {
  const text = summarizeThumbnailResult({
    size: 96,
    items: [
      { key: { inventory_id: 1 }, status: 'ok', data: 'QUJDREVGR0g=' },
      { key: { inventory_id: 2 }, status: 'not_found' },
    ],
  });
  assert.match(text, /2 thumbnail\(s\) at 96 px: 1 ok, 1 not_found/);
  assert.ok(!text.includes('QUJDREVGR0g='));
});

test('tools/list: read-only, described as being for pages', async () => {
  const dispatcher = createRpcDispatcher();
  const response = await dispatcher.handle(
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    { token: 't', scopes: [], subject: 's', payload: {}, validatedToken: {} as any },
  );
  const tools = (response as any).result.tools as any[];
  const tool = tools.find((t) => t.name === 'catalog_get_product_thumbnails');
  assert.ok(tool, 'tool is listed');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.match(tool.description, /^For pages and apps, not for chat/);
  assert.equal(tool.inputSchema.properties.items.maxItems, 50);
});

test('tools/call: 51 items comes back as invalid_input', async () => {
  const dispatcher = createRpcDispatcher({ userTokenProvider: { getToken: async () => 'u' } as any });
  const response = await dispatcher.handle(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'catalog_get_product_thumbnails',
        arguments: { company_id: 106, items: Array.from({ length: 51 }, () => ({ inventory_id: 1 })) },
      },
    },
    { token: 't', scopes: [], subject: 's', payload: {}, validatedToken: {} as any },
  );
  const result = (response as any).result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /invalid_input: items/);
});
