import { randomUUID } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { approvePng, configurationHash, environmentDifferences, readBaseline, readReviewedActual } from './baseline.js';
import { captureScenario, safeLocator, safePageUrl, scenarioSecrets } from './browser.js';
import type { BrowserDiagnostics } from './browser.js';
import { compareImages } from './comparison.js';
import { validate } from './config/load.js';
import type { Mode, ResolvedScenario } from './config/load.js';
import { slug } from './config/schema.js';
import { asDesignError, checkAbort, DesignError, errorRecord, systemCode } from './errors.js';
import { assertDistinct, exists, readBounded, sha256 } from './files.js';
import { decodePng, PNG_LIMIT } from './png.js';
import type { Image } from './png.js';
import { artifactNames, saveArtifact, writeReport } from './report.js';
import type { Report } from './report.js';

interface RunOptions {
  toolVersion: string;
  signal: AbortSignal;
  confirm?: boolean;
  replace?: boolean;
  fromReview?: string;
  log?: (message: string) => void;
}

function safeJsonFields(config: ResolvedScenario) {
  const secrets = scenarioSecrets(config);
  const { capture } = config;
  return {
    url: safePageUrl(config.url, secrets),
    capture: capture.mode === 'element' ? { ...capture, target: safeLocator(capture.target, secrets) } : capture,
  };
}

async function artifact(report: Report, key: Parameters<typeof saveArtifact>[1], bytes: Buffer) {
  try {
    await saveArtifact(report, key, bytes);
  } catch (error) {
    throw new DesignError('REPORT_WRITE_FAILED', `Cannot write ${artifactNames[key]} (${systemCode(error) ?? 'I/O error'}).`);
  }
}

function describe(image: Image) {
  return { width: image.width, height: image.height };
}

