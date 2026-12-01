import type { PaseoAgentHandle } from "@getpaseo/client";
import { DomainError } from "../errors";

export async function waitForAgentFinish(agent: PaseoAgentHandle, timeoutMs = 86_400_000, signal?: AbortSignal): Promise<Awaited<ReturnType<PaseoAgentHandle["waitForFinish"]>>> {
  for (;;) {
    if (signal?.aborted) {
      await agent.archive().catch(() => {});
      throw new DomainError("PERMISSION_REQUIRED", "Agent wait canceled");
    }
    let result: Awaited<ReturnType<PaseoAgentHandle["waitForFinish"]>>;
    try {
      const wait = agent.waitForFinish(timeoutMs);
      if (!signal) {
        result = await wait;
      } else {
        const aborted = new Promise<never>((_resolve, reject) => {
          const onAbort = () => reject(new DomainError("PERMISSION_REQUIRED", "Agent wait canceled by deadline"));
          signal.addEventListener("abort", onAbort, { once: true });
          void wait.finally(() => signal.removeEventListener("abort", onAbort)).catch(() => {});
        });
        result = await Promise.race([wait, aborted]);
      }
    } catch (error) {
      await agent.archive().catch(() => {});
      throw error;
    }
    if (signal?.aborted) {
      await agent.archive().catch(() => {});
      throw new DomainError("PERMISSION_REQUIRED", "Agent wait canceled by deadline");
    }
    if (result.status !== "timeout") return result;
    const current = await agent.refresh();
    if (current?.agent.status !== "running") return result;
  }
}

export async function runAgentPrompt(agent: PaseoAgentHandle, signal?: AbortSignal): Promise<string> {
  const result = await waitForAgentFinish(agent, 86_400_000, signal);
  if (result.status !== "idle") throw new DomainError("PERMISSION_REQUIRED", result.error ?? `Agent ${result.status}`);
  return result.lastMessage ?? "";
}
