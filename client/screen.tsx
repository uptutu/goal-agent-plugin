import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { goalSnapshotRpc, type GoalSnapshot } from "../shared/snapshot";
import { EmptyState, SectionHeader, StageSpine, StatusBadge } from "./components";
import { GoalComposer, GoalDetail, GoalEvidence } from "./goal-composer";
import { getGoalProgress, isWaitingForPerson, selectCurrentGoal } from "./goal-view";
import { createGoalAgentTheme, type GoalAgentTheme } from "./theme";

export function GoalAgentScreen({ theme, layout }: PluginScreenProps) {
  const snapshot = useRpc(goalSnapshotRpc);
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["goal-agent", "snapshot"], queryFn: () => snapshot({}), refetchInterval: 15_000 });
  const [openGoal, setOpenGoal] = useState<string | null>(null);
  const uiTheme = useMemo(() => createGoalAgentTheme(theme), [theme]);
  const styles = useMemo(() => createStyles(uiTheme, layout.compact), [uiTheme, layout.compact]);
  const refresh = () => { void query.refetch(); void client.invalidateQueries({ queryKey: ["goal-agent"] }); };

  if (query.isPending) return <View style={{ flex: 1, justifyContent: "center" }}><Loading /></View>;
  if (query.isError) {
    return (
      <View style={styles.content}>
        <EmptyState title="Could not read goal state" detail={String(query.error)} theme={uiTheme} />
        <Pressable accessibilityRole="button" onPress={refresh} style={styles.secondaryButton}><Text style={styles.buttonText}>Retry</Text></Pressable>
      </View>
    );
  }

  const data = query.data;
  const waiting = data.goals.filter((goal) => isWaitingForPerson(goal.status));
  const currentGoal = selectCurrentGoal(data.goals);
  const currentRun = currentGoal
    ? [...data.executions].filter((run) => run.goalId === currentGoal.id).sort((a, b) => b.attempt - a.attempt)[0]
    : undefined;
  const activeCount = data.goals.filter((goal) => ["running", "verifying", "reviewing", "pr-open", "merging"].includes(goal.status)).length;

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.pageHead}>
        <View style={styles.pageCopy}>
          <Text style={styles.title}>Goal overview</Text>
          <Text style={styles.subtitle}>See what needs your decision, then follow the agent&apos;s progress against the confirmed goal.</Text>
        </View>
        <GoalComposer projectId={data.projectId} onGoalChanged={refresh} theme={uiTheme} />
      </View>

      <View style={styles.statusStrip}>
        <StatusCell label="Current implementation" value={currentGoal?.title ?? "No active goal"} note={currentGoal ? `${currentGoal.status} · ${currentRun ? `attempt ${currentRun.attempt}` : "not started"}` : "Create a goal to begin"} theme={uiTheme} tone="accent" styles={styles} />
        <StatusCell label="RSI" value={data.rsiState.lastStatus ?? "idle"} note={data.rsiState.nextScanAt ? `next ${formatTime(data.rsiState.nextScanAt)}` : "no scan scheduled"} theme={uiTheme} tone="success" styles={styles} />
        <StatusCell label="Waiting for you" value={`${waiting.length} ${waiting.length === 1 ? "item" : "items"}`} note={waiting.length > 0 ? "Review the action queue" : "Nothing needs a decision"} theme={uiTheme} tone="warning" styles={styles} />
        <StatusCell label="Active goals" value={String(activeCount)} note={`${data.metrics.failedRuns} failed · ${data.metrics.notRunChecks} not run`} theme={uiTheme} tone="neutral" styles={styles} />
      </View>

      <View style={styles.dashboard}>
        <View style={styles.mainStack}>
          {currentGoal ? (
            <View style={styles.heroCard}>
              <View style={styles.heroTop}>
                <View style={[styles.goalIcon, { backgroundColor: withAlpha(uiTheme.colors.accent, 0.14) }]}><Icon name="Target" size={20} color={uiTheme.colors.accent} /></View>
                <View style={styles.heroCopy}>
                  <View style={styles.metaRow}>
                    <Text style={styles.meta}>{currentGoal.id} · spec r{currentGoal.specRevision || 1}</Text>
                    <StatusBadge status={currentGoal.status} theme={uiTheme} />
                  </View>
                  <Text style={styles.heroTitle}>{currentGoal.title}</Text>
                </View>
                <Pressable accessibilityRole="button" onPress={() => setOpenGoal(openGoal === currentGoal.id ? null : currentGoal.id)} style={styles.secondaryButton}>
                  <Text style={styles.buttonText}>{openGoal === currentGoal.id ? "Close goal" : "Open goal"}</Text>
                </Pressable>
              </View>
              <View style={styles.spineWrap}><StageSpine status={currentGoal.status} theme={uiTheme} /></View>
              <View style={styles.agentStrip}>
                <View style={[styles.liveDot, { backgroundColor: uiTheme.colors.accent }]} />
                <View style={styles.agentCopy}>
                  <Text style={styles.agentTitle}>{currentRun?.currentStep ?? "Waiting for scheduler"}</Text>
                  <Text style={styles.meta}>{currentRun?.worktreePath ?? "No worktree yet"}{currentRun?.headSha ? ` · ${currentRun.headSha.slice(0, 12)}` : ""}</Text>
                </View>
              </View>
              {openGoal === currentGoal.id ? <GoalDetail goal={currentGoal} onChanged={refresh} theme={uiTheme} /> : null}
            </View>
          ) : (
            <EmptyState title="No goals yet" detail="Create a goal and the agent will clarify it before any implementation starts." theme={uiTheme} />
          )}

          <SectionHeader title="Goals" detail={`${data.goals.length} total`} theme={uiTheme} />
          <View style={styles.panel}>
            {data.goals.length === 0 ? <EmptyState title="No goals" detail="Your confirmed and in-flight goals will appear here." theme={uiTheme} /> : null}
            {data.goals.map((goal) => (
              <GoalCard
                key={goal.id}
                data={data}
                goal={goal}
                open={openGoal === goal.id}
                onToggle={() => setOpenGoal(openGoal === goal.id ? null : goal.id)}
                onChanged={refresh}
                theme={uiTheme}
                styles={styles}
              />
            ))}
          </View>

          <SectionHeader title="Execution" detail={currentRun ? `${currentRun.id} · attempt ${currentRun.attempt}` : "No active run"} theme={uiTheme} />
          <View style={styles.panel}>
            {data.executions.length === 0 ? <EmptyState title="No execution yet" detail="A confirmed goal will create an isolated worktree and agent run." theme={uiTheme} /> : null}
            {data.executions.slice(0, 4).map((run) => (
              <View key={run.id} style={styles.executionRow}>
                <View style={styles.executionHeading}>
                  <Icon name="GitBranch" size={15} color={uiTheme.colors.accent} />
                  <Text style={styles.rowTitle}>{run.goalId}</Text>
                  <Text style={styles.meta}>attempt {run.attempt}</Text>
                </View>
                <Text style={styles.meta}>{run.currentStep} · {run.headSha?.slice(0, 12) ?? "no HEAD"}</Text>
                <Text style={styles.meta}>{run.worktreePath ?? "no worktree"}</Text>
              </View>
            ))}
          </View>

          <SectionHeader title="Acceptance evidence" detail={`${data.metrics.notRunChecks} not run`} theme={uiTheme} />
          <View style={styles.panel}>
            <GoalEvidence items={data.evidence} theme={uiTheme} />
          </View>
        </View>

        <View style={styles.sideStack}>
          <View style={styles.attentionCard}>
            <View style={styles.panelHeading}>
              <Icon name="BellRing" size={16} color={uiTheme.colors.warning} />
              <Text style={styles.panelTitle}>Needs you</Text>
              <View style={[styles.countBadge, { backgroundColor: withAlpha(uiTheme.colors.warning, 0.14) }]}><Text style={[styles.countText, { color: uiTheme.colors.warning }]}>{waiting.length}</Text></View>
            </View>
            {waiting.length === 0 ? <Text style={styles.emptyLine}>Nothing is waiting for a decision.</Text> : null}
            {waiting.map((goal) => (
              <View key={goal.id} style={styles.attentionItem}>
                <Text style={styles.rowTitle}>{goal.title}</Text>
                <Text style={styles.meta}>{goal.blockedReason ?? (goal.status === "awaiting-confirmation" ? "Review and confirm the proposed specification." : "Review the blocked goal.")}</Text>
                <Pressable accessibilityRole="button" onPress={() => setOpenGoal(goal.id)} style={styles.secondaryButton}><Text style={styles.buttonText}>Review goal</Text></Pressable>
              </View>
            ))}
          </View>

          <View style={styles.panel}>
            <View style={styles.panelHeading}><Text style={styles.panelTitle}>RSI loop</Text><StatusBadge status={data.rsiState.lastStatus ?? "idle"} theme={uiTheme} /></View>
            <View style={styles.panelBody}>
              <Text style={styles.rowTitle}>{data.rsiState.nextScanAt ? `Next scan ${formatTime(data.rsiState.nextScanAt)}` : "No scan scheduled"}</Text>
              <Text style={styles.meta}>The next improvement scan starts after the cooldown. No-action and failures back off instead of looping.</Text>
              <View style={styles.progressTrack}><View style={[styles.progressFill, { backgroundColor: uiTheme.colors.accent, width: "68%" }]} /></View>
            </View>
          </View>

          <View style={styles.panel}>
            <View style={styles.panelHeading}><Text style={styles.panelTitle}>Recent learning</Text></View>
            <View style={styles.panelBody}>
              {data.lessons.length === 0 ? <Text style={styles.emptyLine}>No lessons recorded yet.</Text> : null}
              {data.lessons.slice(0, 3).map((raw) => {
                const lesson = raw as { id: string; rule: string; seenDates: string[]; status: string };
                return (
                  <View key={lesson.id} style={styles.learningRow}>
                    <Text style={styles.rowTitle}>{lesson.rule}</Text>
                    <Text style={styles.meta}>{lesson.status} · seen {new Set(lesson.seenDates).size}×</Text>
                  </View>
                );
              })}
            </View>
          </View>
        </View>
      </View>
    </ScrollView>
  );
}

