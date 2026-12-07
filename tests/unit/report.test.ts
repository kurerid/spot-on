import assert from 'node:assert/strict';
import { link, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertDistinct, atomicWrite } from '../../src/files.js';
import { renderHtml, writeReport } from '../../src/report.js';
import type { Report } from '../../src/report.js';

test('HTML report escapes unsafe text and JSON preserves report values', async t => {
  const resultDir = await mkdtemp(join(tmpdir(), 'dc-report-'));
  t.after(() => rm(resultDir, { recursive: true, force: true }));
  const report: Report = {
    schemaVersion: 1, toolVersion: '1.0.0', runId: 'test', startedAt: '2026-01-01T00:00:00.000Z',
    durationMs: 100, project: 'demo', scenario: 'card', mode: 'review', executionStatus: 'error',
    comparisonStatus: 'not-run', referenceType: 'original',
    capture: { mode: 'viewport', animations: 'disabled', caret: 'hide', scale: 'css', waitForImages: true, waitForFonts: true },
    configurationHash: 'unneeded', environmentPolicy: 'warn', authenticated: false, sandboxEnabled: true,
    mocks: [], resultDir, reportPath: join(resultDir, 'report.json'), artifacts: { diagnostic: 'diagnostic.png' },
    warnings: ['<img src=x onerror=alert(1)>'], errors: [{ code: 'ACTION_FAILED', message: 'Missing <element>' }],
  };
  const page = renderHtml(report);
  assert.ok(page.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!page.includes('<img src=x'));
  assert.ok(page.includes('diagnostic.png'));
  await writeReport(report);
  assert.deepEqual(JSON.parse(await readFile(report.reportPath, 'utf8')), report);
  assert.equal((await stat(join(resultDir, 'report.html'))).isFile(), true);
});

test('atomic create-only writes have one winner and input aliases are protected', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dc-write-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const destination = join(directory, 'available');
  const raced = await Promise.allSettled([atomicWrite(destination, 'one'), atomicWrite(destination, 'two')]);
  assert.equal(raced.filter(item => item.status === 'fulfilled').length, 1);
  assert.ok(['one', 'two'].includes(await readFile(destination, 'utf8')));
  const original = join(directory, 'original.png');
  const alias = join(directory, 'alias.png');
  await writeFile(original, 'original bytes');
  await link(original, alias);
  await assert.rejects(assertDistinct(original, alias), { code: 'PATH_CONFLICT' });
  assert.equal(await readFile(original, 'utf8'), 'original bytes');
});
