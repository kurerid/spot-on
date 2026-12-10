import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { decodePng, encodePng } from '../../src/png.js';
import { renderHtml } from '../../src/report.js';
import type { Report } from '../../src/report.js';

const exec = promisify(execFile);
const cli = resolve('dist/cli/index.js');
let root: string;
let work: string;
let base: string;
let env: NodeJS.ProcessEnv;
let original: string;
let server: ReturnType<typeof createServer>;
let imageRequested: (() => void) | undefined;

function solid(width: number, height: number, rgba: number) {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) data.writeUInt32BE(rgba, i * 4);
  return encodePng({ width, height, data });
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'design-compare-integration-'));
  work = join(root, 'other-working-directory');
  await mkdir(work);
  env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('DESIGN_COMPARE_') && key !== 'DESIGN_COMPARE_BROWSER_SANDBOX') delete env[key];
  }
  Object.assign(env, {
    DESIGN_COMPARE_CONFIG_DIR: join(root, 'config'),
    DESIGN_COMPARE_DATA_DIR: join(root, 'data'),
    DESIGN_COMPARE_STATE_DIR: join(root, 'state'),
    DESIGN_COMPARE_CACHE_DIR: join(root, 'cache'),
  });
  const html = await readFile(resolve('tests/fixtures/demo.html'));
  const asset = solid(32, 32, 0x00ff03ff);
  server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url!, 'http://localhost');
    if (pathname === '/api/users') {
      response.writeHead(500).end('Expected mock');
      return;
    }
    if (pathname === '/slow-image.png') {
      const notify = imageRequested;
      if (notify) {
        notify();
        return;
      }
      setTimeout(() => response.writeHead(200, { 'Content-Type': 'image/png' }).end(asset), 350).unref();
      return;
    }
    if (pathname === '/pixels') {
      const color = searchParams.has('changed') ? '#ff0202' : '#0202ff';
      response.writeHead(200, { 'Content-Type': 'text/html' })
        .end(`<!doctype html><body style="margin:0;background:${color}"><p style="height:25px;margin:0">Test</p>`);
      return;
    }
    if (pathname === '/asset') {
      response.writeHead(200, { 'Content-Type': 'text/html' }).end(
        '<!doctype html><body style="margin:0"><img alt="" width="32" height="32" src="/slow-image.png"></body>',
      );
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  original = join(root, 'original.png');
  await writeFile(original, solid(800, 620, 0xffffffff));
});

after(async () => {
  server?.closeAllConnections();
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  if (root) await rm(root, { force: true, recursive: true });
});

async function invoke(args: string[], cwd = work) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [cli, ...args], { cwd, env, timeout: 30_000 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number | string; stdout: string; stderr: string };
    if (typeof failure.code !== 'number') throw error;
    return { code: failure.code, stdout: failure.stdout, stderr: failure.stderr };
  }
}

async function run(args: string[], expected: number, cwd = work) {
  const result = await invoke([...args, '--json'], cwd);
  assert.equal(result.code, expected, result.stdout + result.stderr);
  const report: Report = JSON.parse(result.stdout);
  if (report.reportPath) assert.deepEqual(JSON.parse(await readFile(report.reportPath, 'utf8')), report);
  return { ...result, report };
}

async function scenario(name: string, extra: Record<string, unknown> = {}) {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'scenario.json');
  await writeFile(path, JSON.stringify({
    schemaVersion: 1, name, project: 'tests', baseUrl: base, url: '/', reference: '../original.png',
    viewport: { width: 800, height: 620 }, browser: { timeout: 1_500 },
    ...extra,
  }));
  return path;
}

