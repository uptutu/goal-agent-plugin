import { describe, expect, it } from "vitest";
import {
  composeHostSettings,
  emptyOverlay,
  hostSettingsRevision,
  mergeOverlay,
  normalizeOverlay,
  reconcileOverlay,
  stableStringify,
} from "./host-settings";

describe("stable serialization", () => {
  it("hashes identically regardless of key order at every depth", () => {
    const a = { stateDir: "/s", workspaceDefaults: { provider: "p", rsiPolicy: { enabled: false, maxRisk: "low" } } };
    const b = { workspaceDefaults: { rsiPolicy: { maxRisk: "low", enabled: false }, provider: "p" }, stateDir: "/s" };
    expect(stableStringify(a)).toBe(stableStringify(b));
    expect(hostSettingsRevision(a)).toBe(hostSettingsRevision(b));
  });

  it("still distinguishes different values", () => {
    expect(hostSettingsRevision({ defaultBranch: "main" })).not.toBe(hostSettingsRevision({ defaultBranch: "develop" }));
  });

  it("keeps array order significant", () => {
    expect(stableStringify({ a: [1, 2] })).not.toBe(stableStringify({ a: [2, 1] }));
  });
});

describe("overlay normalization", () => {
  it("treats an absent or unrecognised record as having no plugin-authored values", () => {
    for (const record of [null, undefined, 42, [], { nope: true }]) {
      expect(normalizeOverlay(record, { defaultBranch: "main" }).values).toEqual({});
    }
    expect(normalizeOverlay(null, { defaultBranch: "main" }).nativeSeen).toEqual({ defaultBranch: "main" });
  });

  it("round-trips a persisted overlay", () => {
    const stored = { schemaVersion: 1, values: { defaultBranch: "develop" }, nativeSeen: { defaultBranch: "main" } };
    expect(normalizeOverlay(stored)).toEqual(stored);
  });
});

describe("overlay merge", () => {
  it("merges rather than replacing, so a partial save keeps other plugin-owned keys", () => {
    const first = mergeOverlay(emptyOverlay(), { defaultBranch: "develop", globalMemoryMode: "off" }, { defaultBranch: "main" });
    const second = mergeOverlay(first, { globalMemoryMode: "propose" }, { defaultBranch: "main" });
    expect(second.values).toEqual({ defaultBranch: "develop", globalMemoryMode: "propose" });
  });

  it("never persists stateDir into the overlay", () => {
    const overlay = mergeOverlay(emptyOverlay(), { stateDir: "/elsewhere", defaultBranch: "develop" }, { stateDir: "/native" });
    expect(overlay.values).not.toHaveProperty("stateDir");
    expect(overlay.values).toEqual({ defaultBranch: "develop" });
  });

  it("records the native values the overlay was written against", () => {
    const overlay = mergeOverlay(emptyOverlay(), { defaultBranch: "develop" }, { defaultBranch: "main", globalMemoryDir: "/g" });
    expect(overlay.nativeSeen).toEqual({ defaultBranch: "main", globalMemoryDir: "/g" });
  });
});

describe("overlay reconciliation against native changes", () => {
  it("drops an overlay key whose native counterpart changed, so the native value wins", () => {
    const overlay = mergeOverlay(emptyOverlay(), { defaultBranch: "develop" }, { defaultBranch: "main" });
    const result = reconcileOverlay(overlay, { defaultBranch: "release" });
    expect(result.evicted).toEqual(["defaultBranch"]);
    expect(result.changed).toBe(true);
    expect(composeHostSettings({ defaultBranch: "release" }, result.overlay).defaultBranch).toBe("release");
  });

  it("keeps plugin-owned values when an unrelated native field changes", () => {
    const overlay = mergeOverlay(emptyOverlay(), { defaultBranch: "develop" }, { defaultBranch: "main", globalMemoryDir: "/g" });
    const result = reconcileOverlay(overlay, { defaultBranch: "main", globalMemoryDir: "/other" });
    expect(result.evicted).toEqual([]);
    const composed = composeHostSettings({ defaultBranch: "main", globalMemoryDir: "/other" }, result.overlay);
    expect(composed.defaultBranch).toBe("develop");
    expect(composed.globalMemoryDir).toBe("/other");
  });

  it("compares nested values structurally, not by reference or key order", () => {
    const native = { workspaceDefaults: { provider: "p", automationMode: "observe" } };
    const overlay = mergeOverlay(emptyOverlay(), { workspaceDefaults: { provider: "other" } }, native);
    const reordered = reconcileOverlay(overlay, { workspaceDefaults: { automationMode: "observe", provider: "p" } });
    expect(reordered.evicted).toEqual([]);
    const genuinely = reconcileOverlay(overlay, { workspaceDefaults: { provider: "p", automationMode: "propose" } });
    expect(genuinely.evicted).toEqual(["workspaceDefaults"]);
  });

  it("reports no change when the native document is unchanged", () => {
    const overlay = mergeOverlay(emptyOverlay(), { defaultBranch: "develop" }, { defaultBranch: "main" });
    expect(reconcileOverlay(overlay, { defaultBranch: "main" }).changed).toBe(false);
  });

  it("evicts a key the native document newly defines", () => {
    const overlay = mergeOverlay(emptyOverlay(), { globalMemoryMode: "off" }, { defaultBranch: "main" });
    const result = reconcileOverlay(overlay, { defaultBranch: "main", globalMemoryMode: "propose" });
    expect(result.evicted).toEqual(["globalMemoryMode"]);
    expect(composeHostSettings({ defaultBranch: "main", globalMemoryMode: "propose" }, result.overlay).globalMemoryMode).toBe("propose");
  });
});

describe("host settings composition", () => {
  it("layers the overlay over native values", () => {
    const overlay = mergeOverlay(emptyOverlay(), { defaultBranch: "develop" }, { defaultBranch: "main", globalMemoryDir: "/g" });
    expect(composeHostSettings({ defaultBranch: "main", globalMemoryDir: "/g" }, overlay)).toMatchObject({ defaultBranch: "develop", globalMemoryDir: "/g" });
  });

  it("keeps native stateDir authoritative even if an overlay somehow carries one", () => {
    const tampered = normalizeOverlay({ schemaVersion: 1, values: { stateDir: "/overlay" }, nativeSeen: {} });
    expect(composeHostSettings({ stateDir: "/native" }, tampered).stateDir).toBe("/native");
  });
});
