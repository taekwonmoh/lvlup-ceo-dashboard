/**
 * Image checks for member photos.
 * EXIF (including GPS) is removed before anything is stored.
 * Images larger than 1600px on the long edge are refused so the client resizes first.
 * There is no native decoder in this Worker, so a thumbnail is the same object
 * when the stored image is already 480px or smaller.
 */

export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const MAX_EDGE = 1600;
export const THUMB_EDGE = 480;

const MIME = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'] as const;
export type PhotoMime = (typeof MIME)[number];
export type StoredMime = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic';

export type ImageOk = {
  ok: true;
  bytes: Buffer;
  contentType: StoredMime;
  width: number | null;
  height: number | null;
  exifStripped: true;
};

export type ImageNo = { ok: false; code: 'bad_type' | 'bad_image' | 'too_large' | 'resize_required' | 'gps_not_stripped'; message: string };

const GPS = /GPSLatitude|GPSLongitude|GPSAltitude|GPSInfo/i;

export function normalizeMime(value: string): PhotoMime | null {
  const mime = String(value || '').split(';')[0].trim().toLowerCase();
  if (mime === 'image/jpg') return 'image/jpeg';
  return (MIME as readonly string[]).includes(mime) ? mime as PhotoMime : null;
}

export function storedMime(mime: PhotoMime): StoredMime {
  return mime === 'image/heif' ? 'image/heic' : mime;
}

function containsGps(buf: Buffer): boolean {
  return GPS.test(buf.toString('latin1'));
}

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let i = 0; i < 8; i += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

export function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body) >>> 0, 8 + data.length);
  return out;
}

/** The notes in a JPEG that say how to show it: its shape, its colour profile, and how its colours are stored. */
const JPEG_KEEP: Record<number, string> = { 0xe0: 'JFIF\0', 0xe2: 'ICC_PROFILE\0', 0xee: 'Adobe' };

/** One picture and nothing after it. A phone can hide a second picture behind the first, with the place in it. */
function stripJpeg(input: Buffer): Buffer {
  if (input.length < 4 || input[0] !== 0xff || input[1] !== 0xd8) throw new Error('not_jpeg');
  const parts: Buffer[] = [input.subarray(0, 2)];
  let i = 2;
  while (i < input.length) {
    if (input[i] !== 0xff) throw new Error('not_jpeg');
    while (i < input.length && input[i] === 0xff) i += 1;
    if (i >= input.length) break;
    const marker = input[i];
    i += 1;
    if (marker === 0xd9) {
      parts.push(Buffer.from([0xff, 0xd9]));
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      parts.push(Buffer.from([0xff, marker]));
      continue;
    }
    if (i + 2 > input.length) throw new Error('not_jpeg');
    const len = input.readUInt16BE(i);
    if (len < 2 || i + len > input.length) throw new Error('not_jpeg');
    if (marker === 0xda) {
      // The picture itself runs to the next marker that is not part of it. More of the picture can follow.
      let end = i + len;
      while (end + 1 < input.length && !(input[end] === 0xff && input[end + 1] !== 0 && input[end + 1] !== 0xff && !(input[end + 1] >= 0xd0 && input[end + 1] <= 0xd7))) end += 1;
      if (end + 1 >= input.length) end = input.length;
      parts.push(Buffer.from([0xff, marker]), input.subarray(i, end));
      i = end;
      continue;
    }
    // Notes go: where and when it was taken, the camera, captions, comments. Only what the picture needs to look right stays.
    const note = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
    const name = JPEG_KEEP[marker];
    if (!note || (name && input.toString('latin1', i + 2, i + len).startsWith(name))) {
      parts.push(Buffer.from([0xff, marker]));
      parts.push(input.subarray(i, i + len));
    }
    i += len;
  }
  return Buffer.concat(parts);
}

function jpegSize(buf: Buffer): { width: number; height: number } | null {
  let i = 2;
  while (i + 1 < buf.length) {
    if (buf[i] !== 0xff) return null;
    while (i < buf.length && buf[i] === 0xff) i += 1;
    if (i >= buf.length) return null;
    const marker = buf[i];
    i += 1;
    if (marker === 0xda || marker === 0xd9) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (i + 2 > buf.length) return null;
    const len = buf.readUInt16BE(i);
    if (len < 2 || i + len > buf.length) return null;
    const sized = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
    if (sized && len >= 7) {
      return { height: buf.readUInt16BE(i + 3), width: buf.readUInt16BE(i + 5) };
    }
    i += len;
  }
  return null;
}