test('global CLI surface, invalid arguments, doctor and safe init', async () => {
  const help = await invoke(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /review/);
  assert.equal((await invoke(['--version'])).stdout.trim(), '1.0.0');
  for (const args of [
    ['review', '--width', 'not-number'],
    ['review', '--shift-region', 'not,a,region'],
    ['review', '--target', 'body', '--full-page'],
    ['review', '--unknown'],
  ]) {
    assert.equal((await run(args, 2)).report.errors[0].code, 'INVALID_ARGUMENT');
  }
  assert.equal((await run(['approve'], 2)).report.errors[0].code, 'APPROVAL_REQUIRED');
  const initialized = await invoke(['init', '--output', 'generated.json', '--json']);
  assert.equal(initialized.code, 0, initialized.stderr);
  assert.equal(JSON.parse(initialized.stdout).path, join(work, 'generated.json'));
  assert.equal((await invoke(['init', '--output', 'generated.json'])).code, 2);
  assert.equal((await invoke(['init', '--output', 'generated.json', '--force'])).code, 0);
  const health = await invoke(['doctor', '--json']);
  assert.equal(health.code, 0, health.stdout + health.stderr);
  assert.ok(JSON.parse(health.stdout).checks.some(({ name, ok }: { name: string; ok: boolean }) => name === 'Browser launch' && ok));
});

test('viewport, full-page and CLI CSS capture from different working directories', async () => {
  const before = await readFile(original);
  const { report, stderr } = await run(['review', '--url', base, '--reference', '../original.png',
    '--width', '800', '--height', '620', '--verbose'], 0);
  assert.match(stderr, /running the scenario/);
  assert.deepEqual([report.actual?.width, report.actual?.height], [800, 620]);
  assert.equal(report.executionStatus, 'success');
  assert.equal(report.comparisonStatus, 'different');
  assert.equal(report.comparison?.withinTolerance, false);
  assert.equal(report.comparison?.dimensionsMatch, true);
  assert.ok(report.artifacts.diff && report.artifacts.overlay && report.artifacts.html);
  const shifts = await run(['review', '--url', base, '--reference', '../original.png',
    '--width', '800', '--height', '620', '--shift-region', '1,1,20,20'], 0);
  assert.equal(shifts.report.shiftAnalysis?.regions.length, 1);
  assert.deepEqual(await readFile(original), before);

  const full = await run(['review', '--url', base, '--reference', 'original.png',
    '--width', '800', '--height', '620', '--full-page'], 0, root);
  assert.ok(full.report.actual!.height > 620);
  assert.equal(full.report.comparison?.dimensionsMatch, false);
  assert.ok(full.report.comparison!.uncomparedPixels > 0);
  const latest = await invoke(['latest', '--json']);
  assert.equal(latest.code, 0, latest.stderr);
  assert.equal(JSON.parse(latest.stdout).path, full.report.reportPath);

  const component = await run(['review', '--url', base, '--reference', '../original.png',
    '--width', '800', '--height', '620', '--target', '[data-testid=users-table]'], 0);
  assert.equal(component.report.actual?.width, 704);
  assert.ok(component.report.actual!.height < 300);
  assert.notEqual(component.report.resultDir, report.resultDir);
});

test('modal opens and actions fill a form, select, toggle, focus and wait', async () => {
  const sample = 'Fixture Person';
  const config = await scenario('modal', {
    actions: [
      { type: 'click', locator: { role: 'button', name: 'Create user', exact: true } },
      { type: 'waitFor', locator: { role: 'dialog', name: 'Create user' }, state: 'visible' },
      { type: 'fill', locator: { label: 'Name', exact: true }, value: sample },
      { type: 'press', locator: { label: 'Name', exact: true }, key: 'Tab' },
      { type: 'selectOption', locator: { role: 'combobox', name: 'Role' }, value: { label: 'Viewer' } },
      { type: 'check', locator: { label: 'Send invitation' } },
      { type: 'uncheck', locator: { label: 'Send invitation' } },
      { type: 'hover', locator: { role: 'button', name: 'Save' } },
      { type: 'scrollIntoView', locator: { testId: 'create-user-modal' } },
    ],
    capture: { mode: 'element', target: { testId: 'create-user-modal' } },
  });
  const { report, stdout } = await run(['review', '--config', config], 0);
  assert.equal(report.actual?.width, 384);
  assert.ok(report.actual!.height > 180 && report.actual!.height < 620);
  assert.ok(!stdout.includes(sample));
});

