// @ts-nocheck
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { HostContext } from "./host-mock";
import { GoalAgentScreen } from "../../client/screen";
import { RsiScreen } from "../../client/rsi-screen";
import { SettingsScreen } from "../../client/settings-screen";
import { fixtureSnapshot, fixtureProjects, hostSettings, projectSettings } from "./fixtures";

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
const project = fixtureProjects[0];
const mode = new URLSearchParams(location.search).get("mode") ?? "main";
const themeName = new URLSearchParams(location.search).get("theme") ?? "light";
const locale = new URLSearchParams(location.search).get("locale") ?? "zh-CN";
const clarificationScenario = new URLSearchParams(location.search).get("clarification");

const themes: Record<string, any> = {
  light: { colors: { surface0: "#f6f6f3", surface1: "#ffffff", surface2: "#f0f1ed", border: "#dedfd9", foreground: "#242621", foregroundMuted: "#73766f", accent: "#3f684d", accentForeground: "#ffffff", statusSuccess: "#3f8057", statusWarning: "#b77c27", statusDanger: "#b64b45" } },
  dark: { colors: { surface0: "#101217", surface1: "#181b21", surface2: "#20242c", border: "#303640", foreground: "#e8ebef", foregroundMuted: "#9da5b1", accent: "#8db89a", accentForeground: "#101217", statusSuccess: "#75c18c", statusWarning: "#e3b566", statusDanger: "#ef827c" } },
};
const theme = themes[themeName];
Date.now = () => Date.parse("2026-12-02T09:02:00.000Z");

const visualSnapshot = structuredClone(fixtureSnapshot);
const clarificationQuestionnaire = {
  schemaVersion: 1,
  questions: [{
    id: "share-url",
    title: "筛选条件如何分享？",
    firstPrinciples: "链接需要在其他浏览器中恢复相同筛选。",
    decisionImpact: "会决定状态保存位置和链接兼容方式。",
    kind: "single",
    options: [
      { id: "query", label: "URL query", benefits: "可复制分享", costs: "URL 会变化", risks: "需处理非法值" },
      { id: "local", label: "当前会话", benefits: "实现简单", costs: "不可分享", risks: "刷新后丢失" },
    ],
    recommendedOptionId: "query",
    recommendationReason: "符合用户分享筛选条件的目标。",
    reversibility: "moderate",
    required: true,
  }],
};
if (clarificationScenario) {
  const goal = visualSnapshot.goals.find((item: any) => item.id === "goal_visual_clarifying");
  goal.clarificationMessages = [{ id: "original-input", role: "user", text: goal.rawInput, at: goal.createdAt, specRevision: 0 }];
  goal.clarificationQuestions = [];
  goal.questionnaire = undefined;
  goal.questionnaireAnswers = [];
  goal.clarificationPhase = clarificationScenario;
  goal.status = "clarifying";
  if (clarificationScenario === "answering" || clarificationScenario === "understanding") {
    goal.questionnaire = clarificationQuestionnaire;
    goal.clarificationQuestions = ["Should filters be stored in the URL?"];
  }
  if (clarificationScenario === "understanding") {
    goal.questionnaireAnswers = [{ questionId: "share-url", selectedOptionIds: ["query"], customResponse: "", skipped: false }];
    goal.clarificationMessages = [{ id: "answer-1", role: "user", text: "Use the URL so I can share the link.", at: "2026-12-02T09:01:00.000Z", specRevision: 0 }];
  }
  if (clarificationScenario === "ready") {
    goal.status = "awaiting-confirmation";
    goal.pendingSpec = fixtureSnapshot.goals[1].pendingSpec;
    goal.restatement = "Keep the current filters in a shareable link.";
  }
  if (clarificationScenario === "rework") {
    goal.status = "awaiting-confirmation";
    goal.pendingSpec = { ...fixtureSnapshot.goals[0].spec, title: goal.title };
    goal.restatement = "Keep the current filters in a shareable link.";
    goal.clarificationPhase = "ready";
    goal.provider = "custom/model/4";
  }
  if (clarificationScenario === "blocked") {
    goal.status = "blocked";
    goal.blockedReason = "The configured provider did not return a clarification result.";
    goal.resumeStatus = "clarifying";
  }
  if (clarificationScenario === "risk-blocked") {
    goal.status = "blocked";
    goal.clarificationPhase = "answering";
    goal.resumeStatus = "clarifying";
    goal.blockedReason = "Approval is required before continuing.";
  }
  if (clarificationScenario === "canceled") goal.status = "canceled";
}

