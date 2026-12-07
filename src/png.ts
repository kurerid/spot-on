import { crc32, inflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { MAX_IMAGE_PIXELS, MAX_IMAGE_SIDE } from './config/schema.js';
import { DesignError } from './errors.js';
import { MiB } from './files.js';

export const PNG_LIMIT = 80 * MiB;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const metadataKey = Buffer.from('design-compare\0', 'ascii');

export interface Dimensions {
  width: number;
  height: number;
}
export interface Image extends Dimensions {
  data: Buffer;
}

export function fitsImage({ width, height }: Dimensions) {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0
    && width <= MAX_IMAGE_SIDE && height <= MAX_IMAGE_SIDE && width * height <= MAX_IMAGE_PIXELS;
}

export function assertImageSize(size: Dimensions, label: string) {
  if (!fitsImage(size)) {
    throw new DesignError('IMAGE_LIMIT',
      `${label} is ${size.width}×${size.height}. Limit: ${MAX_IMAGE_SIDE} per side and ${MAX_IMAGE_PIXELS} pixels.`);
  }
}

export function decodePng(bytes: Buffer, label: string): Image {
  if (bytes.length > PNG_LIMIT) throw new DesignError('FILE_LIMIT', `${label} exceeds 80 MiB.`);
  if (!bytes.subarray(0, 8).equals(signature)) {
    throw new DesignError('PNG_FORMAT', `${label} must be a PNG image.`);
  }
  if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') {
    throw new DesignError('PNG_CORRUPT', `${label} has an invalid PNG header.`);
  }
  assertImageSize({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }, label);
  try {
    const interlaced = bytes[28] === 1;
    const idat: Buffer[] = [];
    for (const chunk of pngChunks(bytes)) {
      if (interlaced && chunk.type === 'IDAT') idat.push(chunk.payload);
    }
    if (interlaced) {
      // PNGJS bounds non-interlaced inflation. Preflight Adam7 streams too.
      const width = bytes.readUInt32BE(16);
      const height = bytes.readUInt32BE(20);
      inflateSync(Buffer.concat(idat), { maxOutputLength: 8 * width * height + 7 * height });
    }
    return PNG.sync.read(bytes, { checkCRC: true });
  } catch {
    throw new DesignError('PNG_CORRUPT', `${label} could not be decoded. Export it again as PNG.`);
  }
}

export function encodePng(image: Image) {
  return PNG.sync.write(Object.assign(new PNG(), image), { deflateLevel: 3 });
}

function* pngChunks(bytes: Buffer) {
  let start = 8;
  let count = 0;
  while (start + 12 <= bytes.length) {
    if (++count > 65_536) throw new DesignError('PNG_CORRUPT', 'PNG contains too many chunks.');
    const length = bytes.readUInt32BE(start);
    const end = start + length + 12;
    if (end > bytes.length) break;
    const type = bytes.toString('ascii', start + 4, start + 8);
    const payload = bytes.subarray(start + 8, end - 4);
    yield { start, end, type, payload };
    if (type === 'IEND' && length === 0 && end === bytes.length) return;
    start = end;
  }
  throw new DesignError('PNG_CORRUPT', 'PNG has no valid final IEND chunk.');
}

function chunks(bytes: Buffer) {
  const found: { start: number; end: number; payload: Buffer }[] = [];
  for (const { start, end, type, payload } of pngChunks(bytes)) {
    if (type === 'tEXt' && payload.subarray(0, metadataKey.length).equals(metadataKey)) {
      if (payload.length > 16_384 || crc32(bytes.subarray(start + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) {
        throw new DesignError('BASELINE_INVALID', 'Approved PNG has invalid metadata.');
      }
      if (found.length) throw new DesignError('BASELINE_INVALID', 'PNG contains duplicate approval records.');
      found.push({ start, end, payload: payload.subarray(metadataKey.length) });
    }
    if (type === 'IEND' && payload.length === 0 && end === bytes.length) return { found, endChunk: start };
  }
  throw new DesignError('PNG_CORRUPT', 'PNG has no valid final IEND chunk.');
}

export function addPngMetadata(png: Buffer, json: string) {
  const { found, endChunk } = chunks(png);
  if (found.length) throw new DesignError('REVIEW_INVALID', 'An approved PNG cannot be used as a reviewed actual.');
  // PNG tEXt uses Latin-1. Escape all non-ASCII code units in the JSON string.
  const ascii = json.replace(/[^\x00-\x7f]/g, character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
  const payload = Buffer.concat([metadataKey, Buffer.from(ascii, 'ascii')]);
  if (payload.length > 16_384) throw new DesignError('BASELINE_INVALID', 'Approved PNG metadata is too large.');
  const chunk = Buffer.alloc(payload.length + 12);
  chunk.writeUInt32BE(payload.length);
  chunk.write('tEXt', 4);
  payload.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([png.subarray(0, endChunk), chunk, png.subarray(endChunk)]);
}

export function extractPngMetadata(bytes: Buffer) {
  const { found } = chunks(bytes);
  if (found.length !== 1) {
    throw new DesignError('BASELINE_INVALID', 'PNG must contain exactly one Design Compare approval record.');
  }
  const { start, end, payload } = found[0];
  return { png: Buffer.concat([bytes.subarray(0, start), bytes.subarray(end)]), metadata: payload };
}