test('dropdown, iframe, and an explicit locator index', async () => {
  const menu = await scenario('dropdown', {
    actions: [{ type: 'click', locator: { testId: 'filter-button' } }],
    ready: [{ locator: { role: 'menu' }, state: 'visible' }],
    capture: { mode: 'element', target: { testId: 'status-menu' } },
  });
  const opened = await run(['review', '--config', menu], 0);
  assert.equal(opened.report.actual?.width, 180);
  const iframe = await scenario('iframe', {
    url: '/?iframe',
    actions: [{ type: 'dblclick', locator: { role: 'button', name: 'Frame action', frame: 'iframe' } }],
    capture: { mode: 'element', target: { role: 'button', frame: 'iframe', index: 0 } },
  });
  const result = await run(['review', '--config', iframe], 0);
  assert.ok(result.report.actual!.width < 200);
});

test('mocked dynamic data, fixed clock and delayed image readiness', async () => {
  const config = await scenario('dynamic', {
    url: '/?mock&clock&credential=secret-query',
    fixedTime: '2026-01-02T03:04:05Z',
    mocks: [{ url: '**/api/users', json: [{ name: 'Fixture Record', role: 'Editor', status: 'Active' }] }],
    ready: [
      { locator: { testId: 'loading' }, state: 'hidden' },
      { locator: { text: 'Fixture Record', exact: true }, state: 'visible' },
      { locator: { text: '2026-01-02T03:04:05.000Z', exact: true }, state: 'visible' },
    ],
  });
  const result = await run(['review', '--config', config], 0);
  assert.deepEqual(result.report.mocks, [{ index: 0, method: 'GET', status: 200, source: 'inline', requests: 1 }]);
  assert.equal(result.report.fixedTime, '2026-01-02T03:04:05Z');
  assert.ok(!result.stdout.includes('secret-query'));
  assert.ok(!result.stdout.includes('Fixture Record'));

  const asset = await run(['review', '--url', base + '/asset', '--reference', original, '--width', '800', '--height', '620'], 0);
  const actual = decodePng(await readFile(join(asset.report.resultDir, 'actual.png')), 'Actual');
  assert.equal(actual.data.readUInt32BE(0), 0x00ff03ff);
});

test('saved profile and explicit storageState, with safe listing and deletion', async () => {
  const authDir = join(env.DESIGN_COMPARE_DATA_DIR!, 'auth');
  await mkdir(authDir, { recursive: true, mode: 0o700 });
  const path = join(authDir, 'fixture.json');
  await writeFile(path, JSON.stringify({
    cookies: [{ name: 'demo_session', value: 'fixture', domain: '127.0.0.1', path: '/', expires: -1,
      httpOnly: false, secure: false, sameSite: 'Lax' }],
    origins: [],
  }), { mode: 0o600 });
  const config = await scenario('authenticated', {
    url: '/?auth',
    auth: { profile: 'fixture', expectedUrl: base + '/?auth' },
    ready: [{ locator: { text: 'Signed in', exact: true } }],
  });
  const result = await run(['review', '--config', config], 0);
  assert.equal(result.report.authenticated, true);
  assert.doesNotMatch(result.stdout, /demo_session|httpOnly/);
  await run(['review', '--config', config, '--storage-state', path], 0);
  const listed = await invoke(['auth', 'list', '--json']);
  assert.equal(listed.code, 0);
  assert.deepEqual(JSON.parse(listed.stdout), { profiles: ['fixture'] });
  const guard = await invoke(['auth', 'remove', '--profile', 'fixture']);
  assert.equal(guard.code, 2);
  assert.equal((await stat(path)).isFile(), true);
  const removed = await invoke(['auth', 'remove', '--profile', 'fixture', '--confirm']);
  assert.equal(removed.code, 0);
  assert.equal((await run(['review', '--config', config], 2)).report.errors[0].code, 'AUTH_FAILED');
});

test('missing and ambiguous locators create diagnostics and stop the action sequence', async () => {
  const missing = await scenario('missing-target', {
    capture: { mode: 'element', target: { testId: 'absent-component' } },
  });
  const error = (await run(['review', '--config', missing], 2)).report;
  assert.equal(error.errors[0].code, 'LOCATOR_MISSING');
  assert.equal(error.failure?.stage, 'capture');
  assert.equal(error.comparison, undefined);
  assert.equal((await stat(join(error.resultDir, 'diagnostic.png'))).isFile(), true);

  const ambiguous = await scenario('ambiguous', { actions: [
    { type: 'click', locator: { role: 'button' } },
    { type: 'click', locator: { testId: 'absent' } },
  ] });
  const result = (await run(['review', '--config', ambiguous], 2)).report;
  assert.equal(result.errors[0].code, 'LOCATOR_AMBIGUOUS');
  assert.equal(result.failure?.index, 0);
  assert.equal(result.failure?.type, 'click');
  assert.equal(result.failure?.url, base + '/');
  assert.ok(result.failure!.durationMs >= 0);
});

