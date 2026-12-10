#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Command, CommanderError, Option } from 'commander';
import { authLogin, listProfiles, removeProfile } from '../auth.js';
import { authInput, loadScenario, numeric, storagePaths } from '../config/load.js';
import type { ConfigLayer, Mode } from '../config/load.js';
import { DesignError, errorRecord, systemCode } from '../errors.js';
import { atomicWrite, exists, jsonText } from '../files.js';
import { terminalReport } from '../report.js';
import { latestReport, runScenario } from '../run.js';
import { doctor, playwrightCli } from './doctor.js';

const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
const controller = new AbortController();
const interrupt = () => controller.abort();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, interrupt);

interface CommonOptions { json?: boolean; verbose?: boolean }
interface BrowserFlags { headed?: boolean; headless?: boolean; browserSandbox?: boolean }
interface ScenarioFlags extends CommonOptions, BrowserFlags {
  config?: string; url?: string; reference?: string; baseline?: string; outputDir?: string;
  width?: string; height?: string; target?: string; fullPage?: boolean;
  profile?: string; storageState?: string; threshold?: string; maxDiffPixelRatio?: string; maxDiffPixels?: string;
  includeAa?: boolean; project?: string; name?: string; environment?: ConfigLayer['environment'];
  shiftRegion?: string[];
  confirm?: boolean; replace?: boolean; fromReview?: string;
}

const program = new Command()
  .name('design-compare')
  .description('Compare Chromium screenshots with design PNGs and approved visual baselines')
  .version(version)
  .showHelpAfterError()
  .exitOverride()
  .configureOutput({ writeErr: () => undefined });

function outputOptions(command: Command) {
  return command.option('--json', 'write one JSON object to stdout')
    .option('--verbose', 'write progress and diagnostic context to stderr');
}

function browserOptions(command: Command) {
  return command
    .addOption(new Option('--headless', 'run Chromium without a window').conflicts('headed'))
    .addOption(new Option('--headed', 'open Chromium in a visible window').conflicts('headless'))
    .addOption(new Option('--browser-sandbox', 'enable Chromium sandbox'))
    .addOption(new Option('--no-browser-sandbox', 'explicitly disable Chromium sandbox'));
}

function simpleModeOptions(command: Command) {
  return browserOptions(outputOptions(command))
    .option('-c, --config <file>', 'JSON scenario file')
    .option('--url <url>', 'application URL')
    .option('--reference <png>', 'original design PNG')
    .option('--baseline <png>', 'approved PNG path')
    .option('--output-dir <directory>', 'results root')
    .option('--project <name>', 'project identifier')
    .option('--name <name>', 'scenario identifier')
    .option('--width <pixels>', 'viewport width')
    .option('--height <pixels>', 'viewport height')
    .addOption(new Option('--target <css>', 'capture a single element by CSS').conflicts('fullPage'))
    .addOption(new Option('--full-page', 'capture the complete scrollable page').conflicts('target'))
    .option('--profile <name>', 'saved auth profile')
    .option('--storage-state <file>', 'Playwright storageState JSON')
    .option('--threshold <number>', 'pixel color sensitivity from 0 to 1')
    .option('--max-diff-pixel-ratio <number>', 'allowed ratio of differing pixels from 0 to 1')
    .option('--max-diff-pixels <count>', 'allowed absolute number of differing pixels')
    .option('--include-aa', 'include antialiasing differences')
    .addOption(new Option('--environment <policy>', 'baseline environment compatibility').choices(['strict', 'warn', 'ignore']));
}

function shiftRegions(values: string[] | undefined) {
  if (values === undefined) return undefined;
  return values.map(value => {
    const values = value.split(',');
    if (values.length !== 4 || values.some(part => !/^\d+$/.test(part))) {
      throw new DesignError('INVALID_ARGUMENT', '--shift-region must be x,y,width,height using non-negative integers.');
    }
    const [x, y, width, height] = values.map(Number);
    return { x, y, width, height };
  });
}

function browserSandbox(value: boolean | undefined) {
  const env = process.env.DESIGN_COMPARE_BROWSER_SANDBOX;
  if (value !== undefined || env === undefined) return value ?? true;
  if (env === 'true' || env === '1') return true;
  if (env === 'false' || env === '0') return false;
  throw new DesignError('CONFIG_INVALID', 'DESIGN_COMPARE_BROWSER_SANDBOX must be true, false, 1 or 0.');
}

