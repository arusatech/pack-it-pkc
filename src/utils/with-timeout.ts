/** Rejection raised by {@link withTimeout}. */
export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

/**
 * Reject with a {@link TimeoutError} if `promise` has not settled after `ms`.
 * The timer is always cleared, so it never keeps a process alive.
 * Message: "<label> timed out after Ns" (or "timed out after N ms" without a label).
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, label?: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const message = label
      ? `${label} timed out after ${Math.round(ms / 1000)}s`
      : `timed out after ${ms} ms`;
    const timer = setTimeout(() => reject(new TimeoutError(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
