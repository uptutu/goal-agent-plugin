import { describe, expect, it, vi } from "vitest";
import { listAgentChoices, resolveAgentChoice } from "./provider";

function fakePaseo(entries: unknown[], profiles: unknown[] = []) {
  return {
    providers: {
      waitForReady: vi.fn().mockResolvedValue({ entries }),
    },
    config: {
      get: vi.fn().mockResolvedValue({ config: { agentProfiles: profiles } }),
    },
  } as never;
}

describe("Paseo provider selection", () => {
  it("lists only ready, enabled, selectable models from custom providers", async () => {
    const paseo = fakePaseo([
      { provider: "custom-claude", label: "Claude", status: "ready", enabled: true, source: "custom", models: [{ id: "sonnet/4", label: "Sonnet 4", isSelectable: true }] },
      { provider: "codex", status: "ready", enabled: false, models: [{ id: "gpt-5", label: "GPT 5", isSelectable: true }] },
      { provider: "loading", status: "loading", enabled: true, models: [{ id: "m", label: "M", isSelectable: true }] },
      { provider: "broken", status: "error", enabled: true, models: [{ id: "m", label: "M", isSelectable: true }] },
    ]);
    expect(await listAgentChoices(paseo, "/repo")).toMatchObject([
      { value: "custom-claude/sonnet/4", provider: "custom-claude", model: "sonnet/4" },
    ]);
  });

  it("preserves slash-containing model IDs and honors the catalog default", async () => {
    const paseo = fakePaseo([
      { provider: "custom", status: "ready", enabled: true, models: [
        { id: "family/model-v1", label: "Model", isSelectable: true, isDefault: true },
        { id: "other", label: "Other", isSelectable: true },
      ] },
    ]);
    await expect(resolveAgentChoice(paseo, "/repo", "custom/family/model-v1")).resolves.toBe("custom/family/model-v1");
    await expect(resolveAgentChoice(paseo, "/repo", "automatic")).resolves.toBe("custom/family/model-v1");
  });

  it("uses a matching Paseo agent profile when no model has a catalog default", async () => {
    const paseo = fakePaseo(
      [{ provider: "custom", status: "ready", enabled: true, models: [{ id: "model/2", label: "Model", isSelectable: true }] }],
      [{ provider: "custom", model: "model/2" }],
    );
    await expect(resolveAgentChoice(paseo, "/repo", "automatic")).resolves.toBe("custom/model/2");
  });

  it("requires explicit selection when automatic has no unique default", async () => {
    const paseo = fakePaseo([
      { provider: "first", status: "ready", enabled: true, models: [{ id: "one", label: "One", isSelectable: true }] },
      { provider: "second", status: "ready", enabled: true, models: [{ id: "two", label: "Two", isSelectable: true }] },
    ]);
    await expect(resolveAgentChoice(paseo, "/repo", "automatic")).rejects.toThrow(/Choose an available Paseo agent/);
    await expect(resolveAgentChoice(paseo, "/repo", "codex/gpt-5.4")).rejects.toThrow(/unavailable/);
  });

  it("reports an empty catalog without choosing a hidden built-in provider", async () => {
    const paseo = fakePaseo([]);
    await expect(resolveAgentChoice(paseo, "/repo", "automatic")).rejects.toThrow(/Choose an available Paseo agent/);
  });

  it("uses the default model of a configured profile that does not pin a model", async () => {
    const paseo = fakePaseo([
      { provider: "my-agent", status: "ready", enabled: true, models: [{ id: "family/default", label: "Default", isDefault: true }, { id: "large", label: "Large" }] },
      { provider: "another-agent", status: "ready", enabled: true, models: [{ id: "other", label: "Other", isDefault: true }] },
    ], [{ provider: "my-agent" }]);
    await expect(resolveAgentChoice(paseo, "/repo", "automatic")).resolves.toBe("my-agent/family/default");
  });

  it("resolves model aliases without changing the configured provider", async () => {
    const paseo = fakePaseo([
      { provider: "custom", status: "ready", enabled: true, models: [{ id: "family/model-v2", label: "Model", aliases: ["latest"] }] },
    ], [{ provider: "custom", model: "latest" }]);
    await expect(resolveAgentChoice(paseo, "/repo", "custom/latest")).resolves.toBe("custom/family/model-v2");
    await expect(resolveAgentChoice(paseo, "/repo", "automatic")).resolves.toBe("custom/family/model-v2");
    await expect(resolveAgentChoice(paseo, "/repo", "codex/latest")).rejects.toThrow(/unavailable/);
  });

  it("reports provider discovery errors instead of launching a fallback", async () => {
    const paseo = { providers: { waitForReady: vi.fn().mockRejectedValue(new Error("Host offline")) } } as never;
    await expect(resolveAgentChoice(paseo, "/repo", "automatic")).rejects.toThrow(/Host offline/);
  });
});
