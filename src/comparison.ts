import pixelmatch from 'pixelmatch';
import type { ComparisonOptions } from './config/schema.js';
import { DesignError } from './errors.js';
import { encodePng, fitsImage } from './png.js';
import type { Image } from './png.js';

function crop(image: Image, width: number, height: number) {
  if (width === image.width) return image.data.subarray(0, width * height * 4);
  const bytes = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const start = y * image.width * 4;
    image.data.copy(bytes, y * width * 4, start, start + width * 4);
  }
  return bytes;
}

function blend(a: Buffer, aIndex: number, b: Buffer, bIndex: number, out: Buffer, index: number) {
  const alphaA = a[aIndex + 3];
  const alphaB = b[bIndex + 3];
  const sum = alphaA + alphaB;
  if (sum) {
    for (let channel = 0; channel < 3; channel++) {
      out[index + channel] = Math.round((a[aIndex + channel] * alphaA + b[bIndex + channel] * alphaB) / sum);
    }
    out[index + 3] = Math.round(sum / 2);
  }
}

export function compareImages(reference: Image, actual: Image, options: ComparisonOptions) {
  const width = Math.min(reference.width, actual.width);
  const height = Math.min(reference.height, actual.height);
  const overlap = width * height;
  const canvas = { width: Math.max(reference.width, actual.width), height: Math.max(reference.height, actual.height) };
  const totalPixels = reference.width * reference.height + actual.width * actual.height - overlap;
  const mask = options.ignoreRegions.length ? new Uint8Array(overlap) : undefined;
  let maskedPixels = 0;
  if (mask) {
    for (const { x, y, width: regionWidth, height: regionHeight } of options.ignoreRegions) {
      const right = Math.min(width, x + regionWidth);
      if (x >= right) continue;
      for (let row = y; row < Math.min(height, y + regionHeight); row++) {
        mask.fill(1, row * width + x, row * width + right);
      }
    }
    for (const pixel of mask) maskedPixels += pixel;
  }
  const comparedPixels = overlap - maskedPixels;
  if (!comparedPixels) throw new DesignError('ALL_PIXELS_MASKED', 'Ignore regions exclude every comparable pixel.');

  const map = new Uint8Array(overlap * 4);
  const differentPixels = pixelmatch(
    crop(reference, width, height), crop(actual, width, height), map, width, height, {
      threshold: options.threshold, includeAA: options.includeAA, ignoreMask: mask, diffMask: true,
    },
  );
  const diffPixelRatio = differentPixels / comparedPixels;
  const withinTolerance = (options.maxDiffPixelRatio === undefined || diffPixelRatio <= options.maxDiffPixelRatio)
    && (options.maxDiffPixels === undefined || differentPixels <= options.maxDiffPixels);
  const metrics = {
    dimensionsMatch: reference.width === actual.width && reference.height === actual.height,
    widthDelta: actual.width - reference.width,
    heightDelta: actual.height - reference.height,
    totalPixels,
    comparedPixels,
    maskedPixels,
    uncomparedPixels: totalPixels - overlap,
    differentPixels,
    diffPixelRatio,
    diffPercentage: diffPixelRatio * 100,
    ...options,
    withinTolerance,
  };

  if (!fitsImage(canvas)) return { metrics, diff: undefined, overlay: undefined };

  const diff = Buffer.alloc(canvas.width * canvas.height * 4);
  const overlay = Buffer.alloc(diff.length);
  for (let y = 0; y < canvas.height; y++) {
    for (let x = 0; x < canvas.width; x++) {
      const position = (y * canvas.width + x) * 4;
      const inReference = x < reference.width && y < reference.height;
      const inActual = x < actual.width && y < actual.height;
      const a = (y * reference.width + x) * 4;
      const b = (y * actual.width + x) * 4;
      if (inReference && inActual) {
        const pixel = y * width + x;
        if (mask?.[pixel]) diff.writeUInt32BE(0x84a7bbff, position);
        else if (map[pixel * 4 + 3]) diff.writeUInt32BE(0xff0000ff, position);
        else {
          const gray = Math.round((reference.data[a] * 0.3 + reference.data[a + 1] * 0.59 + reference.data[a + 2] * 0.11) / 5 + 204);
          diff.fill(gray, position, position + 3);
          diff[position + 3] = 255;
        }
        blend(reference.data, a, actual.data, b, overlay, position);
      } else if (inReference || inActual) {
        diff.writeUInt32BE(inReference ? 0x7d37c6ff : 0x00a89aff, position);
        const source = inReference ? reference.data : actual.data;
        const offset = inReference ? a : b;
        source.copy(overlay, position, offset, offset + 4);
      }
    }
  }
  return { metrics, diff: encodePng({ ...canvas, data: diff }), overlay: encodePng({ ...canvas, data: overlay }) };
}

export type ComparisonMetrics = ReturnType<typeof compareImages>['metrics'];
