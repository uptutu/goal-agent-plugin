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
  it("shares one initialization across concurrent first calls", async () => {
    const boot = vi.fn().mockResolvedValue(undefined);
    const gate = createBootGate(boot);
    gate.attach(); gate.attach();
    await gate.done();
    expect(boot).toHaveBeenCalledTimes(1);
  });
});
