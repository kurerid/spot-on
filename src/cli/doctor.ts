import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { loadPlaywright, usingBrowser } from '../browser.js';
import type { StoragePaths } from '../config/load.js';
import { errorRecord, systemCode } from '../errors.js';

const require = createRequire(import.meta.url);
export function playwrightCli() {
  return join(dirname(require.resolve('playwright/package.json')), 'cli.js');
}

export async function doctor(toolVersion: string, storage: StoragePaths, headless: boolean, sandbox: boolean, signal: AbortSignal) {
  const versions = process.versions.node.split('.').map(Number);
  const supported = versions[0] > 22 || (versions[0] === 22 && versions[1] >= 16);
  const checks: { name: string; ok: boolean; detail: string; recommendation?: string }[] = [
    { name: 'Design Compare', ok: true, detail: toolVersion },
    { name: 'Node.js', ok: supported, detail: process.versions.node, recommendation: supported ? undefined : 'Install Node.js 22.16 or later.' },
  ];
  try {
    const { chromium } = await loadPlaywright();
    const playwrightVersion = (require('playwright/package.json') as { version: string }).version;
    checks.push({ name: 'Playwright', ok: true, detail: playwrightVersion });
    const browserPath = chromium.executablePath();
    try {
      await access(browserPath, constants.X_OK);
      checks.push({ name: 'Chromium executable', ok: true, detail: browserPath });
    } catch {
      // A headless-only installation can still launch Chromium.
      checks.push({ name: 'Chromium headed executable', ok: headless, detail: 'Unavailable',
        recommendation: 'Run design-compare install-browser to install the full browser.' });
    }
    try {
      const version = await usingBrowser({ headless, sandbox, timeout: 10_000, temporaryDir: storage.temporary }, signal, async browser => {
        const page = await browser.newPage();
        await page.goto('about:blank');
        return browser.version();
      });
      checks.push({ name: 'Browser launch', ok: true, detail: `Chromium ${version} · sandbox ${sandbox ? 'enabled' : 'disabled'}` });
    } catch (error) {
      const { message, code } = errorRecord(error);
      const installDeps = `node ${JSON.stringify(playwrightCli())} install-deps chromium`;
      const recommendation = code === 'BROWSER_UNAVAILABLE' ? 'Run design-compare install-browser.'
        : message.includes('libraries') ? installDeps
          : message.includes('display') ? 'Start a graphical session or run doctor in headless mode.'
            : message.includes('sandbox') ? 'Run outside the restricted container or configure Chromium user namespaces.'
              : `If system dependencies are missing, run ${installDeps}`;
      checks.push({ name: 'Browser launch', ok: false, detail: message, recommendation });
    }
  } catch {
    checks.push({
      name: 'Playwright', ok: false, detail: 'Playwright could not be loaded.',
      recommendation: 'Reinstall Design Compare with its dependencies.',
    });
  }
  const directories = [
    ['Config', dirname(storage.config)],
    ['Projects', storage.projects],
    ['Auth', storage.auth],
    ['Results', storage.results],
    ['Cache', storage.temporary],
  ];
  for (const [name, path] of directories) {
    try {
      await mkdir(path, { recursive: true, mode: 0o700 });
      const probe = await mkdtemp(join(path, '.doctor-'));
      await rm(probe, { recursive: true });
      checks.push({ name: `${name} directory`, ok: true, detail: path });
    } catch (error) {
      checks.push({
        name: `${name} directory`, ok: false, detail: `${path} (${systemCode(error) ?? 'I/O error'})`,
        recommendation: 'Check directory permissions or set a DESIGN_COMPARE_*_DIR override.',
      });
    }
  }
  return { ok: checks.every(check => check.ok), checks };
}
