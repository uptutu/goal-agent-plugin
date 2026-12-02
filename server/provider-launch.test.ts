import { describe, expect, it, vi } from "vitest";
import { resolveAgentLaunch } from "./provider";

type Entry = { provider: string; status: string; enabled: boolean; label?: string; models?: Array<{ id: string; label: string; isDefault?: boolean; isSelectable?: boolean; aliases?: string[] }> };

function fakePaseo(options: { entries?: Entry[]; profiles?: unknown[]; wait?: () => Promise<unknown> } = {}) {
  const waitForReady = vi.fn(options.wait ?? (async () => ({ entries: options.entries ?? [] })));
  return {
    providers: {
      snapshot: vi.fn(async () => ({ entries: options.entries ?? [] })),
      waitForReady,
    },
    config: { get: vi.fn(async () => ({ config: { agentProfiles: options.profiles ?? [] } })) },
  } as never;
}

describe("provider catalog reads", () => {
  it("resolves an explicit choice while an unrelated provider is still loading", async () => {
    const waitForReady = vi.fn(() => new Promise<never>(() => {}));
    const paseo = fakePaseo({
      entries: [
        { provider: "fast", status: "ready", enabled: true, models: [{ id: "m1", label: "M1" }] },
        { provider: "slow", status: "loading", enabled: true, models: [{ id: "m2", label: "M2" }] },
      ],
      wait: waitForReady,
    });
    await expect(resolveAgentLaunch(paseo, "/repo", "fast/m1")).resolves.toEqual({ provider: "fast/m1" });
    expect(waitForReady).not.toHaveBeenCalled();
  });

  it("matches an exact model ID before an alias of another model", async () => {
    const paseo = fakePaseo({
      entries: [{ provider: "custom", status: "ready", enabled: true, models: [{ id: "family/model-v2", label: "Model", aliases: ["latest"] }, { id: "latest", label: "Latest" }] }],
    });
    await expect(resolveAgentLaunch(paseo, "/repo", "custom/latest")).resolves.toEqual({ provider: "custom/latest" });
  });

  it("still resolves an alias when no model carries that ID", async () => {
    const paseo = fakePaseo({
      entries: [{ provider: "custom", status: "ready", enabled: true, models: [{ id: "family/model-v2", label: "Model", aliases: ["latest"] }] }],
    });
    await expect(resolveAgentLaunch(paseo, "/repo", "custom/latest")).resolves.toEqual({ provider: "custom/family/model-v2" });
  });
});

describe("automatic provider choice", () => {
  it("does not hand the work to an unrelated ready model while the configured profile loads", async () => {
    const paseo = fakePaseo({
      entries: [
        { provider: "other", status: "ready", enabled: true, models: [{ id: "solo", label: "Solo" }] },
        { provider: "mine", status: "loading", enabled: true, models: [{ id: "m", label: "M" }] },
      ],
      profiles: [{ provider: "mine", model: "m" }],
      wait: async () => { throw new Error("Provider discovery timed out"); },
    });
    await expect(resolveAgentLaunch(paseo, "/repo", "automatic")).rejects.toThrow(/still loading/);
  });

  it("follows the configured profile once its provider is ready", async () => {
    const paseo = fakePaseo({
      entries: [
        { provider: "other", status: "ready", enabled: true, models: [{ id: "solo", label: "Solo" }] },
        { provider: "mine", status: "ready", enabled: true, models: [{ id: "m", label: "M" }] },
      ],
      profiles: [{ provider: "mine", model: "m" }],
    });
    await expect(resolveAgentLaunch(paseo, "/repo", "automatic")).resolves.toEqual({ provider: "mine/m" });
  });

  it("preserves the launch settings of the selected profile", async () => {
    const paseo = fakePaseo({
      entries: [{ provider: "custom", status: "ready", enabled: true, models: [{ id: "m", label: "M" }] }],
      profiles: [{ provider: "custom", model: "m", modeId: "plan", thinkingOptionId: "high", options: { service_tier: "flex" } }],
    });
    await expect(resolveAgentLaunch(paseo, "/repo", "automatic")).resolves.toEqual({
      provider: "custom/m",
      modeId: "plan",
      thinkingOptionId: "high",
      options: { service_tier: "flex" },
    });
  });

  it("carries the deprecated provider feature values into the SDK options field", async () => {
    const paseo = fakePaseo({
      entries: [{ provider: "custom", status: "ready", enabled: true, models: [{ id: "m", label: "M" }] }],
      profiles: [{ provider: "custom", model: "m", featureValues: { fast_mode: true } }],
    });
    const launch = await resolveAgentLaunch(paseo, "/repo", "automatic");
    expect(launch).toEqual({ provider: "custom/m", options: { fast_mode: true } });
    expect(launch).not.toHaveProperty("featureValues");
  });

  it("refuses to choose between profiles that disagree about the launch settings", async () => {
    const paseo = fakePaseo({
      entries: [{ provider: "custom", status: "ready", enabled: true, models: [{ id: "m", label: "M" }] }],
      profiles: [
        { provider: "custom", model: "m", modeId: "plan" },
        { provider: "custom", model: "m", modeId: "auto" },
      ],
    });
    await expect(resolveAgentLaunch(paseo, "/repo", "automatic")).rejects.toThrow(/disagree/);
  });

  it("uses the profile when several profiles agree about the launch settings", async () => {
    const paseo = fakePaseo({
      entries: [{ provider: "custom", status: "ready", enabled: true, models: [{ id: "m", label: "M" }] }],
      profiles: [
        { provider: "custom", model: "m", modeId: "plan" },
        { provider: "custom", model: "m", modeId: "plan" },
      ],
    });
    await expect(resolveAgentLaunch(paseo, "/repo", "automatic")).resolves.toEqual({ provider: "custom/m", modeId: "plan" });
  });
});
