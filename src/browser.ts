import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { arch, platform, release } from 'node:os';
import { performance } from 'node:perf_hooks';
import type { Browser, BrowserContext, BrowserContextOptions, Frame, Locator, Page, Route } from 'playwright';
import { reportUrl } from './config/load.js';
import type { ResolvedScenario } from './config/load.js';
import type { Action, LocatorSpec, Scenario, WaitSpec } from './config/schema.js';
import { checkAbort, DesignError, errorRecord } from './errors.js';
import { MiB, parseJson, readBounded } from './files.js';
import { assertImageSize } from './png.js';

export function browserLaunchError(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (/executable doesn't exist|please run.*install/i.test(message)) {
    return new DesignError('BROWSER_UNAVAILABLE', 'Matching Chromium is missing. Run design-compare doctor for installation commands.');
  }
  if (/missing dependencies|error while loading shared libraries|host system is missing/i.test(message)) {
    return new DesignError('BROWSER_LAUNCH_FAILED', 'Chromium system libraries are missing. Run design-compare doctor for dependency installation commands.');
  }
  if (/missing X server|\$DISPLAY|headed browser without/i.test(message)) {
    return new DesignError('BROWSER_LAUNCH_FAILED', 'Headed Chromium needs a graphical display.');
  }
  if (/sandbox|operation not permitted/i.test(message.split('Browser logs:').at(-1)?.replace(/--[\w-]+(?:=[^\s]+)?/g, '') ?? '')) {
    return new DesignError('BROWSER_LAUNCH_FAILED', 'Chromium sandbox could not start. Check OS sandbox support or the host/container restriction.');
  }
  if (isTimeout(error)) return new DesignError('TIMEOUT', 'Chromium launch timed out.');
  return new DesignError('BROWSER_LAUNCH_FAILED', 'Chromium could not start. Run design-compare doctor and check browser and display settings.');
}

export async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {
    throw new DesignError('BROWSER_UNAVAILABLE', 'Playwright could not be loaded. Reinstall Design Compare with its dependencies.');
  }
}

function isTimeout(error: unknown) {
  return error instanceof Error && error.name === 'TimeoutError';
}