test('navigation and image failures map to stable execution errors', async () => {
  const unavailable = createServer();
  unavailable.listen(0, '127.0.0.1');
  await once(unavailable, 'listening');
  const closed = (unavailable.address() as AddressInfo).port;
  await new Promise<void>(resolve => unavailable.close(() => resolve()));
  const failure = await run(['review', '--url', `http://127.0.0.1:${closed}`, '--reference', original], 2);
  assert.equal(failure.report.errors[0].code, 'NAVIGATION_FAILED');
  const unknown = await run(['review', '--url', base, '--reference', 'missing.png'], 2);
  assert.equal(unknown.report.errors[0].code, 'FILE_NOT_FOUND');
});

test('approve exact reviewed PNG and verify success, pixel regression, size regression and strict environment', async () => {
  const baseline = join(root, 'approval.png');
  const config = await scenario('approval', { url: '/pixels', baseline, comparison: { maxDiffPixels: 0 } });
  assert.equal((await run(['verify', '--config', config], 2)).report.errors[0].code, 'BASELINE_MISSING');
  const review = (await run(['review', '--config', config], 0)).report;
  assert.equal(review.comparison?.withinTolerance, false);
  const approved = (await run(['approve', '--config', config, '--confirm', '--from-review', review.reportPath], 0)).report;
  assert.equal(approved.approved?.sha256, review.actual?.sha256);
  assert.equal(approved.approved?.fromReview, true);
  const saved = await readFile(baseline);
  const noReplace = (await run(['approve', '--config', config, '--confirm'], 2)).report;
  assert.equal(noReplace.errors[0].code, 'BASELINE_EXISTS');
  assert.deepEqual(await readFile(baseline), saved);

  const clean = (await run(['verify', '--config', config], 0)).report;
  assert.equal(clean.referenceType, 'approved');
  assert.equal(clean.comparison?.differentPixels, 0);
  const regression = (await run(['verify', '--config', config, '--url', base + '/pixels?changed'], 1)).report;
  assert.equal(regression.comparison?.dimensionsMatch, true);
  assert.equal(regression.comparison?.withinTolerance, false);
  const resized = (await run(['verify', '--config', config, '--width', '780'], 1)).report;
  assert.equal(resized.comparison?.dimensionsMatch, false);
  const strict = (await run(['verify', '--config', config, '--environment', 'strict', '--width', '780'], 2)).report;
  assert.equal(strict.errors[0].code, 'BASELINE_INCOMPATIBLE');
  assert.equal(strict.comparison, undefined);
  assert.deepEqual(await readFile(baseline), saved);

  const bad = join(review.resultDir, 'actual.png');
  await writeFile(bad, solid(800, 620, 0x010101ff));
  const tampered = (await run(['approve', '--config', config, '--confirm', '--replace', '--from-review', review.reportPath], 2)).report;
  assert.equal(tampered.errors[0].code, 'REVIEW_INVALID');
  assert.deepEqual(await readFile(baseline), saved);
  const replaced = (await run(['approve', '--config', config, '--confirm', '--replace'], 0)).report;
  assert.equal(replaced.approved?.fromReview, false);
});

test('approve cannot overwrite an original even through a filesystem alias', async () => {
  const alias = join(root, 'original-alias.png');
  const before = await readFile(original);
  await link(original, alias);
  const result = await run(['approve', '--url', base, '--reference', original, '--baseline', alias, '--confirm', '--replace'], 2);
  assert.equal(result.report.errors[0].code, 'PATH_CONFLICT');
  assert.deepEqual(await readFile(original), before);
});

