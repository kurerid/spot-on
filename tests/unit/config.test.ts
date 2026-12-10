import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { httpUrl, loadScenario, numeric, storagePaths } from '../../src/config/load.js';
import { sourceScenarioSchema } from '../../src/config/schema.js';
import { errorRecord } from '../../src/errors.js';

test('configuration order and file-relative paths for each layer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'design-compare-config-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const global = join(root, 'global');
  const scenario = join(root, 'scenarios');
  const cwd = join(root, 'client');
  await Promise.all([global, scenario, cwd].map(directory => mkdir(directory)));
  const env = {
    DESIGN_COMPARE_CONFIG_DIR: global,
    DESIGN_COMPARE_DATA_DIR: join(root, 'store'),
    DESIGN_COMPARE_WIDTH: '900',
    DESIGN_COMPARE_HEADLESS: '0',
  };
  await writeFile(join(global, 'config.json'), JSON.stringify({
    schemaVersion: 1,
    defaults: {
      baseUrl: 'http://localhost:3000',
      viewport: { width: 500, height: 600 },
      baseline: './approved.png',
      browser: { headless: true, locale: 'ru-RU' },
      actions: [{ type: 'click', locator: { text: 'Unused' } }],
      comparison: { threshold: 0.3 },
    },
  }));
  await writeFile(join(scenario, 'a.json'), JSON.stringify({
    schemaVersion: 1, url: '/view', reference: './original.png', viewport: { width: 700 },
    actions: [], auth: { storageState: '../browser.json' },
    mocks: [{ url: '**/data', fixture: '../items.json' }],
  }));
  const config = await loadScenario('review', {
    viewport: { width: 1000 }, outputDir: './reports', comparison: { maxDiffPixels: 10 },
  }, { cwd, env, config: '../scenarios/a.json' });
  assert.equal(config.url, 'http://localhost:3000/view');
  assert.equal(config.reference, join(scenario, 'original.png'));
  assert.equal(config.baseline, join(global, 'approved.png'));
  assert.equal(config.outputDir, join(cwd, 'reports'));
  assert.equal(config.storageState, join(root, 'browser.json'));
  assert.deepEqual(config.mocks[0], {
    url: '**/data', method: 'GET', status: 200, fixture: join(root, 'items.json'), contentType: 'application/json',
  });
  assert.deepEqual(config.viewport, { width: 1000, height: 600 });
  assert.equal(config.browser.locale, 'ru-RU');
  assert.equal(config.browser.headless, false);
  assert.deepEqual(config.actions, []);
  assert.equal(config.comparison.threshold, 0.3);
  assert.equal(config.comparison.maxDiffPixelRatio, undefined);
});

test('scenario schema rejects unknown fields, invalid unions, paths and parameters', async () => {
  const invalid = [
    { schemaVersion: 2 },
    { schemaVersion: 1, viewport: { width: 0 } },
    { schemaVersion: 1, browser: { surprise: true } },
    { schemaVersion: 1, name: '../elsewhere' },
    { schemaVersion: 1, name: 'CON' },
    { schemaVersion: 1, capture: { mode: 'element' } },
    { schemaVersion: 1, actions: [{ type: 'run', javascript: 'x' }] },
    { schemaVersion: 1, actions: [{ type: 'click', locator: { css: 'x', text: 'y' } }] },
    { schemaVersion: 1, comparison: { maxDiffPixelRatio: 1.01 } },
    { schemaVersion: 1, auth: { profile: 'demo', storageState: 'state.json' } },
  ];
  for (const raw of invalid) assert.equal(sourceScenarioSchema.safeParse(raw).success, false, JSON.stringify(raw));
  assert.equal(sourceScenarioSchema.safeParse({ schemaVersion: 1, comparison: { shiftRegions: [{ x: 1, y: 2, width: 3, height: 4 }] } }).success, true);
  assert.equal(sourceScenarioSchema.safeParse({ schemaVersion: 1, comparison: { contentRegions: [{
    id: 'rows', label: 'Rows', reference: { x: 1, y: 2, width: 3, height: 4 },
    container: { testId: 'table' }, rows: { testId: 'row' }, emptyState: { testId: 'empty' }, whenEmpty: 'exclude',
  }] } }).success, true);
  assert.equal(sourceScenarioSchema.safeParse({ schemaVersion: 1, comparison: { contentRegions: [{
    id: 'rows', label: 'Rows', reference: { x: 1, y: 2, width: 3, height: 4 },
    container: { testId: 'table' }, rows: { testId: 'row' }, emptyState: { testId: 'empty' }, whenEmpty: 'ignore',
  }] } }).success, false);
  await assert.rejects(loadScenario('review', { url: 'http://localhost' }, { env: {} }), { code: 'CONFIG_INVALID' });
  await assert.rejects(loadScenario('review', {
    url: 'http://localhost', reference: 'reference.png', comparison: { shiftRegions: [{ x: 0, y: 0, width: 500, height: 501 }] },
  }, { env: {} }), { code: 'CONFIG_INVALID' });
  await assert.rejects(loadScenario('verify', { url: 'http://localhost', viewport: { width: 5000, height: 5000 } }, { env: {} }), { code: 'IMAGE_LIMIT' });
  assert.throws(() => httpUrl('file:///etc/passwd'), { code: 'CONFIG_INVALID' });
  assert.throws(() => httpUrl('http://user:secret@example.com'), { code: 'CONFIG_INVALID' });
  assert.throws(() => numeric('NaN', '--width'), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => numeric('', '--width'), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(errorRecord(new Error('secret data')), {
    code: 'UNEXPECTED_ERROR', message: 'Unexpected error while running Design Compare.',
  });
});

test('XDG ignores relative values, honors absolute roots and isolates default paths', async () => {
  const root = join(tmpdir(), 'dc-xdg');
  const storage = storagePaths({ XDG_DATA_HOME: 'relative', XDG_CONFIG_HOME: join(root, 'xdg'), DESIGN_COMPARE_STATE_DIR: 'state' }, root, root);
  assert.equal(storage.config, join(root, 'xdg', 'design-compare', 'config.json'));
  assert.equal(storage.auth, join(root, '.local', 'share', 'design-compare', 'auth'));
  assert.equal(storage.results, join(root, 'state', 'results'));
  const config = await loadScenario('verify', { url: 'https://example.com', project: 'abc', name: 'component' }, { env: {}, storage });
  assert.equal(config.baseline, join(storage.projects, 'abc', 'component', 'approved.png'));
});
