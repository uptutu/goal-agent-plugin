import type { PaseoAgentHandle } from "@getpaseo/client";
import { DomainError } from "../errors";

export async function waitForAgentFinish(agent: PaseoAgentHandle, timeoutMs = 86_400_000): Promise<Awaited<ReturnType<PaseoAgentHandle["waitForFinish"]>>> {
  for (;;) {
    const result = await agent.waitForFinish(timeoutMs);
    if (result.status !== "timeout") return result;
    const current = await agent.refresh();
    if (current?.agent.status !== "running") return result;
  }
}

export async function runAgentPrompt(agent: PaseoAgentHandle): Promise<string> {
  const result = await waitForAgentFinish(agent);
  if (result.status !== "idle") throw new DomainError("PERMISSION_REQUIRED", result.error ?? `Agent ${result.status}`);
  return result.lastMessage ?? "";
}
