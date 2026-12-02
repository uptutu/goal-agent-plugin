import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { afterAll, describe, expect, it } from "vitest";
import { messages, type Translate } from "./messages";
import { legacyMappingBanner, mappingTargets, type MappingWorkspace } from "./migration-view";

const runtime = new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} });
const t: Translate = (key, ...args) => runtime.t(messages, key, ...args);
afterAll(() => runtime.dispose());

function ws(workspaceId: string, overrides: Partial<MappingWorkspace> = {}): MappingWorkspace {
  return { workspaceId, title: workspaceId, configured: true, ...overrides };
}

describe("legacyMappingBanner", () => {
  it("hides the banner when nothing is unmapped", () => {
    expect(legacyMappingBanner({ revision: "rev", mapped: {}, unmapped: [], changedGoals: 0 }, t)).toBeNull();
  });

  it("hides the banner before any migration has run", () => {
    // No journal yet means no revision to decide against, so there is nothing to offer.
    expect(legacyMappingBanner({ revision: "", mapped: {}, unmapped: ["project_1"], changedGoals: 0 }, t)).toBeNull();
  });

  it("hides the banner while the status is still loading", () => {
    expect(legacyMappingBanner(undefined, t)).toBeNull();
  });

  it("lists the unmapped projects with the journal revision", () => {
    const banner = legacyMappingBanner({ revision: "rev", mapped: { a: "wks_a" }, unmapped: ["project_1", "project_2"], changedGoals: 1 }, t);
    expect(banner).toMatchObject({ revision: "rev", unmapped: ["project_1", "project_2"] });
  });

  it("carries manual-only ghost owners into the mapping banner", () => {
    const banner = legacyMappingBanner({ revision: "rev", mapped: {}, unmapped: ["project_1"], changedGoals: 0, owners: { wks_ghost: "ghost" } }, t);
    expect(banner?.owners).toEqual({ wks_ghost: "ghost" });
  });

  it("inverts the mapped fallback so an owned workspace is not selectable without owners", () => {
    const banner = legacyMappingBanner({ revision: "rev", mapped: { project_1: "wks_a" }, unmapped: ["project_2"], changedGoals: 0 }, t)!;
    const targets = mappingTargets([ws("wks_a"), ws("wks_b")], banner.owners, t);
    expect(targets.find((target) => target.workspaceId === "wks_a")).toMatchObject({ selectable: false });
    expect(targets.find((target) => target.workspaceId === "wks_a")!.reason).toMatch(/project_1/);
    expect(targets.find((target) => target.workspaceId === "wks_b")).toMatchObject({ selectable: true, reason: null });
  });

  it("chooses a deterministic fallback owner when mapped contains duplicate workspace values", () => {
    const banner = legacyMappingBanner({
      revision: "rev", mapped: { project_b: "wks_a", project_a: "wks_a" }, unmapped: ["project_2"], changedGoals: 0,
    }, t)!;
    expect(banner.owners).toEqual({ wks_a: "project_a" });
  });

  it("surfaces unowned proposals and approvals as read-only even with no unmapped projects", () => {
    const unowned = [{ id: "p1", title: "Legacy proposal", status: "pending-approval", kind: "proposal" as const }];
    const banner = legacyMappingBanner({ revision: "rev", mapped: {}, unmapped: [], changedGoals: 0, unowned }, t);
    expect(banner).not.toBeNull();
    expect(banner?.unowned).toEqual(unowned);
    expect(banner?.title).toMatch(/read-only/i);
    expect(banner?.detail).toMatch(/no Workspace owner|not assigned/i);
  });

  it("carries ownerless Goal, RSI, and memory summaries into the read-only banner", () => {
    const unowned = [
      { id: "g1", title: "Legacy Goal", status: "merged", kind: "goal" as const },
      { id: "r1", title: "Legacy report", status: "complete", kind: "rsi" as const },
      { id: "m1", title: "Legacy rule", status: "active", kind: "memory" as const },
    ];
    const banner = legacyMappingBanner({ revision: "rev", mapped: {}, unmapped: [], changedGoals: 0, unowned }, t);
    expect(banner?.unowned).toEqual(unowned);
    expect(banner?.detail).toMatch(/no Workspace owner|not assigned/i);
  });

  it("keeps mapping actions hidden before a journal exists while still showing unowned records", () => {
    const banner = legacyMappingBanner({
      revision: "", mapped: {}, unmapped: ["project_1"], changedGoals: 0,
      unowned: [{ id: "a1", title: "Legacy approval", status: "pending", kind: "approval" }],
    }, t);
    expect(banner).not.toBeNull();
    expect(banner?.unmapped).toEqual([]);
    expect(banner?.title).toMatch(/read-only/i);
  });

  it("does not claim candidate options are shown, because the RPC does not expose them (F5)", () => {
    const banner = legacyMappingBanner({ revision: "rev", mapped: {}, unmapped: ["project_1"], changedGoals: 0 }, t)!;
    const copy = `${banner.title} ${banner.detail}`;
    expect(copy).not.toMatch(/candidate|matching workspaces|possible matches|options we found/i);
    // It must still say why they are unmapped and that the choice is the operator's.
    expect(copy).toMatch(/does not guess/i);
    expect(copy).toMatch(/read-only/i);
  });

  it("states the one-owner-per-Workspace rule so a many-to-one attempt is not a surprise (F3)", () => {
    const banner = legacyMappingBanner({ revision: "rev", mapped: {}, unmapped: ["project_1"], changedGoals: 0 }, t)!;
    expect(banner.pickerDetail).toMatch(/only one legacy project|one legacy project/i);
    expect(banner.pickerDetail).toMatch(/cannot be reassigned|applied once/i);
  });
});

