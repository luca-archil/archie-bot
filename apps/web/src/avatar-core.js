/**
 * A bot's picture, the pure part: no queue, no clock. It runs inside a worker thread (avatar.js), never in the web process.
 * A bot's picture. What comes in is a PNG or a JPEG, told by its first bytes (not its name or type), at most 1 MB, with
 * a size read from its header before anything is decoded. What goes out is always the same kind of file: a 512x512 PNG
 * made here from the pixels alone, so no metadata, no trailing bytes and no second format survives.
 */
import { crc32, inflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';

export const AVATAR_BYTES = 1024 * 1024;
export const AVATAR_SIDE = 512;
export const SIDE_MAX = 4096;
/** Most pixels a picture may have: 8 million is about 2800x2800, plenty for a 512 square. A decode holds a few copies of its pixels (inflated rows, RGBA, a resize), so this is what bounds its memory. */
export const PIXELS_MAX = 8_000_000;

/** Why a picture was refused: 'bad_image' (not a picture we take) or 'image_too_big'. */
export class ImageRefused extends Error {
  constructor(code) { super(code); this.name = 'ImageRefused'; this.code = code; }
}
const refuse = (code = 'bad_image') => { throw new ImageRefused(code); };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);


const SAMPLES = { 0: [1, [1, 2, 4, 8]], 2: [3, [8]], 3: [1, [1, 2, 4, 8]], 4: [2, [8]], 6: [4, [8]] };

/**
 * Walk a PNG chunk by chunk before anything decodes it: one IHDR first, then chunks that each pass their checksum, IDATs
 * side by side, one IEND last and nothing after. Not interlaced and not 16-bit. Gives the size, the bytes the pixels can
 * take at most when inflated, and the IDATs joined.
 */
function pngHeader(bytes) {
  let at = 8;
  let ihdr = null;
  const idat = [];
  let lastType = '';
  let ended = false;
  while (at < bytes.length) {
    if (ended || at + 12 > bytes.length) refuse();
    const length = bytes.readUInt32BE(at);
    if (length > bytes.length) refuse();
    const end = at + 12 + length;
    if (end > bytes.length) refuse();
    const type = bytes.toString('latin1', at + 4, at + 8);
    if (crc32(bytes.subarray(at + 4, at + 8 + length)) !== bytes.readUInt32BE(at + 8 + length)) refuse();
    if (!ihdr) {
      if (type !== 'IHDR' || length !== 13) refuse();
      ihdr = bytes.subarray(at + 8, at + 21);
    } else if (type === 'IHDR') refuse();
    else if (type === 'IDAT') {
      if (idat.length && lastType !== 'IDAT') refuse();
      idat.push(bytes.subarray(at + 8, at + 8 + length));
    } else if (type === 'IEND') { if (length !== 0 || !idat.length) refuse(); ended = true; }
    lastType = type;
    at = end;
  }
  if (!ended) refuse();
  const width = ihdr.readUInt32BE(0); const height = ihdr.readUInt32BE(4);
  const [samples, depths] = SAMPLES[ihdr[9]] ?? [];
  if (!samples || !depths.includes(ihdr[8]) || ihdr[10] !== 0 || ihdr[11] !== 0 || ihdr[12] !== 0) refuse(); // interlaced, 16-bit or a method we don't know
  if (!width || !height || width > SIDE_MAX || height > SIDE_MAX || width * height > PIXELS_MAX) refuse('image_too_big');
  return { kind: 'png', width, height, most: height * (1 + Math.ceil((width * samples * ihdr[8]) / 8)), idat: Buffer.concat(idat) };
}

/** Width and height from the header, or null. The size comes before any decoding so that a small file can't ask for a huge one. */
function sizeOf(bytes) {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return pngHeader(bytes);
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) { at += 1; continue; }
      const marker = bytes[at + 1];
      if (marker === 0xff) { at += 1; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        if (marker !== 0xc0 && marker !== 0xc1) refuse(); // progressive, lossless and arithmetic files cost more than we can bound
        return { kind: 'jpeg', height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
      at += 2 + bytes.readUInt16BE(at + 2);
    }
  }
  return null;
}