function stripPng(input: Buffer): { bytes: Buffer; width: number; height: number } {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (input.length < 24 || !input.subarray(0, 8).equals(sig)) throw new Error('not_png');
  const parts: Buffer[] = [sig];
  let i = 8;
  let width = 0;
  let height = 0;
  while (i + 12 <= input.length) {
    const len = input.readUInt32BE(i);
    const type = input.toString('ascii', i + 4, i + 8);
    const end = i + 12 + len;
    if (end > input.length) throw new Error('not_png');
    if (type === 'IHDR') {
      width = input.readUInt32BE(i + 8);
      height = input.readUInt32BE(i + 12);
    }
    const drop = type === 'eXIf' || type === 'tEXt' || type === 'zTXt' || type === 'iTXt' || type === 'tIME';
    if (!drop) parts.push(input.subarray(i, end));
    i = end;
    if (type === 'IEND') break;
  }
  if (!width || !height) throw new Error('not_png');
  return { bytes: Buffer.concat(parts), width, height };
}

function stripWebp(input: Buffer): { bytes: Buffer; width: number | null; height: number | null } {
  if (input.length < 12 || input.toString('ascii', 0, 4) !== 'RIFF' || input.toString('ascii', 8, 12) !== 'WEBP') {
    throw new Error('not_webp');
  }
  const kept: Buffer[] = [];
  let i = 12;
  let width: number | null = null;
  let height: number | null = null;
  let image = false;
  while (i + 8 <= input.length) {
    const type = input.toString('ascii', i, i + 4);
    const size = input.readUInt32LE(i + 4);
    const end = i + 8 + size + (size % 2);
    if (i + 8 + size > input.length) throw new Error('not_webp');
    if (type === 'VP8X' && size >= 10) {
      width = 1 + input.readUIntLE(i + 12, 3);
      height = 1 + input.readUIntLE(i + 15, 3);
    }
    if (type === 'VP8X' || type === 'VP8 ' || type === 'VP8L') image = true;
    if (type !== 'EXIF' && type !== 'XMP ') kept.push(input.subarray(i, Math.min(end, input.length)));
    i = Math.min(end, input.length);
  }
  if (!image) throw new Error('not_webp');
  const body = Buffer.concat(kept);
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(4 + body.length, 4);
  head.write('WEBP', 8, 'ascii');
  return { bytes: Buffer.concat([head, body]), width, height };
}

function stripHeic(input: Buffer): Buffer {
  if (input.length < 12 || input.toString('ascii', 4, 8) !== 'ftyp') throw new Error('not_heic');
  const major = input.toString('ascii', 8, 12);
  if (!['heic', 'heif', 'mif1', 'msf1', 'heix', 'hevc', 'hevx'].includes(major)) throw new Error('not_heic');
  return rebuildBoxes(input, 0, input.length);
}

function rebuildBoxes(buf: Buffer, start: number, end: number): Buffer {
  const parts: Buffer[] = [];
  let i = start;
  while (i + 8 <= end) {
    let size = buf.readUInt32BE(i);
    const type = buf.toString('ascii', i + 4, i + 8);
    let header = 8;
    if (size === 1) {
      if (i + 16 > end) break;
      size = Number(buf.readBigUInt64BE(i + 8));
      header = 16;
    } else if (size === 0) size = end - i;
    if (!Number.isFinite(size) || size < header || i + size > end) break;
    const slice = buf.subarray(i, i + size);
    const dropType = type === 'Exif' || type === 'gps ' || type === 'GPS ';
    const drop = dropType || ((type === 'free' || type === 'skip') && containsGps(slice));
    if (!drop && type === 'meta' && header + 4 < size) {
      const childStart = i + header + 4;
      const children = rebuildBoxes(buf, childStart, i + size);
      const head = buf.subarray(i, childStart);
      const merged = Buffer.concat([head, children]);
      merged.writeUInt32BE(merged.length, 0);
      parts.push(merged);
    } else if (!drop) parts.push(slice);
    i += size;
  }
  return Buffer.concat(parts);
}

function magicOf(buf: Buffer): StoredMime | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') {
    const major = buf.toString('ascii', 8, 12);
    if (['heic', 'heif', 'mif1', 'msf1', 'heix', 'hevc', 'hevx'].includes(major)) return 'image/heic';
  }
  return null;
}

