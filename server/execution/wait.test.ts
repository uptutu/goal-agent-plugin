import { describe, expect, it, vi } from "vitest";
import { waitForAgentFinish } from "./wait";

describe("waitForAgentFinish", () => {
  it("continues waiting when the SDK timeout leaves an active agent", async () => {
    const agent = { waitForFinish: vi.fn().mockResolvedValueOnce({ status: "timeout", final: null, error: null, lastMessage: null }).mockResolvedValueOnce({ status: "idle", final: null, error: null, lastMessage: "done" }), refresh: vi.fn().mockResolvedValue({ agent: { status: "running" } }) };
    await expect(waitForAgentFinish(agent as never)).resolves.toMatchObject({ status: "idle" });
    expect(agent.waitForFinish).toHaveBeenCalledTimes(2);
  });
  it("archives the agent when the scan deadline aborts the wait", async () => {
    const controller = new AbortController();
    const agent = { waitForFinish: vi.fn().mockReturnValue(new Promise(() => {})), archive: vi.fn().mockResolvedValue({}) };
    controller.abort();
    await expect(waitForAgentFinish(agent as never, 1000, controller.signal)).rejects.toThrow(/canceled/i);
    expect(agent.archive).toHaveBeenCalled();
  });
});