export async function usingBrowser<T>(options: {
  headless: boolean; sandbox: boolean; timeout: number; temporaryDir: string;
}, signal: AbortSignal, operation: (browser: Browser) => Promise<T>) {
  checkAbort(signal);
  const { chromium } = await loadPlaywright();
  let downloadsPath: string;
  try {
    await mkdir(options.temporaryDir, { recursive: true, mode: 0o700 });
    downloadsPath = await mkdtemp(join(options.temporaryDir, 'chromium-'));
  } catch {
    throw new DesignError('FILE_IO', 'Cannot create Chromium workspace in the configured cache directory.');
  }
  let closing: Promise<void> | undefined;
  let browser: Browser | undefined;
  const close = () => { closing ??= browser?.close().catch(() => undefined); };
  try {
    checkAbort(signal);
    try {
      browser = await chromium.launch({
        headless: options.headless, chromiumSandbox: options.sandbox, timeout: options.timeout,
        downloadsPath, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      });
    } catch (error) {
      checkAbort(signal);
      throw browserLaunchError(error);
    }
    signal.addEventListener('abort', close, { once: true });
    checkAbort(signal);
    const result = await operation(browser);
    checkAbort(signal);
    return result;
  } finally {
    signal.removeEventListener('abort', close);
    close();
    await closing;
    await rm(downloadsPath, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function locate(page: Page, locator: LocatorSpec) {
  const root = locator.frame ? page.frameLocator(`css=${locator.frame}`) : page;
  let found: Locator;
  if ('css' in locator) found = root.locator(`css=${locator.css}`);
  else if ('testId' in locator) found = root.getByTestId(locator.testId);
  else if ('role' in locator) found = root.getByRole(locator.role, { name: locator.name, exact: locator.exact });
  else if ('label' in locator) found = root.getByLabel(locator.label, { exact: locator.exact });
  else found = root.getByText(locator.text, { exact: locator.exact });
  return locator.index === undefined ? found : found.nth(locator.index);
}

function locatorPreviewsMatchSecret(value: string, secrets: string[]) {
  return secrets.some(secret => secret.length > 0 && value.includes(secret));
}

export function scenarioSecrets(config: Pick<Scenario, 'actions'>) {
  return config.actions.flatMap(action => action.type === 'fill' && action.value ? [action.value] : []);
}

export function safeLocator(locator: LocatorSpec, secrets: string[]): LocatorSpec {
  return Object.fromEntries(Object.entries(locator).map(([key, value]) => [
    key, typeof value === 'string' && locatorPreviewsMatchSecret(value, secrets) ? '[redacted]' : value,
  ])) as LocatorSpec;
}

export function safePageUrl(url: string, secrets: string[]) {
  const safe = reportUrl(url);
  return safe && !locatorPreviewsMatchSecret(safe, secrets) ? safe : undefined;
}

export interface ContentRegionObservation {
  id: string;
  label: string;
  reference: { x: number; y: number; width: number; height: number };
  status: 'excluded' | 'compared' | 'invalid' | 'unsupported';
  reason?: string;
  rows: number;
  emptyStates: number;
  actual?: { x: number; y: number; width: number; height: number };
}

async function visibleCount(locator: Locator, container: { x: number; y: number; width: number; height: number }, viewport: { width: number; height: number }) {
  const count = await locator.count();
  let visible = 0;
  for (let index = 0; index < count; index++) {
    const item = locator.nth(index);
    if (!await item.isVisible()) continue;
    const box = await item.boundingBox();
    if (box && box.x < container.x + container.width && box.x + box.width > container.x
      && box.y < container.y + container.height && box.y + box.height > container.y
      && box.x < viewport.width && box.x + box.width > 0 && box.y < viewport.height && box.y + box.height > 0) visible++;
  }
  return visible;
}

async function inspectContentRegions(page: Page, config: ResolvedScenario) {
  const regions = config.comparison.contentRegions;
  if (!regions.length) return [] as ContentRegionObservation[];
  if (config.capture.mode !== 'viewport' || config.capture.scale !== 'css') {
    return regions.map(region => ({ id: region.id, label: region.label, reference: region.reference, status: 'unsupported' as const, rows: 0, emptyStates: 0,
      reason: 'Content regions currently require viewport capture with CSS scale.' }));
  }
  const observed: ContentRegionObservation[] = [];
  for (const region of regions) {
    const result: ContentRegionObservation = { id: region.id, label: region.label, reference: region.reference,
      status: 'invalid', rows: 0, emptyStates: 0 };
    try {
      const container = locate(page, region.container);
      const containers = await container.count();
      if (containers !== 1) {
        result.reason = containers ? 'Container locator matched multiple elements.' : 'Container locator found no element.';
      } else {
        const box = await container.boundingBox();
        if (!box) result.reason = 'Container has no visible bounding box.';
        else {
          const descendants = container.locator(':scope *');
          result.rows = await visibleCount(locate(page, region.rows).and(descendants), box, config.viewport);
          result.emptyStates = await visibleCount(locate(page, region.emptyState).and(descendants), box, config.viewport);
        const left = Math.round(box.x), top = Math.round(box.y);
        result.actual = { x: left, y: top, width: Math.max(0, Math.round(box.x + box.width) - left), height: Math.max(0, Math.round(box.y + box.height) - top) };
        const aligned = Math.abs(box.x - region.reference.x) <= 8 && Math.abs(box.y - region.reference.y) <= 8
          && Math.abs(box.width - region.reference.width) <= 8;
        if (!aligned) result.reason = 'Container anchor does not align with the reference region.';
        else if (result.rows && result.emptyStates) result.reason = 'Rows and the empty state are both visible.';
        else if (!result.rows && result.emptyStates !== 1) result.reason = result.emptyStates ? 'Empty-state locator matched multiple visible elements.' : 'Neither rows nor the empty state is visible.';
          else result.status = !result.rows ? 'excluded' : 'compared';
        }
      }
    } catch {
      result.reason = 'A content-region locator could not be inspected.';
    }
    observed.push(result);
  }
  return observed;
}

function actionError(error: unknown, fallback: 'ACTION_FAILED' | 'CAPTURE_FAILED') {
  if (error instanceof DesignError) return error;
  const message = error instanceof Error ? error.message : '';
  if (/strict mode violation/i.test(message)) {
    return new DesignError('LOCATOR_AMBIGUOUS', 'Locator matched multiple elements. Refine it or provide an explicit index.');
  }
  if (isTimeout(error)) {
    if (/waiting for (?:locator|getBy|frameLocator)/i.test(message) && !/locator resolved to/i.test(message)) {
      return new DesignError('LOCATOR_MISSING', 'No element or iframe matched the locator before the timeout.');
    }
    return new DesignError('TIMEOUT', 'Browser operation timed out waiting for the required element state.');
  }
  if (/selector|unexpected token/i.test(message) && /parsing|unknown engine|not a valid/i.test(message)) {
    return new DesignError(fallback, 'Playwright rejected the CSS locator.');
  }
  return new DesignError(fallback, fallback === 'ACTION_FAILED'
    ? 'Browser could not perform the requested action. Check the locator and control type.'
    : 'Browser could not capture the requested screenshot.');
}

export interface ActionFailure {
  stage: 'actions' | 'ready' | 'capture';
  index?: number;
  type: string;
  locator: LocatorSpec;
  durationMs: number;
  url?: string;
  error: ReturnType<typeof errorRecord>;
}

function wait(page: Page, spec: WaitSpec, timeout: number) {
  return locate(page, spec.locator).waitFor({ state: spec.state, timeout: spec.timeout ?? timeout });
}

async function act(page: Page, action: Action, defaultTimeout: number) {
  const locator = locate(page, action.locator);
  const timeout = action.timeout ?? defaultTimeout;
  switch (action.type) {
    case 'click': return locator.click({ timeout, button: action.button });
    case 'dblclick': return locator.dblclick({ timeout, button: action.button });
    case 'hover': return locator.hover({ timeout });
    case 'fill': return locator.fill(action.value, { timeout });
    case 'press': return locator.press(action.key, { timeout });
    case 'selectOption': {
      const values = [action.value].flat().map(option => typeof option === 'string' ? { value: option } : option);
      return locator.selectOption(values, { timeout });
    }
    case 'check': return locator.check({ timeout });
    case 'uncheck': return locator.uncheck({ timeout });
    case 'waitFor': return wait(page, action, timeout);
    case 'scrollIntoView': return locator.scrollIntoViewIfNeeded({ timeout });
  }
}

export interface MockInfo {
  index: number;
  method: string;
  status: number;
  source: 'fixture' | 'inline';
  requests: number;
}

async function setupMocks(context: BrowserContext, mocks: Scenario['mocks']) {
  const prepared = await Promise.all(mocks.map(async (mock, index) => {
    const body = 'fixture' in mock
      ? await readBounded(mock.fixture, 8 * MiB, 'Mock fixture')
      : JSON.stringify(mock.json);
    const contentType = 'fixture' in mock ? mock.contentType : 'application/json';
    const info: MockInfo = { index, method: mock.method, status: mock.status, source: 'fixture' in mock ? 'fixture' : 'inline', requests: 0 };
    return { mock, body, contentType, info };
  }));
  let failed = false;
  for (const { mock, body, contentType, info } of [...prepared].reverse()) {
    await context.route(mock.url, async (route: Route) => {
      try {
        if (route.request().method() !== mock.method) return await route.fallback();
        await route.fulfill({ status: mock.status, contentType, body });
        info.requests++;
      } catch {
        failed = true;
        await route.abort().catch(() => undefined);
      }
    });
  }
  return { info: prepared.map(({ info }) => info), failed: () => failed };
}

export async function navigate(page: Page, url: string, timeout: number) {
  let response;
  try {
    response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
  } catch (error) {
    if (isTimeout(error)) throw new DesignError('TIMEOUT', 'Application navigation timed out.');
    const code = error instanceof Error ? /\b(?:ERR_[A-Z_]+)\b/.exec(error.message)?.[0] : undefined;
    throw new DesignError('NAVIGATION_FAILED', `Cannot reach the application${code ? ` (${code})` : ''}. Check its URL and that it is running.`);
  }
  const status = response?.status() ?? 0;
  if (status === 401 || status === 403) throw new DesignError('AUTH_FAILED', `Navigation returned HTTP ${status}. Check the saved login state.`);
  if (status >= 400) throw new DesignError('NAVIGATION_FAILED', `Application navigation returned HTTP ${status}.`);
}

async function waitForResources(frame: Frame, options: Scenario['capture'], timeout: number, target?: Locator) {
  if (options.waitForFonts) {
    const handle = await frame.waitForFunction(async () => { await document.fonts.ready; return true; }, null, { timeout });
    await handle.dispose();
  }
  if (!options.waitForImages) return;

  // A locator handle scopes element capture to the subtree before taking the shot.
  const element = target ? await target.elementHandle({ timeout }) : undefined;
  try {
    const handle = await frame.waitForFunction(({ scope, full }) => {
      const root = scope ?? document;
      const images = Array.from(root.querySelectorAll('img'));
      if (root instanceof HTMLImageElement) images.push(root);
      const required = images.filter(img => {
        if (img.closest('[hidden]') || img.getClientRects().length === 0) return false;
        const rect = img.getBoundingClientRect();
        const intersects = rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight;
        if (scope || intersects) return true;
        return full && img.loading !== 'lazy';
      });
      if (required.some(img => !img.complete)) return false;
      return Promise.all(required.map(img => img.decode().catch(() => undefined))).then(() => true);
    }, { scope: element ?? null, full: options.mode === 'fullPage' }, { timeout });
    await handle.dispose();
  } finally {
    await element?.dispose();
  }
}

export function captureEnvironment(browser: Browser, config: ResolvedScenario) {
  const { locale, timezoneId, colorScheme, reducedMotion, headless, sandbox, deviceScaleFactor } = config.browser;
  return {
    browser: 'chromium' as const,
    browserVersion: browser.version(),
    nodeVersion: process.versions.node,
    platform: String(platform()),
    arch: String(arch()),
    osRelease: release(),
    viewport: config.viewport,
    deviceScaleFactor, locale, timezoneId, colorScheme, reducedMotion, headless, sandbox,
  };
}

export type CaptureEnvironment = ReturnType<typeof captureEnvironment>;

function scaledSize(size: { width: number; height: number }, scale: number) {
  return { width: Math.ceil(size.width * scale), height: Math.ceil(size.height * scale) };
}

async function screenshot(page: Page, config: ResolvedScenario, beforeCapture?: () => Promise<void>) {
  const { capture, viewport, browser: { timeout, deviceScaleFactor } } = config;
  const { animations, caret, scale } = capture;
  const factor = scale === 'device' ? deviceScaleFactor : 1;
  const options = { animations, caret, scale, timeout, type: 'png' as const };
  if (capture.mode === 'element') {
    const target = locate(page, capture.target);
    await target.scrollIntoViewIfNeeded({ timeout });
    const handle = await target.elementHandle({ timeout });
    try {
      const frame = await handle.ownerFrame();
      if (!frame) throw new DesignError('LOCATOR_MISSING', 'Capture element detached from its frame.');
      await waitForResources(frame, capture, timeout, target);
      await beforeCapture?.();
    } finally {
      await handle.dispose();
    }
    const box = await target.boundingBox({ timeout });
    if (!box) throw new DesignError('LOCATOR_MISSING', 'Capture element has no visible bounding box.');
    assertImageSize(scaledSize({
      width: Math.ceil(box.x + box.width) - Math.floor(box.x),
      height: Math.ceil(box.y + box.height) - Math.floor(box.y),
    }, factor), 'Capture element');
    return target.screenshot(options);
  }
  await waitForResources(page.mainFrame(), capture, timeout);
  await beforeCapture?.();
  const size = capture.mode === 'fullPage' ? await page.evaluate(() => {
    const { body, documentElement: html } = document;
    return {
      width: Math.max(body?.scrollWidth ?? 0, body?.offsetWidth ?? 0, html.scrollWidth, html.offsetWidth, html.clientWidth),
      height: Math.max(body?.scrollHeight ?? 0, body?.offsetHeight ?? 0, html.scrollHeight, html.offsetHeight, html.clientHeight),
    };
  }) : viewport;
  assertImageSize(scaledSize(size, factor), 'Capture area');
  return page.screenshot({ ...options, fullPage: capture.mode === 'fullPage' });
}

async function readStorageState(path: string): Promise<Exclude<BrowserContextOptions['storageState'], string | undefined>> {
  try {
    const value = parseJson(await readBounded(path, 16 * MiB, 'Storage state'), 'Storage state') as { cookies?: unknown; origins?: unknown } | null;
    if (!value || !Array.isArray(value.cookies) || !Array.isArray(value.origins)) throw new Error();
    return { cookies: value.cookies, origins: value.origins };
  } catch {
    throw new DesignError('AUTH_FAILED', 'Cannot load storageState. Check the file or save a new auth profile.');
  }
}

export interface BrowserDiagnostics {
  failure?: ActionFailure;
  contentRegions?: ContentRegionObservation[];
  diagnostic?: Buffer;
  environment?: CaptureEnvironment;
  mocks: MockInfo[];
  finalUrl?: string;
}
function sameContentObservations(before: ContentRegionObservation[], after: ContentRegionObservation[]) {
  return before.length === after.length && before.every((region, index) => {
    const current = after[index];
    return region.id === current.id && region.status === current.status && region.rows === current.rows
      && region.emptyStates === current.emptyStates && region.actual?.x === current.actual?.x && region.actual?.y === current.actual?.y
      && region.actual?.width === current.actual?.width && region.actual?.height === current.actual?.height;
  });
}

export async function captureScenario(config: ResolvedScenario, diagnostics: BrowserDiagnostics, signal: AbortSignal, inspectContent = false) {
  const state = config.storageState ? await readStorageState(config.storageState) : undefined;
  const options = config.browser;
  const secrets = scenarioSecrets(config);
  return usingBrowser({ ...options, temporaryDir: config.temporaryDir }, signal, async browser => {
    diagnostics.environment = captureEnvironment(browser, config);
    let context: BrowserContext;
    try {
      context = await browser.newContext({
        viewport: config.viewport, deviceScaleFactor: options.deviceScaleFactor, locale: options.locale,
        timezoneId: options.timezoneId, colorScheme: options.colorScheme, reducedMotion: options.reducedMotion,
        storageState: state, serviceWorkers: config.mocks.length ? 'block' : 'allow',
      });
    } catch (error) {
      if (state && !/timezone|locale/i.test(error instanceof Error ? error.message : '')) {
        throw new DesignError('AUTH_FAILED', 'Chromium rejected the saved storageState.');
      }
      throw new DesignError('CONFIG_INVALID', 'Chromium could not initialize the context. Check locale, timezone and viewport.');
    }
    const page = await context.newPage();
    page.setDefaultTimeout(options.timeout);
    const { info, failed } = await setupMocks(context, config.mocks);
    diagnostics.mocks = info;
    const runStep = async (
      stage: ActionFailure['stage'], type: string, locator: LocatorSpec, operation: () => Promise<unknown>, index?: number,
    ) => {
      checkAbort(signal);
      const start = performance.now();
      try {
        await operation();
      } catch (error) {
        checkAbort(signal);
        const reason = actionError(error, stage === 'capture' ? 'CAPTURE_FAILED' : 'ACTION_FAILED');
        diagnostics.failure = {
          stage, type, locator: safeLocator(locator, secrets), index,
          url: safePageUrl(page.url(), secrets), durationMs: Math.round(performance.now() - start),
          error: errorRecord(reason),
        };
        throw reason;
      }
    };
    try {
      if (config.fixedTime) await page.clock.setFixedTime(config.fixedTime);
      await navigate(page, config.url, options.navigationTimeout);
      for (const [index, action] of config.actions.entries()) {
        await runStep('actions', action.type, action.locator, () => act(page, action, options.timeout), index);
      }
      for (const [index, spec] of config.ready.entries()) {
        await runStep('ready', 'waitFor', spec.locator, () => wait(page, spec, options.timeout), index);
      }
      if (config.auth?.expectedUrl && page.url() !== new URL(config.auth.expectedUrl).href) {
        throw new DesignError('AUTH_FAILED', 'Final URL differs from auth.expectedUrl. The application may have redirected to sign-in.');
      }
      if (failed()) throw new DesignError('ACTION_FAILED', 'A configured HTTP mock failed to serve its response.');
      checkAbort(signal);
      const capture = config.capture;
      if (capture.mode !== 'element') {
        let before: ContentRegionObservation[] | undefined;
        const image = await screenshot(page, config, async () => { if (inspectContent) before = await inspectContentRegions(page, config); }).catch(error => { throw actionError(error, 'CAPTURE_FAILED'); });
        if (inspectContent) {
          const after = await inspectContentRegions(page, config);
          diagnostics.contentRegions = before && sameContentObservations(before, after) ? after : after.map(region => ({
            ...region, status: 'invalid' as const, reason: 'Content region changed while the screenshot was captured.',
          }));
        }
        return image;
      }
      let image: Buffer | undefined;
      let before: ContentRegionObservation[] | undefined;
      await runStep('capture', 'screenshot', capture.target, async () => { image = await screenshot(page, config, async () => { if (inspectContent) before = await inspectContentRegions(page, config); }); });
      if (!image) throw new DesignError('CAPTURE_FAILED', 'Browser returned no screenshot.');
      if (inspectContent) {
        const after = await inspectContentRegions(page, config);
        diagnostics.contentRegions = before && sameContentObservations(before, after) ? after : after.map(region => ({
          ...region, status: 'invalid' as const, reason: 'Content region changed while the screenshot was captured.',
        }));
      }
      return image;
    } catch (error) {
      checkAbort(signal);
      diagnostics.diagnostic = await page.screenshot({
        animations: 'disabled', caret: 'hide', scale: 'css', timeout: Math.min(options.timeout, 2_500),
      }).catch(() => undefined);
      throw error;
    } finally {
      diagnostics.finalUrl = safePageUrl(page.url(), secrets);
    }
  });
}
