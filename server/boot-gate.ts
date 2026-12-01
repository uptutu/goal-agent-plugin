export function createBootGate(boot: () => Promise<void>) {
  let attached = false;
  let pending: Promise<void> | null = null;
  const ensure = (): Promise<void> => {
    if (!attached) return Promise.resolve();
    if (!pending) pending = Promise.resolve().then(boot);
    return pending;
  };
  return {
    attach() { attached = true; void ensure(); },
    reset() { pending = null; },
    start() { void ensure(); },
    done: ensure,
  };
}
