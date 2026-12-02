import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { describe, expect, it } from "vitest";
import { formatDateTime, messages, type Translate } from "./messages";
import {
  canDecideOpportunity,
  canStartProjectWork,
  formatMaintenancePeriod,
  formatMemoryScope,
  formatOpportunityStatus,
  formatRsiStatus,
  freshestProject,
  projectBlockedReason,
  type GatingProject,
} from "./rsi-view";

const project = (overrides: Partial<GatingProject> = {}): GatingProject => ({ status: "active", paused: false, available: true, ...overrides });

const SCOPE = "project:v1:proj_a";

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
      expect(projectBlockedReason(project({ paused: true }), t)).toBe("项目已暂停，无法发起扫描或批准机会");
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
  it("requires a selected Project", () => {
    expect(canStartProjectWork(null, project())).toBe(false);
    expect(canStartProjectWork(SCOPE, project())).toBe(true);
  });

  it("blocks paused and non-available Projects", () => {
    expect(canStartProjectWork(SCOPE, project({ paused: true }))).toBe(false);
    expect(canStartProjectWork(SCOPE, project({ status: "archived", available: false }))).toBe(false);
    expect(canStartProjectWork(SCOPE, project({ status: "inaccessible", available: false }))).toBe(false);
  });

  it("allows work while the summary has not loaded yet; the server stays authoritative", () => {
    expect(canStartProjectWork(SCOPE, null)).toBe(true);
  });
});

describe("blocked-reason copy", () => {
  it("names the pause for a paused Project", () => {
    expect(projectBlockedReason(project({ paused: true }))).toMatch(/paused/i);
  });

  it("asks for an active Paseo connection on an outage or inaccessible directory", () => {
    const reason = projectBlockedReason(project({ status: "inaccessible", available: false }));
    expect(reason).toMatch(/active Paseo connection/i);
  });

  it("names the Project state for archived and missing instead of implying a connection problem", () => {
    const archived = projectBlockedReason(project({ status: "archived", available: false }));
    expect(archived).toMatch(/archived/i);
    expect(archived).not.toMatch(/connection/i);
    const missing = projectBlockedReason(project({ status: "missing", available: false }));
    expect(missing).toMatch(/no longer in Paseo/i);
    expect(missing).not.toMatch(/connection/i);
  });

  it("has no reason for an active Project or an unknown summary", () => {
    expect(projectBlockedReason(project())).toBeNull();
    expect(projectBlockedReason(null)).toBeNull();
  });

  it("prefers the pause over an availability reason", () => {
    expect(projectBlockedReason(project({ paused: true, status: "archived", available: false }))).toMatch(/paused/i);
  });
});

describe("freshest Project summary", () => {
  it("prefers the scoped snapshot summary over the select-time one", () => {
    const snapshot = project({ paused: true });
    const selection = project();
    expect(freshestProject(snapshot, selection)).toBe(snapshot);
    // A pause that happened after selection must gate immediately.
    expect(canStartProjectWork(SCOPE, freshestProject(snapshot, selection))).toBe(false);
  });

  it("falls back to the select-time summary before the first scoped snapshot lands", () => {
    const selection = project({ status: "archived", available: false });
    expect(freshestProject(null, selection)).toBe(selection);
    expect(freshestProject(undefined, selection)).toBe(selection);
  });

  it("is null when neither source has a summary", () => {
    expect(freshestProject(null, null)).toBeNull();
  });
});