function layer(options: ScenarioFlags): ConfigLayer {
  const num = (value: string | undefined, flag: string) => value === undefined ? undefined : numeric(value, flag);
  return {
    url: options.url, reference: options.reference, baseline: options.baseline, outputDir: options.outputDir,
    project: options.project, name: options.name, environment: options.environment,
    viewport: { width: num(options.width, '--width'), height: num(options.height, '--height') },
    browser: { headless: options.headed ? false : options.headless, sandbox: options.browserSandbox },
    capture: options.target !== undefined ? { mode: 'element', target: { css: options.target } }
      : options.fullPage ? { mode: 'fullPage' } : undefined,
    auth: authInput(options.profile, options.storageState),
    comparison: {
      threshold: num(options.threshold, '--threshold'),
      maxDiffPixelRatio: num(options.maxDiffPixelRatio, '--max-diff-pixel-ratio'),
      maxDiffPixels: num(options.maxDiffPixels, '--max-diff-pixels'),
      includeAA: options.includeAa,
      shiftRegions: shiftRegions(options.shiftRegion),
    },
  };
}

function emit(json: boolean | undefined, value: unknown, human: string) {
  process.stdout.write(json ? jsonText(value) : human + '\n');
}

let activeMode: Mode | undefined;
const descriptions = {
  review: 'compare the current interface with an original design PNG',
  approve: 'save an explicitly approved screenshot as the baseline',
  verify: 'check the current interface for regressions against the approved baseline',
} as const;

for (const mode of ['review', 'approve', 'verify'] as const) {
  const command = simpleModeOptions(program.command(mode).description(descriptions[mode]));
  if (mode === 'review') command
    .option('--shift-region <x,y,width,height>', 'analyze a reference PNG region for a pixel offset', (value, previous: string[] = []) => [...previous, value]);
  if (mode === 'approve') command
    .option('--confirm', 'explicitly authorize approval')
    .option('--replace', 'explicitly authorize replacing an existing approved baseline')
    .option('--from-review <report.json>', 'approve the exact actual.png from a completed review');
  command.action(async (options: ScenarioFlags) => {
    activeMode = mode;
    if (mode === 'approve' && !options.confirm) {
      throw new DesignError('APPROVAL_REQUIRED', 'Approve requires the explicit --confirm flag.');
    }
    const log = options.verbose ? (message: string) => process.stderr.write(`[${mode}] ${message}\n`) : undefined;
    log?.('Resolving and validating scenario configuration.');
    const config = await loadScenario(mode, layer(options), { config: options.config });
    const { report, exitCode } = await runScenario(mode, config, {
      toolVersion: version,
      signal: controller.signal,
      confirm: options.confirm, replace: options.replace, fromReview: options.fromReview,
      log,
    });
    log?.(`Finished in ${report.durationMs} ms${report.failure ? ` at ${report.failure.stage} ${report.failure.index ?? ''}` : ''}.`);
    emit(options.json, report, terminalReport(report));
    process.exitCode = exitCode;
  });
}

outputOptions(program.command('init').description('write an example scenario without overwriting existing files'))
  .option('-o, --output <file>', 'destination JSON file', 'design-compare.json')
  .option('--force', 'authorize overwriting the destination')
  .action(async (options: CommonOptions & { output: string; force?: boolean }) => {
    const path = resolve(options.output);
    const template = {
      schemaVersion: 1, name: 'homepage', project: 'my-app', url: 'http://localhost:5173/',
      reference: './design.png', viewport: { width: 1440, height: 900 }, capture: { mode: 'viewport' },
    };
    try {
      await mkdir(dirname(path), { recursive: true });
      const writingOverExisting = options.force === true && await exists(path);
      if (writingOverExisting && !(await lstat(path)).isFile()) {
        throw new DesignError('PATH_CONFLICT', 'Init can only replace a regular file.');
      }
      await atomicWrite(path, jsonText(template), writingOverExisting);
    } catch (error) {
      if (error instanceof DesignError) throw error;
      if (systemCode(error) === 'EEXIST') throw new DesignError('WRITE_CONFLICT', 'Scenario already exists. Use --force to replace it.');
      throw new DesignError('FILE_IO', `Cannot write scenario (${systemCode(error) ?? 'I/O error'}).`);
    }
    emit(options.json, { path }, `Scenario created at ${path}`);
  });

