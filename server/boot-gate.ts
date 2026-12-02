export interface BootGateOptions<T> {
  /**
   * Decides whether a finished boot counts as an initialization. A boot that finishes without
   * becoming ready must not be cached: the next caller has to run the boot again. Without this, a
   * plugin that boots before its settings exist stays unusable until the process is reloaded.
   */
  isReady?: (result: T | undefined) => boolean;
}

export function createBootGate<T>(boot: () => Promise<T>, options: BootGateOptions<T> = {}) {
  let attached = false;
  let pending: Promise<T> | null = null;
  const isReady = options.isReady ?? (() => true);
  const ensure = (): Promise<T | undefined> => {
    if (!attached) return Promise.resolve(undefined);
    if (!pending) {
      // Let the next call retry a failed initialization.
      const attempt = Promise.resolve().then(boot);
      pending = attempt;
      attempt.catch(() => { if (pending === attempt) pending = null; });
      // A boot that finished without becoming ready is not an initialization either. Drop it so the
      // next caller runs the boot again instead of waiting for a reload.
      attempt.then((result) => {
        if (pending === attempt && !isReady(result)) pending = null;
      }, () => {});
    }
    return pending;
  };
  return {
    attach() { attached = true; void ensure(); },
    reset() { pending = null; },
    start() { void ensure(); },
    done: ensure,
  };
}