(globalThis as any).__visualRpc = async (name: string, input: any) => {
  (globalThis as any).__visualRpcCalls ??= [];
  (globalThis as any).__visualRpcCalls.push({ name, input });
  if (name.endsWith(".projects.list")) return { projects: fixtureProjects };
  if (name.endsWith(".project.select")) return { project, config: { projectId: project.projectId, repoPath: project.directory, baseBranch: project.branch, automationMode: "auto-low-risk", vetoWindowMinutes: 60, rsiCooldownMinutes: 60, paused: false }, revision: "fixture-r1" };
  if (name.endsWith(".snapshot")) return structuredClone(visualSnapshot);
  if (name.endsWith(".goal.action") && input.action === "request-changes") {
    const goal = visualSnapshot.goals.find((item: any) => item.id === input.goalId);
    goal.status = "clarifying";
    goal.pendingSpec = undefined;
    goal.clarificationPhase = "answering";
    return { ok: true };
  }
  if (name.endsWith(".goal.answer")) {
    const goal = visualSnapshot.goals.find((item: any) => item.id === "goal_visual_clarifying");
    goal.clarificationMessages.push({ id: `answer-${goal.clarificationMessages.length}`, role: "user", text: input.answer, at: "2026-12-02T09:02:00.000Z", specRevision: 0 });
    goal.clarificationPhase = goal.questionnaire ? "understanding" : "generating";
    if (goal.questionnaire) goal.questionnaireAnswers = [{ questionId: "share-url", selectedOptionIds: ["query"], customResponse: "", skipped: false }];
    return { ok: true };
  }
  if (name.endsWith(".goal.questionnaire")) {
    const goal = visualSnapshot.goals.find((item: any) => item.id === "goal_visual_clarifying");
    goal.clarificationPhase = "understanding";
    goal.questionnaireAnswers = [{ questionId: "share-url", selectedOptionIds: ["query"], customResponse: "", skipped: false }];
    return { ok: true };
  }
  if (name.endsWith(".goal.retry-clarification")) {
    const goal = visualSnapshot.goals.find((item: any) => item.id === "goal_visual_clarifying");
    goal.status = "clarifying";
    goal.clarificationPhase = "generating";
    return { ok: true };
  }
  if (name.endsWith(".settings.read")) return hostSettings;
  if (name.endsWith(".project-settings.read")) return projectSettings;
  if (name.endsWith(".migration.status")) return { revision: "fixture", unmapped: [], unowned: [] };
  return { ok: true };
};

function Harness() {
  const [screen, setScreen] = useState(mode);
  const i18n = { t: (bundle: any, key: string, values?: any) => (globalThis as any).__translate?.(bundle, key, values) ?? key };
  const screens: Record<string, React.ReactNode> = {
    main: <GoalAgentScreen theme={theme} layout={{ compact: false }} i18n={i18n as any} />,
    rsi: <RsiScreen theme={theme} layout={{ compact: false }} />,
    settings: <SettingsScreen theme={theme} layout={{ compact: false }} i18n={i18n as any} />,
  };
  return <HostContext.Provider value={{ locale }}><QueryClientProvider client={queryClient}><View style={{ width: "100%", height: "100vh", backgroundColor: theme.colors.surface0 }}>{screens[screen]}</View></QueryClientProvider></HostContext.Provider>;
}

createRoot(document.getElementById("root")!).render(<Harness />);