test('offline HTML report toggles views, opacity, original scale and shift markers', async () => {
  const { report } = await run(['review', '--url', base, '--reference', original, '--width', '800', '--height', '620',
    '--shift-region', '700,550,50,50'], 0);
  const browser = await chromium.launch({ chromiumSandbox: env.DESIGN_COMPARE_BROWSER_SANDBOX !== 'false' });
  try {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(join(report.resultDir, 'report.html')).href);
    assert.ok(await page.getByRole('heading', { name: 'default / default' }).isVisible());
    await page.getByRole('button', { name: 'Diff', exact: true }).click();
    assert.equal(await page.locator('figure:visible').count(), 1);
    await page.getByRole('button', { name: 'Adjust overlay' }).click();
    await page.locator('#opacity').fill('0.76');
    assert.equal(await page.locator('#blend-actual').evaluate(node => getComputedStyle(node).opacity), '0.76');
    await page.getByLabel('Original scale').check();
    assert.equal(await page.locator('body.native').count(), 1);
    await page.locator('[data-shift-highlight]').click();
    assert.equal(await page.locator('[data-panel="blend"]:visible').count(), 1);
    assert.equal(await page.locator('[data-shift-box="0"]:visible').count(), 1);
    assert.equal(await page.locator('[data-shift-box="0"]').evaluate(node => {
      const box = node.getBoundingClientRect();
      const scroll = node.closest('.scroll')!.getBoundingClientRect();
      return box.top >= scroll.top && box.bottom <= scroll.bottom;
    }), true);
  } finally {
    await browser.close();
  }
});

test('offline content highlights support multiple regions without throwing', async () => {
  const report: Report = {
    schemaVersion: 1, toolVersion: 'test', runId: 'content', startedAt: '2026-01-01T00:00:00.000Z', durationMs: 1,
    project: 'demo', scenario: 'content', mode: 'review', executionStatus: 'success', comparisonStatus: 'different', referenceType: 'original',
    capture: { mode: 'viewport', animations: 'disabled', caret: 'hide', scale: 'css', waitForImages: true, waitForFonts: true },
    configurationHash: 'test', environmentPolicy: 'warn', authenticated: false, sandboxEnabled: true, mocks: [],
    reference: { width: 100, height: 100 }, actual: { width: 100, height: 100, sha256: 'test' },
    contentRegions: [
      { id: 'first', label: 'First', reference: { x: 1, y: 1, width: 20, height: 20 }, actual: { x: 1, y: 1, width: 20, height: 5 }, status: 'excluded', rows: 0, emptyStates: 1 },
      { id: 'second', label: 'Second', reference: { x: 30, y: 30, width: 20, height: 20 }, actual: { x: 30, y: 30, width: 20, height: 5 }, status: 'excluded', rows: 0, emptyStates: 1 },
    ],
    resultDir: root, reportPath: join(root, 'content-report.json'), artifacts: { reference: 'reference.png', actual: 'actual.png' }, warnings: [], errors: [],
  };
  const path = join(root, 'content-report.html');
  await writeFile(path, renderHtml(report));
  const browser = await chromium.launch({ chromiumSandbox: env.DESIGN_COMPARE_BROWSER_SANDBOX !== 'false' });
  try {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(path).href);
    await page.locator('[data-content-highlight="1"]').click();
    assert.equal(await page.locator('[data-panel="blend"]:visible').count(), 1);
    assert.equal(await page.locator('[data-content-reference-box="1"]:visible').count(), 1);
    assert.equal(await page.locator('[data-content-actual-box="1"]:visible').count(), 1);
    assert.equal(await page.locator('[data-content-reference-box="0"]:visible').count(), 0);
  } finally {
    await browser.close();
  }
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`${signal} cancels a real browser run and saves a structured failure`, { skip: process.platform === 'win32' }, async () => {
    const child = spawn(process.execPath, [cli, 'review', '--json', '--url', base + '/asset', '--reference', original], {
      cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 20_000);
    imageRequested = () => child.kill(signal);
    try {
      const [code] = await once(child, 'close');
      assert.equal(code, 2, stdout + stderr);
      assert.equal(JSON.parse(stdout).errors[0].code, 'INTERRUPTED');
    } finally {
      imageRequested = undefined;
      clearTimeout(timeout);
    }
  });
}
