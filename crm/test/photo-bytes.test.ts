import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CrmError } from '../src/errors.ts';
import { handleMemberMedia } from '../src/photos.ts';
import { processImage, sampleHeic, sampleJpeg, samplePng, sampleWebp } from '../src/photo-bytes.ts';

test('exif gps is stripped and oversized images are refused', () => {
  const jpeg = processImage(sampleJpeg({ gps: true, width: 32, height: 24 }), 'image/jpeg');
  assert.equal(jpeg.ok, true);
  if (!jpeg.ok) return;
  assert.equal(jpeg.bytes.includes(Buffer.from('GPSLatitude')), false);
  assert.equal(jpeg.bytes[0], 0xff);
  assert.equal(jpeg.bytes[1], 0xd8);
  assert.equal(jpeg.width, 32);
  assert.equal(jpeg.height, 24);
  assert.equal(jpeg.exifStripped, true);

  const png = processImage(samplePng({ gps: true }), 'image/png');
  assert.equal(png.ok, true);
  if (!png.ok) return;
  assert.equal(png.bytes.includes(Buffer.from('GPSLatitude')), false);

  const webp = processImage(sampleWebp(), 'image/webp');
  assert.equal(webp.ok, true);
  if (!webp.ok) return;
  assert.equal(webp.bytes.includes(Buffer.from('GPSLatitude')), false);
  assert.equal(webp.width, 16);

  const heic = processImage(sampleHeic('exif'), 'image/heic');
  assert.equal(heic.ok, true);
  if (!heic.ok) return;
  assert.equal(heic.bytes.includes(Buffer.from('GPSLatitude')), false);

  const stuck = processImage(sampleHeic('mdat'), 'image/heic');
  assert.equal(stuck.ok, false);
  if (stuck.ok) return;
  assert.equal(stuck.code, 'gps_not_stripped');

  const wide = processImage(sampleJpeg({ width: 1601, height: 10 }), 'image/jpeg');
  assert.equal(wide.ok, false);
  if (wide.ok) return;
  assert.equal(wide.code, 'resize_required');

  const wrong = processImage(samplePng(), 'image/jpeg');
  assert.equal(wrong.ok, false);
  if (wrong.ok) return;
  assert.equal(wrong.code, 'bad_type');
});

test('a production database url is refused before any photo is stored', async () => {
  await assert.rejects(
    () => handleMemberMedia({
      method: 'GET',
      parts: ['v1', 'me', 'photos'],
      search: new URLSearchParams(),
      actor: null,
      body: {},
      pool: { query: async () => { throw new Error('should not query'); }, connect: async () => { throw new Error('should not connect'); } },
      env: { CRM_SUPABASE_URL: 'https://xxyndswrierztzdbjvrd.supabase.co' },
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'storage_blocked',
  );
});

test('a jpeg keeps one picture and its colours: no second picture, no caption, no camera notes', () => {
  const part = (marker: number, body: string) => { const bytes = Buffer.from(body, 'latin1'), head = Buffer.alloc(4); head[0] = 0xff; head[1] = marker; head.writeUInt16BE(bytes.length + 2, 2); return Buffer.concat([head, bytes]); };
  const one = sampleJpeg({ width: 32, height: 24 });
  const scan = one.length - 5; // where the picture data starts, before its end mark
  const data = Buffer.from([0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33]);
  const again = Buffer.concat([part(0xc4, 'TABLE'), Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]), Buffer.from([0x44])]);
  const second = Buffer.concat([one.subarray(0, 2), part(0xe1, 'Exif\0\0 taken at N 43 11 W 89 27'), one.subarray(2)]);
  const file = Buffer.concat([
    one.subarray(0, 2), part(0xe0, 'JFIF\0shape'), part(0xe2, 'ICC_PROFILE\0colours'), part(0xe2, 'MPF\0second'), part(0xed, 'Photoshop 3.0\0 1 Sample St, Waunakee'),
    part(0xe5, 'camera serial'), part(0xee, 'Adobe\0how'), part(0xfe, 'comment'), one.subarray(2, scan), data, again, one.subarray(one.length - 2), second,
  ]);
  const out = processImage(file, 'image/jpeg');
  assert.ok(out.ok);
  const text = out.bytes.toString('latin1');
  for (const gone of ['taken at', 'Sample St', 'camera serial', 'comment', 'MPF']) assert.equal(text.includes(gone), false, gone);
  for (const kept of ['JFIF\0shape', 'ICC_PROFILE\0colours', 'Adobe\0how', 'TABLE']) assert.equal(text.includes(kept), true, kept);
  assert.equal(out.bytes.includes(Buffer.concat([data, again, Buffer.from([0xff, 0xd9])])), true, 'the picture itself is untouched');
  assert.deepEqual([...out.bytes.subarray(-2)], [0xff, 0xd9]);
  assert.deepEqual([out.width, out.height], [32, 24]);
});
