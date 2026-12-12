/* Run with: npx tsx test/documentPreview.test.ts */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import sharp from 'sharp';

import {
  decodeDataImage,
  documentPreviewFromAttributes,
  parsePageCount,
  THUMB_MAX_WIDTH,
} from '../src/utils/documentPreview';

async function stripDataUrl(width = 660, height = 200, format: 'jpeg' | 'png' = 'jpeg') {
  const img = sharp({ create: { width, height, channels: 3, background: '#d0d0d0' } });
  const bytes = await (format === 'png' ? img.png() : img.jpeg()).toBuffer();
  return `data:image/${format};base64,${bytes.toString('base64')}`;
}

test('a 660x200 page strip becomes a small JPEG thumbnail with the page count', async () => {
  const preview = await documentPreviewFromAttributes({
    logicfy_doc_preview: { image: await stripDataUrl(), pages: 7 },
  });
  assert.ok(preview);
  assert.equal(preview.thumbnailWidth, THUMB_MAX_WIDTH);
  assert.equal(preview.thumbnailHeight, Math.round((200 * THUMB_MAX_WIDTH) / 660));
  assert.equal(preview.pageCount, 7);
  assert.equal(preview.jpegThumbnail[0], 0xff); // JPEG start-of-image
  assert.equal(preview.jpegThumbnail[1], 0xd8);
  assert.ok(preview.jpegThumbnail.length < 20 * 1024);
});

test('a PNG strip is turned into JPEG; a small one is not enlarged', async () => {
  const preview = await documentPreviewFromAttributes({
    logicfy_doc_preview: { image: await stripDataUrl(300, 100, 'png'), pages: '2' },
  });
  assert.equal(preview?.thumbnailWidth, 300);
  assert.equal(preview?.jpegThumbnail[0], 0xff);
  assert.equal(preview?.pageCount, 2);
});

test('no preview, a link or junk is ignored', async () => {
  assert.equal(await documentPreviewFromAttributes(undefined), null);
  assert.equal(await documentPreviewFromAttributes({}), null);
  assert.equal(await documentPreviewFromAttributes({ logicfy_doc_preview: 'x' }), null);
  assert.equal(
    await documentPreviewFromAttributes({ logicfy_doc_preview: { image: 'https://example.com/a.jpg', pages: 3 } }),
    null,
  );
  assert.equal(
    await documentPreviewFromAttributes({ logicfy_doc_preview: { image: 'data:image/jpeg;base64,bm90IGFuIGltYWdl' } }),
    null,
  );
  assert.equal(decodeDataImage('data:text/html;base64,PGI+'), null);
});

test('only a positive whole page count is kept', () => {
  assert.equal(parsePageCount(1), 1);
  assert.equal(parsePageCount('12'), 12);
  assert.equal(parsePageCount(0), undefined);
  assert.equal(parsePageCount(-3), undefined);
  assert.equal(parsePageCount(2.5), undefined);
  assert.equal(parsePageCount('3 pages'), undefined);
  assert.equal(parsePageCount(null), undefined);
});

test('a preview without a page count still carries the picture', async () => {
  const preview = await documentPreviewFromAttributes({ logicfy_doc_preview: { image: await stripDataUrl() } });
  assert.ok(preview?.jpegThumbnail.length);
  assert.equal(preview?.pageCount, undefined);
});
