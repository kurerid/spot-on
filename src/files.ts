import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, realpath, rename, rm, rmdir, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { DesignError, systemCode } from './errors.js';
import type { ErrorCode } from './errors.js';

export const MiB = 1024 * 1024;

export async function readBounded(path: string, limit: number, label: string, missing: ErrorCode = 'FILE_NOT_FOUND') {
  try {
    if (!(await stat(path)).isFile()) throw new DesignError('FILE_IO', `${label} must be a regular file.`);
    const file = await open(path, 'r');
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new DesignError('FILE_IO', `${label} must be a regular file.`);
      if (info.size > limit) throw new DesignError('FILE_LIMIT', `${label} exceeds the ${limit / MiB} MiB limit.`);
      const bytes = Buffer.alloc(info.size + 1);
      let bytesRead = 0;
      while (bytesRead < bytes.length) {
        const part = await file.read({ buffer: bytes, offset: bytesRead, length: bytes.length - bytesRead, position: bytesRead });
        if (!part.bytesRead) break;
        bytesRead += part.bytesRead;
      }
      if (bytesRead !== info.size) throw new DesignError('FILE_IO', `${label} changed while being read.`);
      return bytes.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof DesignError) throw error;
    if (systemCode(error) === 'ENOENT') throw new DesignError(missing, `${label} does not exist.`);
    throw new DesignError('FILE_IO', `Cannot read ${label.toLowerCase()} (${systemCode(error) ?? 'I/O error'}).`);
  }
}

export function parseJson(data: Buffer, label: string): unknown {
  try {
    return JSON.parse(data.toString('utf8').replace(/^\uFEFF/, '')) as unknown;
  } catch {
    throw new DesignError('CONFIG_INVALID', `${label} is not valid JSON.`);
  }
}

export function jsonText(data: unknown) {
  return JSON.stringify(data, null, 2) + '\n';
}

export function sha256(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

export async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (systemCode(error) === 'ENOENT') return false;
    throw error;
  }
}

export async function assertDistinct(source: string | undefined, target: string) {
  if (!source) return;
  const sourcePath = await realpath(source).catch(error => {
    if (systemCode(error) !== 'ENOENT') throw error;
    return resolve(source);
  });
  const targetPath = await realpath(target).catch(async error => {
    if (systemCode(error) !== 'ENOENT') throw error;
    const directory = await realpath(dirname(target)).catch(parentError => {
      if (systemCode(parentError) !== 'ENOENT') throw parentError;
      return dirname(resolve(target));
    });
    return join(directory, basename(target));
  });
  const sameFile = await Promise.all([stat(source), stat(target)]).then(([a, b]) => (
    a.dev === b.dev && a.ino === b.ino
  )).catch(error => {
    if (systemCode(error) !== 'ENOENT') throw error;
    return false;
  });
  if (sameFile || sourcePath === targetPath || resolve(source) === resolve(target)) {
    throw new DesignError('PATH_CONFLICT', 'Output aliases a protected input file.');
  }
}

// Publish a complete file at once. Hard-link installation fails if another writer
// already created the destination. Replacement callers validate under a lock.
export async function atomicWrite(path: string, data: Buffer | string, replace = false, mode = 0o600) {
  const temp = join(dirname(path), `.design-compare-${randomUUID()}.tmp`);
  let created = false;
  try {
    const file = await open(temp, 'wx', mode);
    created = true;
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    if (replace) await rename(temp, path);
    else await link(temp, path);
  } finally {
    if (created) await rm(temp, { force: true });
  }
}

export async function withWriteLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (systemCode(error) === 'EEXIST') {
      throw new DesignError('WRITE_CONFLICT', 'Another writer holds the destination lock. Retry after it finishes.');
    }
    throw error;
  }
  try {
    return await operation();
  } finally {
    await rmdir(lock);
  }
}
