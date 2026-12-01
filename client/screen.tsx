import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { goalSnapshotRpc } from "../shared/snapshot";
import { GoalComposer } from "./goal-composer";
import { EvidenceView, ExecutionView, GoalsView, LearningView } from "./goal-views";
import { OverviewView } from "./overview-view";
import { SettingsScreen } from "./settings-screen";
import { createGoalAgentTheme } from "./theme";

type ViewId = "overview" | "goals" | "execution" | "evidence" | "learning" | "settings";

const navigation: Array<{ id: ViewId; label: string; icon: string }> = [
  { id: "overview", label: "Overview", icon: "LayoutDashboard" },
  { id: "goals", label: "Goals", icon: "Target" },
  { id: "execution", label: "Execution", icon: "SquareTerminal" },
  { id: "evidence", label: "Evidence", icon: "ShieldCheck" },
  { id: "learning", label: "RSI & learning", icon: "MoonStar" },
  { id: "settings", label: "Settings", icon: "Settings" },
];

export function GoalAgentScreen({ theme, layout }: PluginScreenProps) {
  const snapshot = useRpc(goalSnapshotRpc);
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["goal-agent", "snapshot"], queryFn: () => snapshot({}), refetchInterval: 15_000 });
  const [view, setView] = useState<ViewId>("overview");
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null);
  const uiTheme = useMemo(() => createGoalAgentTheme(theme), [theme]);
  const styles = useMemo(() => createStyles(uiTheme, layout.compact), [uiTheme, layout.compact]);
  const refresh = () => { void query.refetch(); void client.invalidateQueries({ queryKey: ["goal-agent"] }); };
  const openGoal = (goalId: string) => { setSelectedGoalId(goalId); setView("goals"); };

  if (query.isPending) return <View style={{ flex: 1, justifyContent: "center" }}><Loading /></View>;
  if (query.isError) return <View style={styles.error}><Text style={styles.errorText}>Could not read goal state</Text><Text style={styles.meta}>{String(query.error)}</Text><Pressable accessibilityRole="button" onPress={refresh} style={styles.secondaryButton}><Text style={styles.buttonText}>Retry</Text></Pressable></View>;

  const data = query.data;
  const shared = { data, theme: uiTheme, compact: layout.compact, selectedGoalId, onSelectGoal: setSelectedGoalId, onChanged: refresh };
  const current = navigation.find((item) => item.id === view)!;

  return (
    <View style={styles.root}>
      {!layout.compact ? (
        <View style={[styles.sidebar, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.surface }]}>
          <View style={styles.brand}><View style={[styles.brandMark, { backgroundColor: uiTheme.colors.accent }]}><Text style={[styles.brandMarkText, { color: uiTheme.colors.onAccent }]}>G</Text></View><View style={styles.brandCopy}><Text style={styles.brandName}>Goal Agent</Text><Text style={styles.meta}>Goal-driven workflow</Text></View></View>
          <View style={[styles.project, { backgroundColor: uiTheme.colors.control, borderColor: uiTheme.colors.border }]}><Icon name="FolderGit2" size={16} color={uiTheme.colors.muted} /><View style={styles.projectCopy}><Text style={styles.projectName}>{data.projectId}</Text><Text style={styles.meta}>Single project</Text></View></View>
          <View style={styles.nav}>{navigation.map((item) => <Pressable key={item.id} accessibilityRole="button" accessibilityState={{ selected: view === item.id }} onPress={() => setView(item.id)} style={[styles.navItem, { backgroundColor: view === item.id ? uiTheme.colors.control : "transparent" }]}><Icon name={item.icon} size={16} color={view === item.id ? uiTheme.colors.accent : uiTheme.colors.muted} /><Text style={[styles.navLabel, { color: view === item.id ? uiTheme.colors.text : uiTheme.colors.muted }]}>{item.label}</Text></Pressable>)}</View>
          <View style={styles.sidebarFoot}><View style={styles.modeRow}><View style={[styles.liveDot, { backgroundColor: uiTheme.colors.success }]} /><Text style={styles.meta}>Host theme active</Text></View><Text style={styles.meta}>Colors and compact layout follow Paseo.</Text></View>
        </View>
      ) : null}
      <View style={styles.main}>
        <View style={[styles.topbar, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.background }]}>
          <View style={styles.breadcrumb}><Text style={styles.meta}>{data.projectId}</Text><Text style={styles.meta}>/</Text><Text style={styles.breadcrumbCurrent}>{current.label}</Text></View>
          <View style={styles.spacer} />
          <GoalComposer projectId={data.projectId} onGoalChanged={refresh} theme={uiTheme} />
        </View>
        <ScrollView style={styles.content} contentContainerStyle={styles.contentInner}>
          {view === "overview" ? <OverviewView data={data} theme={uiTheme} compact={layout.compact} onOpenGoal={openGoal} onChanged={refresh} /> : null}
          {view === "goals" ? <GoalsView {...shared} /> : null}
          {view === "execution" ? <ExecutionView {...shared} onOpenGoal={openGoal} /> : null}
          {view === "evidence" ? <EvidenceView {...shared} /> : null}
          {view === "learning" ? <LearningView {...shared} /> : null}
          {view === "settings" ? <SettingsScreen theme={theme} layout={layout} embedded /> : null}
        </ScrollView>
        {layout.compact ? <View style={[styles.bottomNav, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.surface }]}>{navigation.map((item) => <Pressable key={item.id} accessibilityRole="button" accessibilityState={{ selected: view === item.id }} onPress={() => setView(item.id)} style={styles.bottomItem}><Icon name={item.icon} size={16} color={view === item.id ? uiTheme.colors.accent : uiTheme.colors.muted} /><Text numberOfLines={1} style={[styles.bottomLabel, { color: view === item.id ? uiTheme.colors.text : uiTheme.colors.muted }]}>{item.id === "learning" ? "Learning" : item.label}</Text></Pressable>)}</View> : null}
      </View>
    </View>
  );
}

