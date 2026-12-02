import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { describe, expect, it } from "vitest";
import { formatDateTime, messages, type Translate } from "./messages";
import {
  canDecideOpportunity,
  canStartWorkspaceWork,
  formatMaintenancePeriod,
  formatMemoryScope,
  formatOpportunityStatus,
  formatRsiStatus,
  freshestWorkspace,
  workspaceBlockedReason,
  type GatingWorkspace,
} from "./rsi-view";

const ws = (overrides: Partial<GatingWorkspace> = {}): GatingWorkspace => ({ status: "active", paused: false, available: true, ...overrides });

describe("RSI view helpers", () => {
  it("shows duplicate and invalid states explicitly", () => {
    expect(formatOpportunityStatus("duplicate")).toBe("Duplicate");
    expect(formatOpportunityStatus("invalid")).toBe("Invalid");
  });
  it("only allows decisions on proposed or deferred opportunities", () => {
    expect(canDecideOpportunity("proposed")).toBe(true);
    expect(canDecideOpportunity("deferred")).toBe(true);
    expect(canDecideOpportunity("approved")).toBe(true);
    expect(canDecideOpportunity("merged")).toBe(false);
  });
  it("formats memory scope for display", () => {
    expect(formatMemoryScope("global-candidate")).toBe("Global candidate");
  });
  it("renders labels and periods in the app locale and preserves unknown values", () => {
    let locale = "en";
    const runtime = new PluginTranslationRuntime({ getLocale: () => locale, subscribe: () => () => {} });
    const t: Translate = (key, ...args) => runtime.t(messages, key, ...args);
    try {
      expect(formatRsiStatus(null, t)).toBe("Idle");
      expect(formatMaintenancePeriod("2026-W01", locale, t)).toBe("Week 1 of 2026");

      locale = "zh-CN";
      expect(formatRsiStatus(null, t)).toBe("空闲");
      expect(formatRsiStatus("no-action", t)).toBe("无需操作");
      expect(formatRsiStatus("legacy-status", t)).toBe("legacy-status");
      expect(formatOpportunityStatus("duplicate", t)).toBe("重复");
      expect(formatMemoryScope("global-candidate", t)).toBe("全局候选");
      expect(workspaceBlockedReason(ws({ paused: true }), t)).toBe("工作区已暂停，无法发起扫描或批准机会");
      expect(formatMaintenancePeriod("2026-W01", locale, t)).toBe("2026 年第 1 周");
      expect(formatMaintenancePeriod("2026-12", locale, t)).toBe("2026年12月");
      expect(formatMaintenancePeriod("legacy-date-key", locale, t)).toBe("legacy-date-key");
      const timestamp = "2026-12-02T12:00:00.000Z";
      expect(formatDateTime(timestamp, locale)).toBe(new Date(timestamp).toLocaleString(locale));
      expect(formatDateTime("invalid timestamp", locale)).toBe("invalid timestamp");
    } finally {
      runtime.dispose();
    }
  });
});

describe("new-work gating", () => {
  it("requires a selected Workspace", () => {
    expect(canStartWorkspaceWork(null, ws())).toBe(false);
    expect(canStartWorkspaceWork("wks_a", ws())).toBe(true);
  });

  it("blocks paused and non-available Workspaces", () => {
    expect(canStartWorkspaceWork("wks_a", ws({ paused: true }))).toBe(false);
    expect(canStartWorkspaceWork("wks_a", ws({ status: "archived", available: false }))).toBe(false);
    expect(canStartWorkspaceWork("wks_a", ws({ status: "inaccessible", available: false }))).toBe(false);
  });

  it("allows work while the summary has not loaded yet; the server stays authoritative", () => {
    expect(canStartWorkspaceWork("wks_a", null)).toBe(true);
  });
});

describe("blocked-reason copy", () => {
  it("names the pause for a paused Workspace", () => {
    expect(workspaceBlockedReason(ws({ paused: true }))).toMatch(/paused/i);
  });

  it("asks for an active Paseo connection on an outage or inaccessible directory", () => {
    const reason = workspaceBlockedReason(ws({ status: "inaccessible", available: false }));
    expect(reason).toMatch(/active Paseo connection/i);
  });

  it("names the Workspace state for archived and missing instead of implying a connection problem", () => {
    const archived = workspaceBlockedReason(ws({ status: "archived", available: false }));
    expect(archived).toMatch(/archived/i);
    expect(archived).not.toMatch(/connection/i);
    const missing = workspaceBlockedReason(ws({ status: "missing", available: false }));
    expect(missing).toMatch(/no longer in Paseo/i);
    expect(missing).not.toMatch(/connection/i);
  });

  it("has no reason for an active Workspace or an unknown summary", () => {
    expect(workspaceBlockedReason(ws())).toBeNull();
    expect(workspaceBlockedReason(null)).toBeNull();
  });

  it("prefers the pause over an availability reason", () => {
    expect(workspaceBlockedReason(ws({ paused: true, status: "archived", available: false }))).toMatch(/paused/i);
  });
});

describe("freshest Workspace summary", () => {
  it("prefers the scoped snapshot summary over the select-time one", () => {
    const snapshot = ws({ paused: true });
    const selection = ws();
    expect(freshestWorkspace(snapshot, selection)).toBe(snapshot);
    // A pause that happened after selection must gate immediately.
    expect(canStartWorkspaceWork("wks_a", freshestWorkspace(snapshot, selection))).toBe(false);
  });

  it("falls back to the select-time summary before the first scoped snapshot lands", () => {
    const selection = ws({ status: "archived", available: false });
    expect(freshestWorkspace(null, selection)).toBe(selection);
    expect(freshestWorkspace(undefined, selection)).toBe(selection);
  });

  it("is null when neither source has a summary", () => {
    expect(freshestWorkspace(null, null)).toBeNull();
  });
});