browserOptions(outputOptions(program.command('doctor').description('check Node.js, Playwright, Chromium and storage')))
  .action(async (options: CommonOptions & BrowserFlags) => {
    if (options.verbose) process.stderr.write('[doctor] Testing Chromium launch and storage access.\n');
    const result = await doctor(version, storagePaths(), !options.headed, browserSandbox(options.browserSandbox), controller.signal);
    emit(options.json, result, result.checks.map(check =>
      `${check.ok ? 'OK' : 'ERROR'}  ${check.name} · ${check.detail}${check.recommendation ? '\n     ' + check.recommendation : ''}`).join('\n'));
    process.exitCode = result.ok ? 0 : 2;
  });

program.command('install-browser').description('install the Chromium build matching the installed Playwright')
  .action(async () => {
    const code = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, [playwrightCli(), 'install', 'chromium'], {
        stdio: 'inherit', signal: controller.signal,
      });
      child.once('error', reject);
      child.once('exit', status => resolve(status ?? 2));
    });
    if (code !== 0) throw new DesignError('BROWSER_UNAVAILABLE', 'Playwright could not install Chromium.');
  });

outputOptions(program.command('latest').description('find the latest completed JSON report for a project and scenario'))
  .option('--project <name>', 'project identifier', 'default')
  .option('--name <name>', 'scenario identifier', 'default')
  .option('--output-dir <directory>', 'results root')
  .action(async (options: CommonOptions & { project: string; name: string; outputDir?: string }) => {
    const directory = options.outputDir ?? process.env.DESIGN_COMPARE_OUTPUT_DIR ?? storagePaths().results;
    const path = await latestReport(resolve(directory), options.project, options.name);
    emit(options.json, { path }, path);
  });

const auth = program.command('auth').description('manage local Playwright login profiles');
outputOptions(auth.command('login').description('sign in manually in an isolated headed Chromium'))
  .requiredOption('--url <url>', 'login URL')
  .requiredOption('--profile <name>', 'local profile name')
  .option('--replace', 'authorize replacing a saved profile')
  .addOption(new Option('--browser-sandbox', 'enable Chromium sandbox'))
    .addOption(new Option('--no-browser-sandbox', 'explicitly disable Chromium sandbox'))
  .action(async (options: CommonOptions & { url: string; profile: string; replace?: boolean; browserSandbox?: boolean }) => {
    const result = await authLogin(storagePaths(), { ...options, replace: options.replace ?? false,
      sandbox: browserSandbox(options.browserSandbox), signal: controller.signal });
    emit(options.json, result, `Saved auth profile ${result.profile}`);
  });
outputOptions(auth.command('list').description('list local auth profile names'))
  .action(async (options: CommonOptions) => {
    const profiles = await listProfiles(storagePaths());
    emit(options.json, { profiles }, profiles.length ? profiles.join('\n') : 'No saved auth profiles.');
  });
outputOptions(auth.command('remove').description('delete a local auth profile'))
  .requiredOption('--profile <name>', 'local profile name')
  .option('--confirm', 'explicitly authorize deletion')
  .action(async (options: CommonOptions & { profile: string; confirm?: boolean }) => {
    await removeProfile(storagePaths(), options.profile, options.confirm ?? false);
    emit(options.json, { profile: options.profile, removed: true }, `Removed auth profile ${options.profile}`);
  });

try {
  if (process.argv.length === 2) program.outputHelp();
  else await program.parseAsync(process.argv);
} catch (error) {
  if (!(error instanceof CommanderError && error.exitCode === 0)) {
    const converted = controller.signal.aborted
      ? new DesignError('INTERRUPTED', 'Interrupted by a termination signal.')
      : error instanceof CommanderError ? new DesignError('INVALID_ARGUMENT', error.message) : error;
    const record = errorRecord(converted);
    if (process.argv.includes('--json')) {
      process.stdout.write(jsonText({
        schemaVersion: 1, toolVersion: version, mode: activeMode,
        executionStatus: 'error', comparisonStatus: 'not-run', warnings: [], errors: [record],
      }));
    } else {
      process.stderr.write(`${record.code}: ${record.message}\n`);
    }
    process.exitCode = 2;
  }
} finally {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.off(signal, interrupt);
}