export async function runScenario(mode: Mode, config: ResolvedScenario, options: RunOptions) {
  const start = performance.now();
  const startedAt = new Date().toISOString();
  const runId = `${startedAt.replace(/:/g, '-')}-${randomUUID()}`;
  const resultDir = join(config.outputDir, config.project, config.name, runId);
  try {
    await mkdir(resultDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new DesignError('REPORT_WRITE_FAILED', `Cannot create result directory (${systemCode(error) ?? 'I/O error'}).`);
  }
  const diagnostics: BrowserDiagnostics = { mocks: [] };
  const report: Report = {
    schemaVersion: 1,
    toolVersion: options.toolVersion,
    runId, startedAt, durationMs: 0,
    project: config.project, scenario: config.name, mode,
    executionStatus: 'success',
    comparisonStatus: 'not-run',
    referenceType: mode === 'approve' ? null : mode === 'review' ? 'original' : 'approved',
    ...safeJsonFields(config),
    configurationHash: configurationHash(config),
    environmentPolicy: config.environment,
    authenticated: !!config.storageState,
    sandboxEnabled: config.browser.sandbox,
    fixedTime: config.fixedTime,
    mocks: [],
    resultDir,
    reportPath: join(resultDir, artifactNames.json),
    artifacts: {},
    warnings: [], errors: [],
  };
  if (!config.browser.sandbox) report.warnings.push('Chromium sandbox was explicitly disabled.');
  try {
    checkAbort(options.signal);
    await assertDistinct(config.reference, config.baseline);
    if (mode === 'approve') {
      if (!options.confirm) throw new DesignError('APPROVAL_REQUIRED', 'Approve requires the explicit --confirm flag.');
      if (!options.replace && await exists(config.baseline)) {
        throw new DesignError('BASELINE_EXISTS', 'Baseline exists. Use --replace to authorize an update.');
      }
    }
    const baseline = mode === 'verify' ? await readBaseline(config.baseline, config) : undefined;
    let reference = baseline?.image;
    if (baseline) await artifact(report, 'reference', baseline.bytes);
    if (mode === 'review' && config.reference) {
      const bytes = await readBounded(config.reference, PNG_LIMIT, 'Original reference');
      reference = decodePng(bytes, 'Original reference');
      await artifact(report, 'reference', bytes);
    }
    if (reference) report.reference = describe(reference);

    const reuse = mode === 'approve' && options.fromReview !== undefined;
    options.log?.(reuse ? 'Checking review report and PNG hash.' : 'Launching Chromium and running the scenario.');
    const reviewed = reuse ? await readReviewedActual(options.fromReview!, config, report.configurationHash) : undefined;
    const bytes = reviewed?.bytes ?? await captureScenario(config, diagnostics, options.signal, mode === 'review');
    checkAbort(options.signal);
    const actual = decodePng(bytes, 'Actual screenshot');
    report.actual = { ...describe(actual), sha256: sha256(bytes) };
    await artifact(report, 'actual', bytes);
    const environment = reviewed?.environment ?? diagnostics.environment;
    report.environment = environment;
    if (!environment) throw new DesignError('CAPTURE_FAILED', 'Capture environment is unavailable.');
    if (mode === 'approve') {
      report.approved = {
        ...await approvePng(config, {
          replace: options.replace ?? false,
          bytes,
          fields: {
            capture: report.capture,
            environment,
            configurationHash: report.configurationHash,
            toolVersion: options.toolVersion,
          },
          sourceRunId: reviewed?.sourceRunId ?? runId,
          signal: options.signal,
        }),
        fromReview: reuse,
      };
    } else if (reference) {
      if (baseline && config.environment !== 'ignore') {
        const differences = environmentDifferences(baseline.metadata, environment, report.configurationHash);
        if (differences.length) {
          report.environmentDifferences = differences;
          const message = `Baseline environment or capture configuration differs: ${differences.join(', ')}.`;
          if (config.environment === 'strict') throw new DesignError('BASELINE_INCOMPATIBLE', message);
          report.warnings.push(message);
        }
      }
      options.log?.('Comparing PNG pixels.');
      let comparison: ReturnType<typeof compareImages>;
      try {
        comparison = compareImages(reference, actual, config.comparison, mode === 'review');
      } catch (error) {
        if (error instanceof DesignError) throw error;
        throw new DesignError('COMPARISON_FAILED', 'Pixel comparison or PNG encoding failed.');
      }
      checkAbort(options.signal);
      report.comparison = comparison.metrics;
      if (mode === 'review') report.shiftAnalysis = comparison.shiftAnalysis;
      if (mode === 'review') {
        report.contentRegions = diagnostics.contentRegions;
        for (const region of diagnostics.contentRegions ?? []) {
          const { x, y, width, height } = region.reference;
          if (region.status === 'excluded' && (!comparison.metrics.dimensionsMatch || x + width > reference.width || y + height > reference.height
            || x + width > actual.width || y + height > actual.height)) {
            region.status = 'invalid';
            region.reason = 'Reference region does not fit in the shared screenshot area.';
          }
        }
        const excluded = diagnostics.contentRegions?.filter(region => region.status === 'excluded').map(region => ({
          ...region.reference,
          reason: `confirmed empty content region: ${region.id}`,
        })) ?? [];
        if (excluded.length) {
          try {
            const content = compareImages(reference, actual, {
              ...config.comparison,
              ignoreRegions: [...config.comparison.ignoreRegions, ...excluded],
              shiftRegions: [], contentRegions: [],
            }, false, false);
            report.contentComparison = content.metrics;
          } catch (error) {
            if (error instanceof DesignError && error.code === 'ALL_PIXELS_MASKED') {
              for (const region of diagnostics.contentRegions ?? []) {
                if (region.status === 'excluded') {
                  region.status = 'invalid';
                  region.reason = 'Exclusion would cover every comparable pixel.';
                }
              }
              report.warnings.push('Content-region exclusion covers every comparable pixel. The primary comparison remains available.');
            } else throw error;
          }
        }
      }
      report.comparisonStatus = comparison.metrics.dimensionsMatch && comparison.metrics.differentPixels === 0 ? 'match' : 'different';
      if (!comparison.metrics.dimensionsMatch) report.warnings.push('PNG dimensions differ. Pixel metrics cover the shared area.');
      if (comparison.diff && comparison.overlay) {
        await artifact(report, 'diff', comparison.diff);
        await artifact(report, 'overlay', comparison.overlay);
      } else {
        report.warnings.push('Common diagnostic canvas exceeds the size limit. Original PNGs and overlap metrics are available.');
      }
    }
  } catch (error) {
    report.executionStatus = 'error';
    report.errors.push(errorRecord(error));
    if (diagnostics.diagnostic) {
      await artifact(report, 'diagnostic', diagnostics.diagnostic).catch(failure => {
        report.warnings.push(asDesignError(failure).message);
      });
    }
  }
  report.environment ??= diagnostics.environment;
  report.finalUrl = diagnostics.finalUrl;
  report.mocks = diagnostics.mocks;
  report.failure = diagnostics.failure;
  report.durationMs = Math.round(performance.now() - start);
  try {
    await writeReport(report);
  } catch (error) {
    report.executionStatus = 'error';
    delete report.artifacts.json;
    delete report.artifacts.html;
    report.errors.push(errorRecord(new DesignError('REPORT_WRITE_FAILED', `Cannot write report (${systemCode(error) ?? 'I/O error'}).`)));
  }
  const exitCode = report.executionStatus === 'error' ? 2
    : mode === 'verify' && (!report.comparison?.dimensionsMatch || !report.comparison.withinTolerance) ? 1 : 0;
  return { report, exitCode };
}

export async function latestReport(root: string, project: string, scenario: string) {
  const directory = join(root, validate(slug, project, 'Project name'), validate(slug, scenario, 'Scenario name'));
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (systemCode(error) !== 'ENOENT') throw error;
    return [];
  });
  const candidates = entries.filter(entry => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(entry.name));
  for (const candidate of candidates.map(({ name }) => name).sort().reverse()) {
    const path = join(directory, candidate, artifactNames.json);
    if (await exists(path)) return path;
  }
  throw new DesignError('FILE_NOT_FOUND', 'No report found for this project and scenario.');
}
