import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type * as z from 'zod';
import { DesignError } from '../errors.js';
import { exists, MiB, parseJson, readBounded } from '../files.js';
import { configDefaultsSchema, globalSchema, MAX_IMAGE_PIXELS, MAX_IMAGE_SIDE, scenarioSchema, slug, sourceScenarioSchema } from './schema.js';
import type { Scenario } from './schema.js';

export type Mode = 'review' | 'approve' | 'verify';
export type ConfigLayer = z.input<typeof configDefaultsSchema>;

export function storagePaths(env = process.env, cwd = process.cwd(), home = homedir()) {
  function root(override: string | undefined, xdg: string | undefined, fallback: string) {
    if (override) return resolve(cwd, override);
    return join(xdg && isAbsolute(xdg) ? xdg : join(home, fallback), 'design-compare');
  }
  const config = root(env.DESIGN_COMPARE_CONFIG_DIR, env.XDG_CONFIG_HOME, '.config');
  const data = root(env.DESIGN_COMPARE_DATA_DIR, env.XDG_DATA_HOME, '.local/share');
  const state = root(env.DESIGN_COMPARE_STATE_DIR, env.XDG_STATE_HOME, '.local/state');
  const cache = root(env.DESIGN_COMPARE_CACHE_DIR, env.XDG_CACHE_HOME, '.cache');
  return {
    config: env.DESIGN_COMPARE_GLOBAL_CONFIG ? resolve(cwd, env.DESIGN_COMPARE_GLOBAL_CONFIG) : join(config, 'config.json'),
    projects: join(data, 'projects'),
    auth: join(data, 'auth'),
    results: join(state, 'results'),
    temporary: join(cache, 'temporary'),
  };
}

export type StoragePaths = ReturnType<typeof storagePaths>;
export interface ResolvedScenario extends Scenario {
  baseline: string;
  outputDir: string;
  storageState?: string;
  temporaryDir: string;
}

export function profilePath(storage: StoragePaths, profile: string) {
  return join(storage.auth, validate(slug, profile, 'Profile name') + '.json');
}

export function validate<T extends z.ZodType>(schema: T, value: unknown, label: string): z.output<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.map(issue => {
    const field = issue.path.length ? issue.path.join('.') : '(root)';
    // Zod's nested union/literal diagnostics can include input values. Never include those.
    if (issue.code === 'invalid_union') return `${field}: does not match an allowed structure`;
    if (issue.code === 'unrecognized_keys') return `${field}: unknown field(s) ${issue.keys.map(key => JSON.stringify(key)).join(', ')}`;
    return `${field}: ${issue.message}`;
  });
  throw new DesignError('CONFIG_INVALID', `${label}: ${issues.slice(0, 8).join('; ')}`);
}

export function httpUrl(value: string, base?: string): URL {
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new DesignError('CONFIG_INVALID', 'Provide an absolute HTTP(S) URL or a route with baseUrl.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new DesignError('CONFIG_INVALID', 'URLs must use HTTP or HTTPS and have no embedded credentials.');
  }
  return url;
}

export function reportUrl(value: string) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.origin + url.pathname : undefined;
  } catch {
    return undefined;
  }
}

export function numeric(value: string, name: string) {
  if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) || !Number.isFinite(Number(value))) {
    throw new DesignError('INVALID_ARGUMENT', `${name} must be a finite number.`);
  }
  return Number(value);
}

function environmentLayer(env: NodeJS.ProcessEnv): ConfigLayer {
  function bool(value: string | undefined, key: string) {
    if (value === undefined) return undefined;
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    throw new DesignError('CONFIG_INVALID', `${key} must be true, false, 1 or 0.`);
  }
  function num(value: string | undefined, key: string) {
    return value === undefined ? undefined : numeric(value, key);
  }
  const auth = authInput(env.DESIGN_COMPARE_AUTH_PROFILE, env.DESIGN_COMPARE_STORAGE_STATE);
  return {
    url: env.DESIGN_COMPARE_URL,
    reference: env.DESIGN_COMPARE_REFERENCE,
    baseline: env.DESIGN_COMPARE_BASELINE,
    outputDir: env.DESIGN_COMPARE_OUTPUT_DIR,
    viewport: {
      width: num(env.DESIGN_COMPARE_WIDTH, 'DESIGN_COMPARE_WIDTH'),
      height: num(env.DESIGN_COMPARE_HEIGHT, 'DESIGN_COMPARE_HEIGHT'),
    },
    browser: {
      headless: bool(env.DESIGN_COMPARE_HEADLESS, 'DESIGN_COMPARE_HEADLESS'),
      sandbox: bool(env.DESIGN_COMPARE_BROWSER_SANDBOX, 'DESIGN_COMPARE_BROWSER_SANDBOX'),
    },
    auth,
    comparison: {
      threshold: num(env.DESIGN_COMPARE_THRESHOLD, 'DESIGN_COMPARE_THRESHOLD'),
      maxDiffPixelRatio: num(env.DESIGN_COMPARE_MAX_DIFF_PIXEL_RATIO, 'DESIGN_COMPARE_MAX_DIFF_PIXEL_RATIO'),
      maxDiffPixels: num(env.DESIGN_COMPARE_MAX_DIFF_PIXELS, 'DESIGN_COMPARE_MAX_DIFF_PIXELS'),
      includeAA: bool(env.DESIGN_COMPARE_INCLUDE_AA, 'DESIGN_COMPARE_INCLUDE_AA'),
    },
    environment: env.DESIGN_COMPARE_ENVIRONMENT as Scenario['environment'] | undefined,
  };
}

