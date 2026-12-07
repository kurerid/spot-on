import { chmod, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { Browser } from 'playwright';
import { navigate, usingBrowser } from './browser.js';
import { httpUrl, profilePath } from './config/load.js';
import type { StoragePaths } from './config/load.js';
import { checkAbort, DesignError, systemCode } from './errors.js';
import { atomicWrite, exists, jsonText, MiB, parseJson, readBounded, withWriteLock } from './files.js';

async function authDirectory(storage: StoragePaths) {
  await mkdir(storage.auth, { recursive: true, mode: 0o700 });
  if (!(await lstat(storage.auth)).isDirectory()) throw new DesignError('AUTH_FAILED', 'Auth directory must be a regular directory.');
  if (process.platform !== 'win32') await chmod(storage.auth, 0o700);
}

async function confirmSave(browser: Browser, signal: AbortSignal) {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  const abort = () => rl.close();
  signal.addEventListener('abort', abort, { once: true });
  browser.on('disconnected', abort);
  try {
    if (!browser.isConnected()) return false;
    return await new Promise<boolean>(resolve => {
      rl.once('close', () => resolve(false));
      rl.question('Sign in in Chromium, then type SAVE here to save the browser session: ', answer => resolve(answer.trim() === 'SAVE'));
    });
  } finally {
    signal.removeEventListener('abort', abort);
    browser.off('disconnected', abort);
    rl.close();
  }
}

export async function authLogin(storage: StoragePaths, options: {
  profile: string; url: string; replace: boolean; sandbox: boolean; signal: AbortSignal;
}) {
  if (!process.stdin.isTTY) throw new DesignError('AUTH_FAILED', 'Auth login needs an interactive terminal.');
  const url = httpUrl(options.url).href;
  const path = profilePath(storage, options.profile);
  try {
    await authDirectory(storage);
    if (!options.replace && await exists(path)) {
      throw new DesignError('WRITE_CONFLICT', 'Auth profile exists. Use --replace to authorize an update.');
    }
    return await usingBrowser({ headless: false, sandbox: options.sandbox, timeout: 15_000, temporaryDir: storage.temporary }, options.signal, async browser => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await navigate(page, url, 30_000);
      if (!await confirmSave(browser, options.signal)) {
        checkAbort(options.signal);
        throw new DesignError('AUTH_FAILED', 'Saving browser state was cancelled.');
      }
      const state = jsonText(await context.storageState({ indexedDB: true }));
      if (Buffer.byteLength(state) > 16 * MiB) throw new DesignError('FILE_LIMIT', 'Browser storageState exceeds 16 MiB.');
      await withWriteLock(path, async () => {
        checkAbort(options.signal);
        let replace = false;
        if (await exists(path)) {
          if (!options.replace || !(await lstat(path)).isFile()) {
            throw new DesignError('WRITE_CONFLICT', 'Cannot replace the selected auth profile.');
          }
          const existing = parseJson(await readBounded(path, 16 * MiB, 'Auth profile'), 'Auth profile') as { cookies?: unknown; origins?: unknown } | null;
          if (!existing || !Array.isArray(existing.cookies) || !Array.isArray(existing.origins)) {
            throw new DesignError('AUTH_FAILED', 'Existing file is not a storageState profile.');
          }
          replace = true;
        }
        await atomicWrite(path, state, replace);
      });
      return { profile: options.profile, path };
    });
  } catch (error) {
    if (error instanceof DesignError) throw error;
    throw new DesignError('AUTH_FAILED', `Could not save auth profile (${systemCode(error) ?? 'browser or I/O error'}).`);
  }
}

export async function listProfiles(storage: StoragePaths) {
  try {
    const files = await readdir(storage.auth, { withFileTypes: true });
    return files.filter(file => file.isFile() && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.json$/.test(file.name))
      .map(file => file.name.slice(0, -5)).sort();
  } catch (error) {
    if (systemCode(error) === 'ENOENT') return [];
    throw new DesignError('AUTH_FAILED', 'Cannot list auth profiles.');
  }
}

export async function removeProfile(storage: StoragePaths, name: string, confirm: boolean) {
  if (!confirm) throw new DesignError('APPROVAL_REQUIRED', 'Removing a stored profile requires --confirm.');
  const path = profilePath(storage, name);
  try {
    if (!await exists(path)) throw new DesignError('FILE_NOT_FOUND', 'Auth profile does not exist.');
    if (!(await lstat(storage.auth)).isDirectory()) throw new DesignError('AUTH_FAILED', 'Auth directory must be a regular directory.');
    await withWriteLock(path, async () => {
      if (!(await lstat(path)).isFile()) throw new DesignError('AUTH_FAILED', 'Auth profile must be a regular file.');
      await rm(path);
    });
  } catch (error) {
    if (error instanceof DesignError) throw error;
    throw new DesignError('AUTH_FAILED', 'Cannot remove auth profile.');
  }
}