export function processImage(bytes: Buffer, contentType: string): ImageOk | ImageNo {
  if (bytes.length > MAX_PHOTO_BYTES) {
    return { ok: false, code: 'too_large', message: 'Photos must be 10 MB or smaller.' };
  }
  const mime = normalizeMime(contentType);
  if (!mime) return { ok: false, code: 'bad_type', message: 'Use a JPEG, PNG, HEIC, or WebP image.' };
  const expected = storedMime(mime);
  const magic = magicOf(bytes);
  if (!magic || magic !== expected) return { ok: false, code: 'bad_type', message: 'That file is not the image type it claims.' };
  try {
    let next = bytes;
    let width: number | null = null;
    let height: number | null = null;
    if (expected === 'image/jpeg') {
      next = stripJpeg(bytes);
      const size = jpegSize(next);
      width = size?.width ?? null;
      height = size?.height ?? null;
    } else if (expected === 'image/png') {
      const png = stripPng(bytes);
      next = png.bytes;
      width = png.width;
      height = png.height;
    } else if (expected === 'image/webp') {
      const webp = stripWebp(bytes);
      next = webp.bytes;
      width = webp.width;
      height = webp.height;
    } else {
      next = stripHeic(bytes);
    }
    if (containsGps(next)) {
      return { ok: false, code: 'gps_not_stripped', message: 'Location data is still in this photo. Export it again without location.' };
    }
    if ((width != null && width > MAX_EDGE) || (height != null && height > MAX_EDGE)) {
      return { ok: false, code: 'resize_required', message: 'Resize the photo so the long edge is 1600 pixels or less.' };
    }
    if (next.length > MAX_PHOTO_BYTES || next.length < 12) {
      return { ok: false, code: 'bad_image', message: 'That image could not be stored.' };
    }
    return { ok: true, bytes: next, contentType: expected, width, height, exifStripped: true };
  } catch {
    return { ok: false, code: 'bad_image', message: 'That image could not be read.' };
  }
}

export function sampleJpeg(opts?: { gps?: boolean; width?: number; height?: number }): Buffer {
  const width = opts?.width ?? 16;
  const height = opts?.height ?? 16;
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])];
  if (opts?.gps) {
    const payload = Buffer.from('Exif\0\0GPSLatitude', 'latin1');
    const seg = Buffer.alloc(2 + payload.length);
    seg.writeUInt16BE(seg.length, 0);
    payload.copy(seg, 2);
    parts.push(Buffer.from([0xff, 0xe1]), seg);
  }
  const sof = Buffer.alloc(11);
  sof.writeUInt16BE(11, 0);
  sof[2] = 8;
  sof.writeUInt16BE(height, 3);
  sof.writeUInt16BE(width, 5);
  sof[7] = 1;
  sof[8] = 1;
  sof[9] = 0x11;
  sof[10] = 0;
  parts.push(Buffer.from([0xff, 0xc0]), sof);
  parts.push(Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0xff, 0xd9]));
  return Buffer.concat(parts);
}

export function samplePng(opts?: { gps?: boolean; width?: number; height?: number }): Buffer {
  const width = opts?.width ?? 16;
  const height = opts?.height ?? 16;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
  ];
  if (opts?.gps) parts.push(pngChunk('tEXt', Buffer.from('GPSLatitude\0sandbox', 'latin1')));
  parts.push(pngChunk('IDAT', Buffer.from([0])));
  parts.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

export function sampleHeic(kind: 'exif' | 'mdat' = 'exif'): Buffer {
  const ftyp = Buffer.alloc(8 + 12);
  ftyp.writeUInt32BE(ftyp.length, 0);
  ftyp.write('ftyp', 4, 4, 'ascii');
  ftyp.write('heic', 8, 4, 'ascii');
  const payload = Buffer.from(kind === 'exif' ? 'GPSLatitude' : 'GPSLongitude', 'ascii');
  const box = Buffer.alloc(8 + payload.length);
  box.writeUInt32BE(box.length, 0);
  box.write(kind === 'exif' ? 'Exif' : 'mdat', 4, 4, 'ascii');
  payload.copy(box, 8);
  return Buffer.concat([ftyp, box]);
}

export function sampleWebp(): Buffer {
  const vp8x = Buffer.alloc(18);
  vp8x.write('VP8X', 0, 4, 'ascii');
  vp8x.writeUInt32LE(10, 4);
  vp8x.writeUIntLE(15, 12, 3);
  vp8x.writeUIntLE(15, 15, 3);
  const payload = Buffer.from('GPSLatitude', 'ascii');
  const exif = Buffer.alloc(8 + payload.length + (payload.length % 2));
  exif.write('EXIF', 0, 4, 'ascii');
  exif.writeUInt32LE(payload.length, 4);
  payload.copy(exif, 8);
  const body = Buffer.concat([vp8x, exif]);
  const out = Buffer.alloc(12 + body.length);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(4 + body.length, 4);
  out.write('WEBP', 8, 'ascii');
  body.copy(out, 12);
  return out;
}