function createStyles(theme: ReturnType<typeof createGoalAgentTheme>, compact: boolean) {
  return StyleSheet.create({
    root: { flex: 1, flexDirection: compact ? "column" : "row", backgroundColor: theme.colors.background },
    sidebar: { width: 240, borderRightWidth: StyleSheet.hairlineWidth, padding: 16, gap: 24 },
    brand: { flexDirection: "row", alignItems: "center", gap: 8 },
    brandMark: { width: 32, height: 32, borderRadius: 9, alignItems: "center", justifyContent: "center" },
    brandMarkText: { fontSize: 16, fontWeight: "600" },
    brandCopy: { flex: 1, gap: 2 }, brandName: { color: theme.colors.text, fontSize: 16, fontWeight: "600" },
    project: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, flexDirection: "row", alignItems: "center", gap: 8 }, projectCopy: { flex: 1, gap: 2 }, projectName: { color: theme.colors.text, fontSize: 13, fontWeight: "600" },
    nav: { gap: 4 }, navItem: { minHeight: 36, borderRadius: 8, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", gap: 8 }, navLabel: { fontSize: 14, fontWeight: "500" },
    sidebarFoot: { marginTop: "auto", gap: 8 }, modeRow: { flexDirection: "row", alignItems: "center", gap: 8 }, liveDot: { width: 7, height: 7, borderRadius: 4 },
    main: { flex: 1, minWidth: 0 }, topbar: { minHeight: 64, borderBottomWidth: StyleSheet.hairlineWidth, paddingHorizontal: compact ? 16 : 24, flexDirection: "row", alignItems: "center", gap: 16 }, breadcrumb: { flexDirection: "row", gap: 8, alignItems: "center", minWidth: 0 }, breadcrumbCurrent: { color: theme.colors.text, fontSize: 13, fontWeight: "600" }, spacer: { flex: 1 },
    content: { flex: 1, backgroundColor: theme.colors.background }, contentInner: { paddingBottom: 40 },
    bottomNav: { borderTopWidth: StyleSheet.hairlineWidth, flexDirection: "row", paddingHorizontal: 4, paddingBottom: 4 }, bottomItem: { flex: 1, minHeight: 52, alignItems: "center", justifyContent: "center", gap: 3 }, bottomLabel: { fontSize: 12, textAlign: "center" },
    error: { flex: 1, padding: 24, gap: 12, justifyContent: "center" }, errorText: { color: theme.colors.text, fontSize: 18, fontWeight: "600" }, meta: { color: theme.colors.muted, fontSize: 12, lineHeight: 18 }, secondaryButton: { minHeight: 44, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, backgroundColor: theme.colors.surface, paddingHorizontal: 16, alignItems: "center", justifyContent: "center", alignSelf: "flex-start" }, buttonText: { color: theme.colors.text, fontSize: 13, fontWeight: "600" },
  });
}
