import pixelmatch from 'pixelmatch';
import type { ComparisonOptions } from './config/schema.js';
import { DesignError } from './errors.js';
import { encodePng, fitsImage } from './png.js';
import type { Image } from './png.js';

const SHIFT_SEARCH_RADIUS = 8;
const MIN_SHIFT_PIXELS = 25;
const MIN_IMPROVEMENT_PIXELS = 12;
const MIN_IMPROVEMENT_RATIO = 0.25;
const MIN_WINNER_MARGIN = 3;

export interface ShiftAnalysisRegion {
  requested: { x: number; y: number; width: number; height: number };
  analyzed?: { x: number; y: number; width: number; height: number };
  status: 'suggested' | 'no-confident-shift' | 'unusable';
  reason?: string;
  dx?: number;
  dy?: number;
  beforeDifferentPixels?: number;
  afterDifferentPixels?: number;
  improvementPixels?: number;
  improvementRatio?: number;
  atSearchLimit?: boolean;
}

export interface ShiftAnalysis {
  regions: ShiftAnalysisRegion[];
}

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

function clipShiftRegion(region: { x: number; y: number; width: number; height: number }, width: number, height: number) {
  const left = Math.max(region.x, SHIFT_SEARCH_RADIUS);
  const top = Math.max(region.y, SHIFT_SEARCH_RADIUS);
  const right = Math.min(region.x + region.width, width - SHIFT_SEARCH_RADIUS);
  const bottom = Math.min(region.y + region.height, height - SHIFT_SEARCH_RADIUS);
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

function localShiftMask(region: { x: number; y: number; width: number; height: number }, ignored: ComparisonOptions['ignoreRegions']) {
  const local = new Uint8Array(region.width * region.height);
  for (const ignore of ignored) {
    const left = Math.max(region.x, ignore.x - SHIFT_SEARCH_RADIUS);
    const top = Math.max(region.y, ignore.y - SHIFT_SEARCH_RADIUS);
    const right = Math.min(region.x + region.width, ignore.x + ignore.width + SHIFT_SEARCH_RADIUS);
    const bottom = Math.min(region.y + region.height, ignore.y + ignore.height + SHIFT_SEARCH_RADIUS);
    if (left >= right || top >= bottom) continue;
    for (let y = top; y < bottom; y++) local.fill(1, (y - region.y) * region.width + left - region.x, (y - region.y) * region.width + right - region.x);
  }
  return local;
}

function shiftAnalysis(reference: Image, actual: Image, options: ComparisonOptions, width: number, height: number): ShiftAnalysis | undefined {
  if (!options.shiftRegions.length) return undefined;
  return {
    regions: options.shiftRegions.map(requested => {
      const region = clipShiftRegion(requested, width, height);
      if (region.width * region.height < MIN_SHIFT_PIXELS) {
        return { requested, status: 'unusable', reason: 'The region has fewer than 25 comparable pixels after edge clipping.' };
      }
      const localMask = localShiftMask(region, options.ignoreRegions);
      const compared = localMask.reduce((total, excluded) => total + (excluded ? 0 : 1), 0);
      if (compared < MIN_SHIFT_PIXELS) {
        return { requested, analyzed: region, status: 'unusable', reason: 'The region has fewer than 25 comparable pixels after exclusions.' };
      }
      const referenceRegion = Buffer.alloc(region.width * region.height * 4);
      const actualRegion = Buffer.allocUnsafe(region.width * region.height * 4);
      for (let y = 0; y < region.height; y++) {
        const source = ((region.y + y) * reference.width + region.x) * 4;
        reference.data.copy(referenceRegion, y * region.width * 4, source, source + region.width * 4);
      }
      const candidates: { dx: number; dy: number; different: number }[] = [];
      for (let dy = -SHIFT_SEARCH_RADIUS; dy <= SHIFT_SEARCH_RADIUS; dy++) {
        for (let dx = -SHIFT_SEARCH_RADIUS; dx <= SHIFT_SEARCH_RADIUS; dx++) {
          for (let y = 0; y < region.height; y++) {
            const source = ((region.y + y - dy) * actual.width + region.x - dx) * 4;
            actual.data.copy(actualRegion, y * region.width * 4, source, source + region.width * 4);
          }
          candidates.push({ dx, dy, different: pixelmatch(referenceRegion, actualRegion, undefined, region.width, region.height, {
            threshold: options.threshold, includeAA: options.includeAA, ignoreMask: localMask,
          }) });
        }
      }
      candidates.sort((a, b) => a.different - b.different || Math.abs(a.dx) + Math.abs(a.dy) - Math.abs(b.dx) - Math.abs(b.dy) || a.dy - b.dy || a.dx - b.dx);
      const before = candidates.find(candidate => candidate.dx === 0 && candidate.dy === 0)!;
      const best = candidates[0];
      const next = candidates.find(candidate => candidate.dx !== best.dx || candidate.dy !== best.dy);
      const improvementPixels = before.different - best.different;
      const improvementRatio = before.different ? improvementPixels / before.different : 0;
      const confidence = best !== before && improvementPixels >= MIN_IMPROVEMENT_PIXELS
        && improvementRatio >= MIN_IMPROVEMENT_RATIO && !!next && next.different - best.different >= MIN_WINNER_MARGIN;
      if (!confidence) {
        return { requested, analyzed: region, status: 'no-confident-shift', beforeDifferentPixels: before.different, afterDifferentPixels: best.different,
          improvementPixels, improvementRatio };
      }
      return { requested, analyzed: region, status: 'suggested', dx: best.dx, dy: best.dy,
        beforeDifferentPixels: before.different, afterDifferentPixels: best.different, improvementPixels, improvementRatio,
        atSearchLimit: Math.abs(best.dx) === SHIFT_SEARCH_RADIUS || Math.abs(best.dy) === SHIFT_SEARCH_RADIUS };
    }),
  };
}

export function compareImages(reference: Image, actual: Image, options: ComparisonOptions, analyzeShifts = true, generateArtifacts = true) {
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
  const { shiftRegions: _shiftRegions, contentRegions: _contentRegions, ...metricOptions } = options;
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
    ...metricOptions,
    withinTolerance,
  };

  const shifts = analyzeShifts ? shiftAnalysis(reference, actual, options, width, height) : undefined;
  if (!generateArtifacts || !fitsImage(canvas)) return { metrics, diff: undefined, overlay: undefined, shiftAnalysis: shifts };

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
  return { metrics, diff: encodePng({ ...canvas, data: diff }), overlay: encodePng({ ...canvas, data: overlay }), shiftAnalysis: shifts };
}

export type ComparisonMetrics = ReturnType<typeof compareImages>['metrics'];
