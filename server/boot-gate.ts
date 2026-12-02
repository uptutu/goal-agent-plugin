export function createBootGate(boot: () => Promise<void>) {
  let attached = false;
  let pending: Promise<void> | null = null;
  const ensure = (): Promise<void> => {
    if (!attached) return Promise.resolve();
    if (!pending) {
      // A failed boot is not cached: clearing `pending` on rejection lets the next call retry
      // instead of replaying the same error forever. Without this, one thrown registration or a
      // transient Paseo failure would wedge every RPC until a settings save reset the gate.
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