function StatusCell({ label, value, note, theme, tone, styles }: { label: string; value: string; note: string; theme: GoalAgentTheme; tone: "accent" | "success" | "warning" | "neutral"; styles: ReturnType<typeof createStyles> }) {
  const color = tone === "neutral" ? theme.colors.muted : theme.colors[tone];
  return (
    <View style={styles.statusCell}>
      <View style={styles.statusLabelRow}><View style={[styles.statusDot, { backgroundColor: color }]} /><Text style={styles.statusLabel}>{label}</Text></View>
      <Text style={styles.statusValue} numberOfLines={2}>{value}</Text>
      <Text style={styles.statusNote}>{note}</Text>
    </View>
  );
}

function GoalCard({ data, goal, open, onToggle, onChanged, theme, styles }: { data: GoalSnapshot; goal: GoalSnapshot["goals"][number]; open: boolean; onToggle: () => void; onChanged: () => void; theme: GoalAgentTheme; styles: ReturnType<typeof createStyles> }) {
  const progress = Math.round(getGoalProgress(goal.status) * 100);
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={onToggle} style={styles.goalRow}>
      <View style={styles.goalRowMain}>
        <Text style={styles.rowTitle}>{goal.title}</Text>
        <Text style={styles.meta}>{goal.id} · spec r{goal.specRevision || 1}</Text>
      </View>
      <StatusBadge status={goal.status} theme={theme} />
      <View style={styles.progressCol}><View style={styles.progressTrack}><View style={[styles.progressFill, { backgroundColor: theme.colors.accent, width: `${progress}%` }]} /></View></View>
      <Icon name="ChevronDown" size={15} color={theme.colors.muted} />
      {open ? <GoalDetail goal={goal} onChanged={onChanged} theme={theme} /> : null}
    </Pressable>
  );
}

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function withAlpha(hex: string, alpha: number): string {
  const normalized = hex.replace("#", "");
  if (normalized.length !== 6) return hex;
  const r = Number.parseInt(normalized.slice(0, 2), 16);
  const g = Number.parseInt(normalized.slice(2, 4), 16);
  const b = Number.parseInt(normalized.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function createStyles(theme: GoalAgentTheme, compact: boolean) {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: theme.colors.background },
    content: { padding: compact ? 16 : 24, gap: compact ? 20 : 24, paddingBottom: 40 },
    pageHead: { flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "flex-start", gap: 16 },
    pageCopy: { flex: 1, gap: 6 },
    title: { color: theme.colors.text, fontSize: compact ? 24 : 28, fontWeight: "700", letterSpacing: -0.6 },
    subtitle: { color: theme.colors.muted, fontSize: 13, lineHeight: 19, maxWidth: 720 },
    statusStrip: { flexDirection: "row", flexWrap: "wrap", borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, borderRadius: 14, overflow: "hidden", backgroundColor: theme.colors.surface },
    statusCell: { width: compact ? "100%" : "25%", padding: 14, borderRightWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, gap: 6 },
    statusLabelRow: { flexDirection: "row", alignItems: "center", gap: 6 },
    statusDot: { width: 6, height: 6, borderRadius: 3 },
    statusLabel: { color: theme.colors.muted, fontSize: 11 },
    statusValue: { color: theme.colors.text, fontSize: 13, fontWeight: "600" },
    statusNote: { color: theme.colors.muted, fontSize: 10 },
    dashboard: { flexDirection: compact ? "column" : "row", gap: 20, alignItems: "flex-start" },
    mainStack: { flex: 1, gap: 20, minWidth: 0 },
    sideStack: { width: compact ? "100%" : 300, gap: 20 },
    heroCard: { borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, borderRadius: 16, overflow: "hidden", backgroundColor: theme.colors.surface },
    heroTop: { padding: 18, flexDirection: "row", alignItems: "flex-start", gap: 12 },
    goalIcon: { width: 38, height: 38, borderRadius: 11, alignItems: "center", justifyContent: "center" },
    heroCopy: { flex: 1, gap: 7, minWidth: 0 },
    metaRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" },
    meta: { color: theme.colors.muted, fontSize: 11, lineHeight: 16 },
    heroTitle: { color: theme.colors.text, fontSize: 19, fontWeight: "700", letterSpacing: -0.3, lineHeight: 25 },
    spineWrap: { paddingHorizontal: 18, paddingBottom: 18 },
    agentStrip: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, backgroundColor: theme.colors.control, padding: 13, flexDirection: "row", alignItems: "center", gap: 10 },
    liveDot: { width: 7, height: 7, borderRadius: 4 },
    agentCopy: { flex: 1, gap: 3 },
    agentTitle: { color: theme.colors.text, fontSize: 12, fontWeight: "600" },
    panel: { borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, borderRadius: 14, overflow: "hidden", backgroundColor: theme.colors.surface },
    panelHeading: { padding: 15, flexDirection: "row", alignItems: "center", gap: 8 },
    panelTitle: { color: theme.colors.text, fontSize: 15, fontWeight: "600", flex: 1 },
    panelBody: { padding: 15, paddingTop: 0, gap: 10 },
    attentionCard: { borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, borderRadius: 14, overflow: "hidden", backgroundColor: theme.colors.surface },
    attentionItem: { padding: 14, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, gap: 8 },
    countBadge: { minWidth: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center", paddingHorizontal: 6 },
    countText: { fontSize: 11, fontWeight: "700" },
    emptyLine: { color: theme.colors.muted, fontSize: 12, lineHeight: 18, padding: 15, paddingTop: 0 },
    goalRow: { padding: 14, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap" },
    goalRowMain: { flex: 1, minWidth: 180, gap: 4 },
    rowTitle: { color: theme.colors.text, fontSize: 13, fontWeight: "600", lineHeight: 18 },
    progressCol: { width: 90 },
    progressTrack: { height: 4, borderRadius: 2, backgroundColor: theme.colors.border, overflow: "hidden" },
    progressFill: { height: 4, borderRadius: 2 },
    executionRow: { padding: 14, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, gap: 5 },
    executionHeading: { flexDirection: "row", alignItems: "center", gap: 7 },
    learningRow: { paddingVertical: 10, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, gap: 4 },
    secondaryButton: { minHeight: 44, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, backgroundColor: theme.colors.surface, paddingHorizontal: 14, alignItems: "center", justifyContent: "center" },
    buttonText: { color: theme.colors.text, fontSize: 12, fontWeight: "600" },
  });
}
