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

const themes: Record<string, any> = {
  light: { colors: { surface0: "#f6f6f3", surface1: "#ffffff", surface2: "#f0f1ed", border: "#dedfd9", foreground: "#242621", foregroundMuted: "#73766f", accent: "#3f684d", accentForeground: "#ffffff", statusSuccess: "#3f8057", statusWarning: "#b77c27", statusDanger: "#b64b45" } },
  dark: { colors: { surface0: "#101217", surface1: "#181b21", surface2: "#20242c", border: "#303640", foreground: "#e8ebef", foregroundMuted: "#9da5b1", accent: "#8db89a", accentForeground: "#101217", statusSuccess: "#75c18c", statusWarning: "#e3b566", statusDanger: "#ef827c" } },
};
const theme = themes[themeName];
Date.now = () => Date.parse("2026-12-02T09:02:00.000Z");

(globalThis as any).__visualRpc = async (name: string) => {
  if (name.endsWith(".projects.list")) return { projects: fixtureProjects };
  if (name.endsWith(".project.select")) return { project, config: { projectId: project.projectId, repoPath: project.directory, baseBranch: project.branch, automationMode: "auto-low-risk", vetoWindowMinutes: 60, rsiCooldownMinutes: 60, paused: false }, revision: "fixture-r1" };
  if (name.endsWith(".snapshot")) return fixtureSnapshot;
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
