import { describe, expect, it, vi } from "vitest";
import { createBootGate } from "./boot-gate";

describe("boot gate", () => {
  it("does not initialize before an SDK context exists", async () => {
    const boot = vi.fn().mockResolvedValue(undefined);
    const gate = createBootGate(boot);
    gate.start();
    await Promise.resolve();
    expect(boot).not.toHaveBeenCalled();
  });
  it("can initialize after bootstrap settings arrive", async () => {
    const boot = vi.fn().mockResolvedValue(undefined);
    const gate = createBootGate(boot);
    gate.attach(); await gate.done();
    gate.reset(); gate.attach(); await gate.done();
    expect(boot).toHaveBeenCalledTimes(2);
  });
  it("retries after a failed initialization instead of caching the rejection", async () => {
    const boot = vi.fn()
      .mockRejectedValueOnce(new Error("registration failed"))
      .mockResolvedValue(undefined);
    const gate = createBootGate(boot);
    gate.attach();
    await expect(gate.done()).rejects.toThrow("registration failed");
    // A cached rejection would wedge every later RPC behind the same error until a settings save.
    gate.attach();
    await expect(gate.done()).resolves.toBeUndefined();
    expect(boot).toHaveBeenCalledTimes(2);
  });

  it("shares one initialization across concurrent first calls", async () => {
    const boot = vi.fn().mockResolvedValue(undefined);
    const gate = createBootGate(boot);
    gate.attach(); gate.attach();
    await gate.done();
    expect(boot).toHaveBeenCalledTimes(1);
  });
});

describe("boot gate readiness", () => {
  it("retries a boot that finished without becoming ready", async () => {
    const boot = vi.fn().mockResolvedValue(undefined);
    const gate = createBootGate(boot, { isReady: (result) => result !== undefined });
    gate.attach();
    await gate.done();
    // A cached "finished" boot would leave a fresh install broken until the plugin is reloaded.
    gate.attach();
    await gate.done();
    expect(boot).toHaveBeenCalledTimes(2);
  });

  it("caches a boot that became ready", async () => {
    const boot = vi.fn().mockResolvedValue({ ready: true });
    const gate = createBootGate(boot, { isReady: (result) => result !== undefined });
    gate.attach();
    await gate.done();
    gate.attach();
    await gate.done();
    expect(boot).toHaveBeenCalledTimes(1);
  });
});
