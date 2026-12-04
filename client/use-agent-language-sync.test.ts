import { expect, it, vi } from "vitest";
import { useAgentLanguageSync } from "./use-agent-language-sync";

const runtime = vi.hoisted(() => ({
  locale: "en",
  status: "online",
  dependencies: [] as unknown[],
  sync: vi.fn(async (_input: { locale: string }) => ({})),
}));

vi.mock("react", () => ({
  useEffect: (effect: () => void, dependencies: unknown[]) => {
    if (dependencies.some((value, index) => !Object.is(value, runtime.dependencies[index]))) effect();
    runtime.dependencies = dependencies;
  },
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useHosts: () => [{ serverId: "host-one", status: runtime.status }],
  useRpc: () => runtime.sync,
}));

vi.mock("./messages", () => ({ useMessages: () => ({ locale: runtime.locale }) }));

it("syncs the latest app language when its host comes back online", () => {
  useAgentLanguageSync("host-one");
  expect(runtime.sync).toHaveBeenLastCalledWith({ locale: "en" });

  runtime.status = "offline";
  runtime.locale = "zh-CN";
  useAgentLanguageSync("host-one");
  expect(runtime.sync).toHaveBeenCalledTimes(1);

  runtime.status = "online";
  useAgentLanguageSync("host-one");
  expect(runtime.sync.mock.calls).toEqual([[{ locale: "en" }], [{ locale: "zh-CN" }]]);
});
