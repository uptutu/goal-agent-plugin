export function createBootGate<T>(boot: () => Promise<T>) {
  let attached = false;
  let pending: Promise<T> | null = null;
  const ensure = (): Promise<T | undefined> => {
    if (!attached) return Promise.resolve(undefined);
    if (!pending) {
      // Let the next call retry a failed initialization.
      const attempt = Promise.resolve().then(boot);
      pending = attempt;
      attempt.catch(() => { if (pending === attempt) pending = null; });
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
