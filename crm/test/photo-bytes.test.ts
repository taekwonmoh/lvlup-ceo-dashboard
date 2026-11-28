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
