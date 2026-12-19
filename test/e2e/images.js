// Pictures for the persona tests, made here byte by byte (no image library), including the bad ones.
import { crc32, deflateSync } from 'node:zlib';

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const head = Buffer.alloc(4); head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
};
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A valid RGB PNG. `extra`: more chunks before the data (a text chunk with a note, say). `claim`: the size the header says. */
export function png({ width = 64, height = 64, extra = [], claim, trailing = Buffer.alloc(0), rows } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(claim?.[0] ?? width, 0); header.writeUInt32BE(claim?.[1] ?? height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const line = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x7f)]);
  const raw = rows ?? Buffer.concat(Array.from({ length: height }, () => line));
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), ...extra, chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)), trailing]);
}
export const textChunk = (key, value) => chunk('tEXt', Buffer.from(`${key}\0${value}`));

/** A truthful PNG of 4000 x 10000 (40 million pixels, 120 MB decoded) that deflates to about 120 KB: small to send, large to open. */
export const decodedBomb = () => png({ width: 4000, height: 10000 });
/** A PNG over 1 MB (random-looking data, so it doesn't compress under the limit). */
export function bigPng(bytes = 1_048_577) {
  const noise = Buffer.alloc(bytes + 4096);
  for (let i = 0; i < noise.length; i += 1) noise[i] = (i * 2654435761) >>> 24;
  return Buffer.concat([png({ extra: [chunk('prVt', noise)] })]);
}
/** A real 40 x 20 JPEG (made with ImageMagick), kept here so no tool is needed. */
const BASE_JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAUACgDASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAAAAQG/8QAFxABAQEBAAAAAAAAAAAAAAAAABMBEv/EABYBAQEBAAAAAAAAAAAAAAAAAAAGBP/EABkRAAIDAQAAAAAAAAAAAAAAAAABEhVhUf/aAAwDAQACEQMRAD8AzVSqKpVuqMKe00tqVRVKlRgtNLaiKoVGC00l6060FvFcI+THWnWgRXBJjrQCK4JM/9k=', 'base64');
/** A real JPEG with an EXIF segment after its first bytes and `trailing` after its end. Decoders that take it must drop both. */
export function jpeg({ exif = 'GPS 52.0 4.3', trailing = '' } = {}) {
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, 0]), Buffer.from(`Exif\0\0${exif}`)]); app1.writeUInt16BE(app1.length - 2, 2);
  return Buffer.concat([BASE_JPEG.subarray(0, 2), app1, BASE_JPEG.subarray(2), Buffer.from(trailing)]);
}
/** The same JPEG whose header says another size: what a decoder must not believe or allocate for. */
export function jpegClaiming(width, height) {
  const b = Buffer.from(BASE_JPEG);
  const at = b.indexOf(Buffer.from([0xff, 0xc0]));
  b.writeUInt16BE(height, at + 5); b.writeUInt16BE(width, at + 7);
  return b;
}
export const svg = () => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><script>fetch("https://evil.example/")</script><rect width="64" height="64"/></svg>');
export const gif = () => Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;', 'binary');
export const webp = () => Buffer.concat([Buffer.from('RIFF'), Buffer.from([30, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(40)]);
export const truncated = () => png().subarray(0, 60);

/** What the PNG a person gets back looks like: signature, width, height, and the chunk names. */
export function inspect(bytes) {
  const b = Buffer.from(bytes);
  if (!b.subarray(0, 8).equals(SIGNATURE)) return { valid: false };
  const chunks = [];
  let at = 8;
  while (at + 12 <= b.length) { const len = b.readUInt32BE(at); chunks.push(b.toString('latin1', at + 4, at + 8)); at += 12 + len; if (chunks.at(-1) === 'IEND') break; }
  return { valid: chunks[0] === 'IHDR' && chunks.at(-1) === 'IEND', width: b.readUInt32BE(16), height: b.readUInt32BE(20), chunks, trailing: b.length - at };
}
