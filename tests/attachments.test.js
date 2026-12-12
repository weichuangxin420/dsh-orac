import { test } from 'node:test';
import assert from 'node:assert/strict';

import { readFileBlock, readImageBlock } from '../host/attachments.js';

const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

test('readImageBlock resolves DSH durable ImageAttachmentRef via readImageRequest and falls back to readImage', async () => {
  const ref = { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', bytes: PNG_BYTES.length, width: 100, height: 80, name: 'shot.png' };

  // 1. Prefers readImageRequest with bounded target.
  let seenTarget = null;
  const storeReq = {
    async readImageRequest(r, target) {
      assert.strictEqual(r, ref);
      seenTarget = target;
      return { data: new Uint8Array(PNG_BYTES), mediaType: 'image/jpeg', width: 100, height: 80 };
    },
  };
  const projected = await readImageBlock(storeReq, { type: 'image', attachment: ref });
  assert.equal(projected.kind, 'image');
  assert.equal(projected.image.mimeType, 'image/jpeg');
  assert.equal(projected.image.data, PNG_BYTES.toString('base64'));
  assert.equal(projected.image.name, 'shot.png');
  assert.ok(seenTarget.maxBytes <= 3_000_000);

  // 2. Falls back cleanly to readImage when readImageRequest throws or is unsupported.
  const storeFallback = {
    async readImageRequest() { throw new Error('ATTACHMENT_PROJECTION_UNSUPPORTED'); },
    async readImage(r) {
      assert.strictEqual(r, ref);
      return { ref, data: new Uint8Array(PNG_BYTES) };
    },
  };
  const stored = await readImageBlock(storeFallback, { type: 'image', attachment: ref });
  assert.equal(stored.kind, 'image');
  assert.equal(stored.image.mimeType, 'image/png');
  assert.equal(stored.image.data, PNG_BYTES.toString('base64'));

  // 3. Offloaded image yields a clean text placeholder without reading bytes.
  const storeOffload = {
    imageHostPath: () => '/Users/demo/.dsh/attachments/v1/objects/aa.png',
    readImage: () => assert.fail('must not read offloaded image bytes'),
  };
  const offloaded = await readImageBlock(storeOffload, { type: 'image', attachment: ref, offloaded: true });
  assert.equal(offloaded.kind, 'text');
  assert.match(offloaded.text, /图片已卸载/);
  assert.match(offloaded.text, /shot\.png/);

  // 4. Inline base64 image still works for legacy/test callers.
  const inline = await readImageBlock(undefined, { type: 'image', mediaType: 'image/webp', data: 'AQID' });
  assert.deepEqual(inline, { kind: 'image', image: { type: 'image', mimeType: 'image/webp', data: 'AQID' } });
});

test('readFileBlock reads UTF-8 files via DSH readFileStream and falls back to fileHostPath for binary or large files', async () => {
  const txtRef = { attachmentId: 'sha256:' + 'b'.repeat(64), name: 'notes.md', bytes: 11 };
  const store = {
    async *readFileStream(r) {
      if (r === txtRef) {
        yield Buffer.from('hello ');
        yield Buffer.from('world');
        return;
      }
      yield Buffer.from([0x00, 0x01, 0x02]);
    },
    fileHostPath: r => `/cache/${r.name}`,
  };

  const inlined = await readFileBlock(store, { type: 'file', attachment: txtRef });
  assert.match(inlined, /\[附件: notes\.md\]/);
  assert.match(inlined, /hello world/);

  const binRef = { attachmentId: 'sha256:' + 'c'.repeat(64), name: 'archive.bin', bytes: 3 };
  const binText = await readFileBlock(store, { type: 'file', attachment: binRef });
  assert.match(binText, /\[附件文件: archive\.bin \(3 bytes\), 路径: \/cache\/archive\.bin\]/);
});
