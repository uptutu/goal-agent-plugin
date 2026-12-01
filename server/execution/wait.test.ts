import { describe, expect, it, vi } from "vitest";
import { waitForAgentFinish } from "./wait";

describe("waitForAgentFinish", () => {
  it("continues waiting when the SDK timeout leaves an active agent", async () => {
    const agent = { waitForFinish: vi.fn().mockResolvedValueOnce({ status: "timeout", final: null, error: null, lastMessage: null }).mockResolvedValueOnce({ status: "idle", final: null, error: null, lastMessage: "done" }), refresh: vi.fn().mockResolvedValue({ agent: { status: "running" } }) };
    await expect(waitForAgentFinish(agent as never)).resolves.toMatchObject({ status: "idle" });
    expect(agent.waitForFinish).toHaveBeenCalledTimes(2);
  });
});