describe("mappingTargets", () => {
  it("marks unbound workspaces unselectable with the binding reason", () => {
    const targets = mappingTargets([ws("wks_a"), ws("wks_b", { configured: false })], {}, t);
    expect(targets.find((target) => target.workspaceId === "wks_a")).toMatchObject({ selectable: true, reason: null });
    expect(targets.find((target) => target.workspaceId === "wks_b")).toMatchObject({ selectable: false });
    expect(targets.find((target) => target.workspaceId === "wks_b")!.reason).toMatch(/bound|picker/i);
  });

  it("marks a workspace that already owns a legacy project unselectable (F3)", () => {
    const targets = mappingTargets([ws("wks_a"), ws("wks_b")], { wks_a: "project_1" }, t);
    const taken = targets.find((target) => target.workspaceId === "wks_a")!;
    expect(taken.selectable).toBe(false);
    expect(taken.reason).toMatch(/project_1/);
    expect(taken.reason).toMatch(/already owns|one legacy project/i);
    expect(targets.find((target) => target.workspaceId === "wks_b")).toMatchObject({ selectable: true, reason: null });
  });

  it("marks a workspace held by a manual-only ghost owner unselectable", () => {
    const targets = mappingTargets([ws("wks_ghost"), ws("wks_free")], { wks_ghost: "ghost" }, t);
    expect(targets.find((target) => target.workspaceId === "wks_ghost")).toMatchObject({ selectable: false });
    expect(targets.find((target) => target.workspaceId === "wks_ghost")!.reason).toMatch(/ghost/);
    expect(targets.find((target) => target.workspaceId === "wks_free")).toMatchObject({ selectable: true, reason: null });
  });

  it("reports the binding reason first when a workspace is both unbound and taken", () => {
    const targets = mappingTargets([ws("wks_a", { configured: false })], { wks_a: "project_1" }, t);
    expect(targets[0]).toMatchObject({ selectable: false });
    expect(targets[0].reason).toMatch(/bound|picker/i);
  });

  it("keeps every workspace in the list so the operator sees the full set", () => {
    const targets = mappingTargets([ws("wks_a"), ws("wks_b", { configured: false })], { wks_a: "project_1" }, t);
    expect(targets.map((target) => target.workspaceId)).toEqual(["wks_a", "wks_b"]);
  });
});
