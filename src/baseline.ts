import { lstat, mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import * as z from 'zod';
import type { CaptureEnvironment } from './browser.js';
import type { ResolvedScenario } from './config/load.js';
import { captureSchema, slug } from './config/schema.js';
import { checkAbort, DesignError, systemCode } from './errors.js';
import { assertDistinct, atomicWrite, exists, parseJson, readBounded, sha256, withWriteLock } from './files.js';
import { addPngMetadata, decodePng, extractPngMetadata, PNG_LIMIT } from './png.js';
import { artifactNames, readReport } from './report.js';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const viewport = z.strictObject({ width: z.number().int().positive(), height: z.number().int().positive() });
const environmentSchema = z.strictObject({
  browser: z.literal('chromium'),
  browserVersion: z.string(),
  nodeVersion: z.string(),
  platform: z.string(),
  arch: z.string(),
  osRelease: z.string(),
  viewport,
  deviceScaleFactor: z.number(),
  locale: z.string(),
  timezoneId: z.string(),
  colorScheme: z.enum(['light', 'dark', 'no-preference']),
  reducedMotion: z.enum(['reduce', 'no-preference']),
  headless: z.boolean(),
  sandbox: z.boolean(),
});
const metadataSchema = z.strictObject({
  schemaVersion: z.literal(1),
  approvedAt: z.iso.datetime(),
  toolVersion: z.string(),
  project: slug,
  scenario: slug,
  environment: environmentSchema,
  capture: captureSchema,
  screenshotSha256: hash,
  configurationHash: hash,
  sourceRunId: z.string(),
});
type Metadata = z.output<typeof metadataSchema>;
type ApprovalFields = Pick<Metadata, 'capture' | 'environment' | 'configurationHash' | 'toolVersion'>;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.entries(value).filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1)
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function configurationHash(config: ResolvedScenario) {
  const { project, name, url, viewport, browser, capture, actions, ready, fixedTime, mocks } = config;
  return sha256(canonical({
    project, name, url, viewport, browser, capture, ready, fixedTime,
    actions: actions.map(action => action.type === 'fill' ? { ...action, value: undefined } : action),
    mocks: mocks.map(({ url, method, status }) => ({ url, method, status })),
  }));
}

export async function readBaseline(path: string, config: Pick<ResolvedScenario, 'project' | 'name'>) {
  const bytes = await readBounded(path, PNG_LIMIT, 'Approved baseline', 'BASELINE_MISSING');
  const image = decodePng(bytes, 'Approved baseline');
  const { png, metadata } = extractPngMetadata(bytes);
  let raw: unknown;
  try {
    raw = JSON.parse(metadata.toString('ascii'));
  } catch {
    throw new DesignError('BASELINE_INVALID', 'Approved PNG has unreadable approval metadata.');
  }
  const parsed = metadataSchema.safeParse(raw);
  if (!parsed.success || parsed.data.screenshotSha256 !== sha256(png)) {
    throw new DesignError('BASELINE_INVALID', 'Approved PNG metadata or screenshot hash does not match.');
  }
  if (parsed.data.project !== config.project || parsed.data.scenario !== config.name) {
    throw new DesignError('BASELINE_INVALID', 'Approved baseline belongs to another project or scenario.');
  }
  return { bytes, image, metadata: parsed.data };
}

export function environmentDifferences(metadata: Metadata, environment: CaptureEnvironment, hash: string) {
  const differences = Object.keys(environment).filter(key => key !== 'nodeVersion').filter(key => {
    const field = key as keyof CaptureEnvironment;
    return canonical(metadata.environment[field]) !== canonical(environment[field]);
  });
  if (metadata.configurationHash !== hash) differences.push('configurationHash');
  return differences;
}

const reviewRecord = z.object({
  schemaVersion: z.literal(1),
  toolVersion: z.string().max(40),
  runId: z.string().max(100),
  project: slug,
  scenario: slug,
  mode: z.literal('review'),
  executionStatus: z.literal('success'),
  comparisonStatus: z.enum(['match', 'different']),
  referenceType: z.literal('original'),
  capture: captureSchema,
  actual: viewport.extend({ sha256: hash }),
  configurationHash: hash,
  environment: environmentSchema,
  artifacts: z.object({ actual: z.literal(artifactNames.actual) }),
});

export async function readReviewedActual(path: string, config: ResolvedScenario, configHash: string) {
  const full = resolve(path);
  const raw = parseJson(await readReport(full), 'Review report');
  const parsed = reviewRecord.safeParse(raw);
  if (!parsed.success) throw new DesignError('REVIEW_INVALID', 'Expected a completed Design Compare review report.');
  const report = parsed.data;
  if (report.project !== config.project || report.scenario !== config.name || report.configurationHash !== configHash) {
    throw new DesignError('REVIEW_INVALID', 'Review report belongs to a different project, scenario or capture configuration.');
  }
  const actual = join(dirname(full), artifactNames.actual);
  await assertDistinct(actual, config.baseline);
  await assertDistinct(full, config.baseline);
  const bytes = await readBounded(actual, PNG_LIMIT, 'Reviewed actual');
  const image = decodePng(bytes, 'Reviewed actual');
  if (sha256(bytes) !== report.actual.sha256 || image.width !== report.actual.width || image.height !== report.actual.height) {
    throw new DesignError('REVIEW_INVALID', 'Reviewed actual PNG does not match the report hash and dimensions.');
  }
  return { bytes, environment: report.environment, sourceRunId: report.runId };
}

export async function approvePng(config: ResolvedScenario, options: {
  replace: boolean;
  bytes: Buffer;
  fields: ApprovalFields;
  sourceRunId: string;
  signal: AbortSignal;
}) {
  await mkdir(dirname(config.baseline), { recursive: true, mode: 0o700 });
  const path = join(await realpath(dirname(config.baseline)), basename(config.baseline));
  return withWriteLock(path, async () => {
    checkAbort(options.signal);
    await assertDistinct(config.reference, path);
    let replace = false;
    if (await exists(path)) {
      if (!options.replace) throw new DesignError('BASELINE_EXISTS', 'Baseline exists. Use --replace to authorize an update.');
      if (!(await lstat(path)).isFile()) {
        throw new DesignError('PATH_CONFLICT', 'Baseline destination must be a regular file.');
      }
      await readBaseline(path, config);
      replace = true;
    }
    const metadata = metadataSchema.parse({
      schemaVersion: 1,
      approvedAt: new Date().toISOString(),
      project: config.project,
      scenario: config.name,
      ...options.fields,
      screenshotSha256: sha256(options.bytes),
      sourceRunId: options.sourceRunId,
    });
    try {
      checkAbort(options.signal);
      await atomicWrite(path, addPngMetadata(options.bytes, JSON.stringify(metadata)), replace);
    } catch (error) {
      if (error instanceof DesignError) throw error;
      if (systemCode(error) === 'EEXIST') throw new DesignError('BASELINE_EXISTS', 'Another writer created the baseline.');
      throw new DesignError('FILE_IO', `Cannot publish baseline (${systemCode(error) ?? 'I/O error'}).`);
    }
    return { path, sha256: metadata.screenshotSha256, approvedAt: metadata.approvedAt };
  });
}