export function authInput(profile?: string, storageState?: string): ConfigLayer['auth'] {
  if (profile !== undefined && storageState !== undefined) {
    throw new DesignError('INVALID_ARGUMENT', 'Choose either an auth profile or a storageState path.');
  }
  if (profile !== undefined) return { profile };
  if (storageState !== undefined) return { storageState };
  return undefined;
}

function resolvePaths(layer: ConfigLayer, directory: string): ConfigLayer {
  const path = (value: string | undefined) => value === undefined || value === '' ? value : resolve(directory, value);
  return {
    ...layer,
    reference: path(layer.reference),
    baseline: path(layer.baseline),
    outputDir: path(layer.outputDir),
    auth: layer.auth && 'storageState' in layer.auth
      ? { ...layer.auth, storageState: path(layer.auth.storageState)! }
      : layer.auth,
    mocks: layer.mocks?.map(mock => 'fixture' in mock ? { ...mock, fixture: path(mock.fixture)! } : mock),
  };
}

function defined<T extends object>(record: T): Partial<T> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as Partial<T>;
}

function merge(a: ConfigLayer, b: ConfigLayer): ConfigLayer {
  return {
    ...a, ...defined(b),
    viewport: { ...a.viewport, ...defined(b.viewport ?? {}) },
    browser: { ...a.browser, ...defined(b.browser ?? {}) },
    comparison: { ...a.comparison, ...defined(b.comparison ?? {}) },
  };
}

export async function loadScenario(mode: Mode, cli: ConfigLayer, options: {
  config?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  storage?: StoragePaths;
} = {}): Promise<ResolvedScenario> {
  const { env = process.env, cwd = process.cwd(), storage = storagePaths(env, cwd) } = options;
  let global: ConfigLayer = {};
  if (env.DESIGN_COMPARE_GLOBAL_CONFIG || await exists(storage.config)) {
    const raw = parseJson(await readBounded(storage.config, MiB, 'Global config'), 'Global config');
    validate(globalSchema, raw, 'Global config');
    const config = raw as z.input<typeof globalSchema>;
    global = resolvePaths(config.defaults ?? {}, dirname(storage.config));
  }
  let scenario: ConfigLayer = {};
  const file = options.config ?? env.DESIGN_COMPARE_SCENARIO;
  if (file !== undefined) {
    const path = resolve(cwd, file);
    const raw = parseJson(await readBounded(path, MiB, 'Scenario'), 'Scenario');
    validate(sourceScenarioSchema, raw, 'Scenario');
    const { $schema, schemaVersion, ...fields } = raw as z.input<typeof sourceScenarioSchema>;
    scenario = resolvePaths(fields, dirname(path));
  }
  const envLayer = environmentLayer(env);
  validate(configDefaultsSchema, envLayer, 'Environment');
  validate(configDefaultsSchema, cli, 'CLI options');
  const effective = [scenario, resolvePaths(envLayer, cwd), resolvePaths(cli, cwd)].reduce(merge, global);
  const config = validate(scenarioSchema, { schemaVersion: 1, ...effective }, 'Effective scenario');
  const base = config.baseUrl ? httpUrl(config.baseUrl).href : undefined;
  const url = httpUrl(config.url, base).href;
  if (config.auth?.expectedUrl) httpUrl(config.auth.expectedUrl);
  const factor = Math.max(1, config.browser.deviceScaleFactor);
  const width = Math.ceil(config.viewport.width * factor);
  const height = Math.ceil(config.viewport.height * factor);
  if (width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE || width * height > MAX_IMAGE_PIXELS) {
    throw new DesignError('IMAGE_LIMIT', 'Viewport or its device backing surface exceeds the screenshot size limit.');
  }
  if (mode === 'review' && !config.reference) {
    throw new DesignError('CONFIG_INVALID', 'Review requires --reference or scenario.reference.');
  }
  if (mode === 'review') {
    const shiftPixels = config.comparison.shiftRegions.reduce((total, region) => total + region.width * region.height, 0);
    if (shiftPixels > 250_000) {
      throw new DesignError('CONFIG_INVALID', 'comparison.shiftRegions may cover at most 250000 pixels in total.');
    }
  }
  const state = config.auth && ('profile' in config.auth ? profilePath(storage, config.auth.profile) : config.auth.storageState);
  return {
    ...config,
    url,
    baseline: config.baseline ?? join(storage.projects, config.project, config.name, 'approved.png'),
    outputDir: config.outputDir ?? storage.results,
    storageState: state,
    temporaryDir: storage.temporary,
    comparison: {
      ...config.comparison,
      maxDiffPixelRatio: config.comparison.maxDiffPixelRatio ?? (config.comparison.maxDiffPixels === undefined ? 0.005 : undefined),
    },
  };
}
