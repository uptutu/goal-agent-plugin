import type { PluginClientContext, PluginText } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { describe, expect, it, vi } from "vitest";

import contribute from "../index.client";
import { executionStepLabel, formatEvidenceStatus, goalStatusLabel } from "./goal-view";
import { messages, type Translate } from "./messages";
import { legacyMappingBanner } from "./migration-view";

vi.mock("./screen", () => ({ GoalAgentScreen: () => null }));
vi.mock("./sidebar-item", () => ({ GoalAgentItem: () => null }));
vi.mock("./settings-screen", () => ({ SettingsScreen: () => null }));
vi.mock("./rsi-screen", () => ({ RsiScreen: () => null }));

function appLanguage(initial: string) {
  let locale = initial;
  const listeners = new Set<() => void>();
  const runtime = new PluginTranslationRuntime({
    getLocale: () => locale,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return {
    runtime,
    setLocale(next: string) {
      locale = next;
      for (const listener of listeners) listener();
    },
  };
}

function messageKeys(resource: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(resource).flatMap(([key, value]) =>
    typeof value === "string" ? [key] : messageKeys(value as Readonly<Record<string, unknown>>).map((child) => `${key}.${child}`),
  );
}

describe("Paseo translations", () => {
  it("resolves the same registered titles with each app's language and updates on a language change", () => {
    const titles = new Map<string, PluginText>();
    const client = {
      addScreen: ({ id, title }: { id: string; title: PluginText }) => titles.set(`screen:${id}`, title),
      addSidebarHeaderItem: ({ id, title }: { id: string; title: PluginText }) => titles.set(`sidebar:${id}`, title),
    } as unknown as PluginClientContext;
    contribute(client);

    const first = appLanguage("en");
    const second = appLanguage("zh-CN");
    const onChange = vi.fn();
    first.runtime.subscribe(onChange);
    const resolveTitles = (runtime: PluginTranslationRuntime) => [...titles.values()].map((title) => runtime.resolve(title));

    try {
      expect([...titles.keys()]).toEqual(["screen:main", "screen:settings", "screen:rsi", "sidebar:main"]);
      expect(resolveTitles(first.runtime)).toEqual(["Goal agent", "Goal agent settings", "RSI workspace", "Goal agent"]);
      expect(resolveTitles(second.runtime)).toEqual(["超级目标", "超级目标设置", "超级目标 RSI", "超级目标"]);
      first.setLocale("zh-CN");
      expect(onChange).toHaveBeenCalledOnce();
      expect(first.runtime.getSnapshot()).toBe("zh-CN");
      expect(resolveTitles(first.runtime)).toEqual(resolveTitles(second.runtime));
      first.setLocale("en");
      expect(resolveTitles(first.runtime)[0]).toBe("Goal agent");
      expect(resolveTitles(second.runtime)[0]).toBe("超级目标");
    } finally {
      first.runtime.dispose();
      second.runtime.dispose();
    }
  });

  it("translates status codes and migration text, preserving detail values and falling back to English", () => {
    const app = appLanguage("zh-CN");
    const t: Translate = (key, ...args) => app.runtime.t(messages, key, ...args);
    const legacy = { revision: "r1", mapped: {}, unmapped: ["project_1"], changedGoals: 0 };

    try {
      expect(t("shell.sidebarCount", { count: 2 })).toBe("目标（2）");
      expect(t("auditActor.goal-agent")).toBe("超级目标");
      expect(t("project.settings.providerProjectDefault")).toBe("使用项目默认配置");
      expect(t("project.settings.providerUnavailable", { value: "my-agent/model/4" })).toBe("my-agent/model/4（当前不可用）");
      expect(goalStatusLabel("awaiting-confirmation", t)).toBe("待确认");
      expect(formatEvidenceStatus("not_run", t)).toBe("未运行");
      expect(executionStepLabel("verify", t)).toBe("验证");
      expect(executionStepLabel("custom-step", t)).toBe("尚未记录执行阶段");
      expect(t("goals.recovery.continue")).toBe("保留已有修改并继续完成");
      expect(t("goals.recovery.retryImplementation")).toBe("保留已有修改并修复失败");
      expect(t("goals.recovery.retryVerification")).toBe("重新验证这次修改");
      expect(t("goals.recovery.retryDelivery")).toBe("核对远端状态并继续交付这次修改");
      expect(t("goals.recovery.restoreBeforeAction")).toBe("请先恢复此目标，再继续或重试。");
      expect(t("goals.recovery.continueDetail")).toContain("不会代替你答复");
      expect(t("goals.recovery.retryDeliveryDetail")).toContain("只有确认不存在时才补建");
      expect(t("goals.recovery.retryDeliveryDetail")).toContain("同一提交");
      expect(t("goals.currentAttempt", { attempt: 2 })).toBe("当前尝试 · 第 2 次");
      expect(t("goals.previousAttemptEvidence", { attempt: 1 })).toBe("历史尝试的证据 · 第 1 次");
      expect(t("migration.mapped", { legacy: "<legacy>", project: "project:v1:proj_a" })).toBe("已将 <legacy> 映射到 project:v1:proj_a");
      expect(legacyMappingBanner(legacy, t)?.title).toBe("有 1 个旧项目尚未映射到项目");
      app.setLocale("fr");
      expect(t("goals.recovery.continue")).toBe("Keep existing changes and continue");
      expect(t("goals.recovery.retryDelivery")).toBe("Check remote status and continue delivering this change");
      expect(legacyMappingBanner(legacy, t)?.title).toBe("1 legacy project is not mapped to a Project");
      expect(legacyMappingBanner({ ...legacy, unmapped: ["project_1", "project_2"] }, t)?.title).toBe("2 legacy projects are not mapped to Projects");
    } finally {
      app.runtime.dispose();
    }
  });

  it("ships simplified Chinese for every English message used by the app", () => {
    const chineseKeys = messageKeys(messages.resources["zh-CN"]);
    const englishKeys = messageKeys(messages.resources.en).filter((key) => !key.endsWith("_one"));
    expect(chineseKeys).toEqual(expect.arrayContaining(englishKeys));
  });
});
