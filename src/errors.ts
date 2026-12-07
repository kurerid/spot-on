export type ErrorCode =
  | 'INVALID_ARGUMENT' | 'CONFIG_INVALID' | 'FILE_NOT_FOUND' | 'FILE_IO' | 'FILE_LIMIT'
  | 'PNG_FORMAT' | 'PNG_CORRUPT' | 'IMAGE_LIMIT' | 'ALL_PIXELS_MASKED' | 'COMPARISON_FAILED'
  | 'BROWSER_UNAVAILABLE' | 'BROWSER_LAUNCH_FAILED' | 'NAVIGATION_FAILED' | 'AUTH_FAILED'
  | 'LOCATOR_MISSING' | 'LOCATOR_AMBIGUOUS' | 'ACTION_FAILED' | 'TIMEOUT' | 'CAPTURE_FAILED'
  | 'APPROVAL_REQUIRED' | 'BASELINE_MISSING' | 'BASELINE_EXISTS' | 'BASELINE_INVALID'
  | 'BASELINE_INCOMPATIBLE' | 'PATH_CONFLICT' | 'REVIEW_INVALID' | 'WRITE_CONFLICT'
  | 'REPORT_WRITE_FAILED' | 'INTERRUPTED' | 'UNEXPECTED_ERROR';

export class DesignError extends Error {
  constructor(public readonly code: ErrorCode, message: string) {
    super(message);
    this.name = 'DesignError';
  }
}

export function asDesignError(error: unknown): DesignError {
  if (error instanceof DesignError) return error;
  return new DesignError('UNEXPECTED_ERROR', 'Unexpected error while running Design Compare.');
}

export function errorRecord(error: unknown) {
  const { code, message } = asDesignError(error);
  return { code, message };
}

export function systemCode(error: unknown) {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined;
}

export function checkAbort(signal: AbortSignal) {
  if (signal.aborted) throw new DesignError('INTERRUPTED', 'Interrupted by a termination signal.');
}