/** The pixels of the picture as RGBA, or a refusal. */
function decode(bytes) {
  const size = sizeOf(bytes);
  if (!size || !size.width || !size.height) refuse();
  if (size.width > SIDE_MAX || size.height > SIDE_MAX || size.width * size.height > PIXELS_MAX) refuse('image_too_big');
  try {
    if (size.kind === 'png') {
      try { inflateSync(size.idat, { maxOutputLength: size.most }); } catch { refuse(); } // a bomb, or not a picture: refused before the parser sees it
      const image = PNG.sync.read(bytes, { checkCRC: true });
      return { width: image.width, height: image.height, data: image.data };
    }
    if (bytes.lastIndexOf(Buffer.from([0xff, 0xd9])) < 0) refuse(); // no end of image: cut short
    const image = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 8, maxMemoryUsageInMB: 100 });
    if (image.width !== size.width || image.height !== size.height) refuse();
    return { width: image.width, height: image.height, data: image.data };
  } catch (error) {
    if (error instanceof ImageRefused) throw error;
    return refuse();
  }
}

/** The middle square of the picture, as 512x512 RGBA: averaged when it shrinks, smoothed when it grows. */
function square({ width, height, data }) {
  const side = Math.min(width, height);
  const left = Math.floor((width - side) / 2);
  const top = Math.floor((height - side) / 2);
  const out = Buffer.alloc(AVATAR_SIDE * AVATAR_SIDE * 4);
  const scale = side / AVATAR_SIDE;
  const pixel = (x, y, c) => data[((top + y) * width + left + x) * 4 + c];
  for (let y = 0; y < AVATAR_SIDE; y++) {
    for (let x = 0; x < AVATAR_SIDE; x++) {
      const at = (y * AVATAR_SIDE + x) * 4;
      if (scale > 1) {
        const x0 = Math.floor(x * scale); const x1 = Math.max(x0 + 1, Math.min(side, Math.ceil((x + 1) * scale)));
        const y0 = Math.floor(y * scale); const y1 = Math.max(y0 + 1, Math.min(side, Math.ceil((y + 1) * scale)));
        for (let c = 0; c < 4; c++) {
          let sum = 0;
          for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) sum += pixel(xx, yy, c);
          out[at + c] = Math.round(sum / ((x1 - x0) * (y1 - y0)));
        }
      } else {
        const fx = Math.min(side - 1, Math.max(0, (x + 0.5) * scale - 0.5)); const fy = Math.min(side - 1, Math.max(0, (y + 0.5) * scale - 0.5));
        const x0 = Math.floor(fx); const y0 = Math.floor(fy);
        const x1 = Math.min(side - 1, x0 + 1); const y1 = Math.min(side - 1, y0 + 1);
        const tx = fx - x0; const ty = fy - y0;
        for (let c = 0; c < 4; c++) {
          const top2 = pixel(x0, y0, c) * (1 - tx) + pixel(x1, y0, c) * tx;
          const bottom = pixel(x0, y1, c) * (1 - tx) + pixel(x1, y1, c) * tx;
          out[at + c] = Math.round(top2 * (1 - ty) + bottom * ty);
        }
      }
    }
  }
  return out;
}

const encode = (data, colorType) => PNG.sync.write({ width: AVATAR_SIDE, height: AVATAR_SIDE, data }, { colorType, inputColorType: 6, inputHasAlpha: true });

/**
 * @param {Buffer} bytes  the uploaded file
 * @returns {Buffer} a 512x512 PNG. Throws ImageRefused.
 */
export function makeAvatar(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) refuse();
  if (bytes.length > AVATAR_BYTES) refuse('image_too_big');
  const rgba = square(decode(bytes));
  const opaque = rgba.every((v, i) => i % 4 !== 3 || v === 255);
  let png = encode(rgba, opaque ? 2 : 6);
  if (png.length > AVATAR_BYTES) { // a picture that doesn't pack: kept as RGB, on white where it was clear
    for (let i = 0; i < rgba.length; i += 4) for (let c = 0; c < 3; c++) rgba[i + c] = Math.round((rgba[i + c] * rgba[i + 3] + 255 * (255 - rgba[i + 3])) / 255);
    png = encode(rgba, 2);
  }
  if (png.length > AVATAR_BYTES) refuse('image_too_big');
  return png;
}
