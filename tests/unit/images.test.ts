import assert from 'node:assert/strict';
import test from 'node:test';
import { compareImages } from '../../src/comparison.js';
import { comparisonSchema } from '../../src/config/schema.js';
import { decodePng, encodePng, addPngMetadata, extractPngMetadata } from '../../src/png.js';
import type { Image } from '../../src/png.js';

const black = 0x000000ff;
const white = 0xffffffff;

function image(width: number, height: number, pixels: number[] = []): Image {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) data.writeUInt32BE(pixels[i] ?? black, i * 4);
  return { width, height, data };
}

test('equal images, tolerable differences, and both tolerance checks', () => {
  const reference = image(4, 1);
  const actual = image(4, 1, [white]);
  const options = comparisonSchema.parse({ maxDiffPixelRatio: 0.25, maxDiffPixels: 1 });
  assert.equal(compareImages(reference, reference, options).metrics.differentPixels, 0);
  const result = compareImages(reference, actual, options);
  assert.equal(result.metrics.differentPixels, 1);
  assert.equal(result.metrics.diffPixelRatio, 0.25);
  assert.equal(result.metrics.diffPercentage, 25);
  assert.equal(result.metrics.withinTolerance, true);
  assert.equal(compareImages(reference, actual, { ...options, maxDiffPixelRatio: 0.2 }).metrics.withinTolerance, false);
  assert.equal(compareImages(reference, actual, { ...options, maxDiffPixels: 0 }).metrics.withinTolerance, false);
  assert.equal(decodePng(result.diff!, 'Diff').data.readUInt32BE(0), 0xff0000ff);
  assert.ok(result.overlay);
});

test('mismatched and crossed dimensions keep overlap metrics independent', () => {
  const result = compareImages(image(4, 2), image(2, 4), comparisonSchema.parse({}));
  const { metrics } = result;
  assert.equal(metrics.dimensionsMatch, false);
  assert.equal(metrics.comparedPixels, 4);
  assert.equal(metrics.totalPixels, 12);
  assert.equal(metrics.uncomparedPixels, 8);
  assert.equal(metrics.differentPixels, 0);
  assert.equal(metrics.widthDelta, -2);
  assert.equal(metrics.heightDelta, 2);
  const diff = decodePng(result.diff!, 'Diff');
  assert.equal(diff.data.readUInt32BE(12), 0x7d37c6ff);
  assert.equal(diff.data.readUInt32BE(48), 0x00a89aff);
  assert.equal(diff.data.readUInt32BE(60), 0);
  const oversized = compareImages(image(16_384, 1), image(1, 16_384), comparisonSchema.parse({}));
  assert.equal(oversized.metrics.comparedPixels, 1);
  assert.equal(oversized.diff, undefined);
});

test('ignore regions clip, union overlaps, and reject a fully masked image', () => {
  const reference = image(4, 3);
  const actual = image(4, 3, Array(12).fill(white));
  const result = compareImages(reference, actual, comparisonSchema.parse({
    ignoreRegions: [
      { x: 1, y: 0, width: 2, height: 2, reason: 'time' },
      { x: 2, y: 1, width: 10, height: 10, reason: 'name' },
    ],
  }));
  assert.equal(result.metrics.maskedPixels, 7);
  assert.equal(result.metrics.comparedPixels, 5);
  assert.equal(result.metrics.differentPixels, 5);
  assert.equal(result.metrics.diffPixelRatio, 1);
  assert.equal(actual.data.readUInt32BE(0), white);
  assert.throws(() => compareImages(reference, actual, comparisonSchema.parse({
    ignoreRegions: [{ x: 0, y: 0, width: 4, height: 3, reason: 'all' }],
  })), { code: 'ALL_PIXELS_MASKED' });
});

test('shift analysis suggests the signed correction for a selected region', () => {
  const reference = image(40, 40);
  const actual = image(40, 40);
  for (let y = 15; y < 24; y++) {
    for (let x = 12; x < 21; x++) reference.data.writeUInt32BE(white, (y * 40 + x) * 4);
  }
  for (let y = 17; y < 26; y++) {
    for (let x = 10; x < 19; x++) actual.data.writeUInt32BE(white, (y * 40 + x) * 4);
  }
  const result = compareImages(reference, actual, comparisonSchema.parse({ shiftRegions: [{ x: 0, y: 0, width: 40, height: 40 }] }));
  assert.deepEqual(result.shiftAnalysis?.regions[0], {
    requested: { x: 0, y: 0, width: 40, height: 40 },
    analyzed: { x: 8, y: 8, width: 24, height: 24 },
    status: 'suggested', dx: 2, dy: -2,
    beforeDifferentPixels: 64, afterDifferentPixels: 0, improvementPixels: 64, improvementRatio: 1,
    atSearchLimit: false,
  });
  assert.equal(result.metrics.differentPixels, 64);
  assert.equal('shiftRegions' in result.metrics, false);
});

test('shift analysis clips edges, expands ignored regions, and declines ambiguous offsets', () => {
  const equal = compareImages(image(24, 24), image(24, 24), comparisonSchema.parse({
    shiftRegions: [{ x: 0, y: 0, width: 24, height: 24 }],
  }));
  assert.equal(equal.shiftAnalysis?.regions[0].status, 'no-confident-shift');
  assert.deepEqual(equal.shiftAnalysis?.regions[0].analyzed, { x: 8, y: 8, width: 8, height: 8 });

  const masked = compareImages(image(40, 40), image(40, 40), comparisonSchema.parse({
    shiftRegions: [{ x: 8, y: 8, width: 24, height: 24 }],
    ignoreRegions: [
      { x: 8, y: 8, width: 24, height: 24, reason: 'volatile' },
      { x: 39, y: 8, width: 1, height: 24, reason: 'outside' },
    ],
  }));
  assert.equal(masked.shiftAnalysis?.regions[0].status, 'unusable');
  assert.match(masked.shiftAnalysis?.regions[0].reason ?? '', /after exclusions/);
});

test('PNG codec rejects invalid, damaged and over-limit data and preserves bytes in approved PNG', () => {
  const reference = encodePng(image(3, 2));
  assert.deepEqual(decodePng(reference, 'Reference').data, image(3, 2).data);
  assert.throws(() => decodePng(Buffer.from('not PNG'), 'Reference'), { code: 'PNG_FORMAT' });
  assert.throws(() => decodePng(reference.subarray(0, 40), 'Reference'), { code: 'PNG_CORRUPT' });
  const oversized = Buffer.from(reference);
  oversized.writeUInt32BE(20_000, 16);
  assert.throws(() => decodePng(oversized, 'Reference'), { code: 'IMAGE_LIMIT' });
  const approved = addPngMetadata(reference, JSON.stringify({ label: 'Эталон' }));
  assert.equal(decodePng(approved, 'Approved').width, 3);
  const { png, metadata } = extractPngMetadata(approved);
  assert.deepEqual(png, reference);
  assert.equal(JSON.parse(metadata.toString()).label, 'Эталон');
});
