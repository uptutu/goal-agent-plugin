import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";

import type { GoalSnapshot } from "../shared/snapshot";
import { EmptyState, SectionHeader, StageSpine, StatusBadge } from "./components";
import { GoalDetail, GoalEvidence } from "./goal-composer";
import { getGoalProgress, isWaitingForPerson, selectCurrentGoal } from "./goal-view";
import type { GoalAgentTheme } from "./theme";

export function OverviewView({ data, theme, compact, onOpenGoal, onChanged }: { data: GoalSnapshot; theme: GoalAgentTheme; compact: boolean; onOpenGoal: (goalId: string) => void; onChanged: () => void }) {
  const styles = createStyles(theme, compact);
  const waiting = data.goals.filter((goal) => isWaitingForPerson(goal.status));
  const currentGoal = selectCurrentGoal(data.goals);
  const currentRun = currentGoal ? [...data.executions].filter((run) => run.goalId === currentGoal.id).sort((a, b) => b.attempt - a.attempt)[0] : undefined;
  const activeCount = data.goals.filter((goal) => ["running", "verifying", "reviewing", "pr-open", "merging"].includes(goal.status)).length;

  return (
    <View style={styles.content}>
      <View style={styles.pageHead}>
        <View style={styles.pageCopy}><Text style={styles.title}>Goal overview</Text><Text style={styles.subtitle}>Handle what needs a decision, then follow the agent&apos;s progress.</Text></View>
      </View>
      <View style={styles.statusStrip}>
        <StatusCell label="Current implementation" value={currentGoal?.title ?? "No active goal"} note={currentGoal ? `${currentGoal.status}${currentRun ? ` · attempt ${currentRun.attempt}` : ""}` : "Create a goal to begin"} theme={theme} tone="accent" styles={styles} />
        <StatusCell label="RSI" value={data.rsiState.lastStatus ?? "idle"} note={data.rsiState.nextScanAt ? `next ${formatTime(data.rsiState.nextScanAt)}` : "no scan scheduled"} theme={theme} tone="success" styles={styles} />
        <StatusCell label="Waiting for you" value={`${waiting.length} ${waiting.length === 1 ? "item" : "items"}`} note={waiting.length > 0 ? "Review the action queue" : "Nothing needs a decision"} theme={theme} tone="warning" styles={styles} />
        <StatusCell label="Active goals" value={String(activeCount)} note={`${data.metrics.failedRuns} failed · ${data.metrics.notRunChecks} not run`} theme={theme} tone="neutral" styles={styles} />
      </View>
      <View style={styles.dashboard}>
        <View style={styles.mainStack}>
          {currentGoal ? (
            <View style={styles.heroCard}>
              <View style={styles.heroTop}>
                <View style={[styles.goalIcon, { backgroundColor: withAlpha(theme.colors.accent, 0.14) }]}><Icon name="Target" size={18} color={theme.colors.accent} /></View>
                <View style={styles.heroCopy}><View style={styles.metaRow}><Text style={styles.meta}>{currentGoal.id} · spec r{currentGoal.specRevision}</Text><StatusBadge status={currentGoal.status} theme={theme} /></View><Text style={styles.heroTitle}>{currentGoal.title}</Text></View>
                <Pressable accessibilityRole="button" onPress={() => onOpenGoal(currentGoal.id)} style={styles.secondaryButton}><Text style={styles.buttonText}>Open goal</Text></Pressable>
              </View>
              <View style={styles.spineWrap}><StageSpine status={currentGoal.status} theme={theme} /></View>
              <View style={styles.agentStrip}><View style={[styles.liveDot, { backgroundColor: theme.colors.accent }]} /><View style={styles.agentCopy}><Text style={styles.agentTitle}>{currentRun?.currentStep ?? "Waiting for scheduler"}</Text><Text style={styles.meta}>{currentRun?.worktreePath ?? "No worktree yet"}{currentRun?.headSha ? ` · ${currentRun.headSha.slice(0, 12)}` : ""}</Text></View></View>
            </View>
          ) : <EmptyState title="No goals yet" detail="Create a goal and the agent will clarify it before implementation." theme={theme} />}
          <SectionHeader title="Goals" detail={`${data.goals.length} total`} theme={theme} />
          <View style={styles.panel}>
            {data.goals.length === 0 ? <EmptyState title="No goals" detail="Confirmed and in-flight goals appear here." theme={theme} /> : null}
            {data.goals.map((goal) => <GoalCard key={goal.id} goal={goal} onOpen={() => onOpenGoal(goal.id)} theme={theme} styles={styles} />)}
          </View>
          <SectionHeader title="Recent execution" detail={currentRun ? `${currentRun.id} · attempt ${currentRun.attempt}` : "No active run"} theme={theme} />
          <View style={styles.panel}>
            {data.executions.length === 0 ? <EmptyState title="No execution yet" detail="A confirmed goal creates an isolated worktree and agent run." theme={theme} /> : null}
            {data.executions.slice(0, 3).map((run) => <View key={run.id} style={styles.executionRow}><View style={styles.executionHeading}><Icon name="GitBranch" size={16} color={theme.colors.accent} /><Text style={styles.rowTitle}>{run.goalId}</Text><Text style={styles.meta}>attempt {run.attempt}</Text></View><Text style={styles.meta}>{run.currentStep} · {run.headSha?.slice(0, 12) ?? "no HEAD"}</Text></View>)}
          </View>
        </View>
        <View style={styles.sideStack}>
          <View style={styles.attentionCard}>
            <View style={styles.panelHeading}><Icon name="BellRing" size={16} color={theme.colors.warning} /><Text style={styles.panelTitle}>Needs you</Text><Text style={styles.meta}>{waiting.length}</Text></View>
            {waiting.length === 0 ? <Text style={styles.emptyLine}>Nothing is waiting for a decision.</Text> : null}
            {waiting.map((goal) => <View key={goal.id} style={styles.attentionItem}><Text style={styles.rowTitle}>{goal.title}</Text><Text style={styles.meta}>{goal.blockedReason ?? (goal.status === "awaiting-confirmation" ? "Review and confirm the specification." : "Review the blocked goal.")}</Text><Pressable accessibilityRole="button" onPress={() => onOpenGoal(goal.id)} style={styles.secondaryButton}><Text style={styles.buttonText}>Review goal</Text></Pressable></View>)}
          </View>
          <View style={styles.panel}><View style={styles.panelHeading}><Text style={styles.panelTitle}>RSI loop</Text><StatusBadge status={data.rsiState.lastStatus ?? "idle"} theme={theme} /></View><View style={styles.panelBody}><Text style={styles.rowTitle}>{data.rsiState.nextScanAt ? `Next scan ${formatTime(data.rsiState.nextScanAt)}` : "No scan scheduled"}</Text><Text style={styles.meta}>The next improvement scan starts after cooldown. No-action and failures back off.</Text></View></View>
          <View style={styles.panel}><View style={styles.panelHeading}><Text style={styles.panelTitle}>Recent learning</Text></View><View style={styles.panelBody}>{data.lessons.length === 0 ? <Text style={styles.emptyLine}>No lessons recorded yet.</Text> : null}{data.lessons.slice(0, 3).map((lesson) => <View key={lesson.id} style={styles.learningRow}><Text style={styles.rowTitle}>{lesson.rule}</Text><Text style={styles.meta}>{lesson.status} · seen {new Set(lesson.seenDates).size}×</Text></View>)}</View></View>
        </View>
      </View>
    </View>
  );
}

function StatusCell({ label, value, note, theme, tone, styles }: { label: string; value: string; note: string; theme: GoalAgentTheme; tone: "accent" | "success" | "warning" | "neutral"; styles: ReturnType<typeof createStyles> }) {
  const color = tone === "neutral" ? theme.colors.muted : theme.colors[tone];
  return <View style={styles.statusCell}><View style={styles.statusLabelRow}><View style={[styles.statusDot, { backgroundColor: color }]} /><Text style={styles.statusLabel}>{label}</Text></View><Text style={styles.statusValue} numberOfLines={2}>{value}</Text><Text style={styles.statusNote}>{note}</Text></View>;
}

function GoalCard({ goal, onOpen, theme, styles }: { goal: GoalSnapshot["goals"][number]; onOpen: () => void; theme: GoalAgentTheme; styles: ReturnType<typeof createStyles> }) {
  const progress = Math.round(getGoalProgress(goal.status) * 100);
  return <Pressable accessibilityRole="button" onPress={onOpen} style={styles.goalRow}><View style={styles.goalRowMain}><Text style={styles.rowTitle}>{goal.title}</Text><Text style={styles.meta}>{goal.id} · spec r{goal.specRevision}</Text></View><StatusBadge status={goal.status} theme={theme} /><View style={styles.progressCol}><View style={styles.progressTrack}><View style={[styles.progressFill, { backgroundColor: withAlpha(theme.colors.muted, 0.35), width: `${progress}%` }]} /></View></View><Icon name="ChevronRight" size={16} color={theme.colors.muted} /></Pressable>;
}

function formatTime(value: string): string { const date = new Date(value); return Number.isNaN(date.getTime()) ? value : date.toLocaleString(); }
function withAlpha(hex: string, alpha: number): string { const n = hex.replace("#", ""); if (n.length !== 6) return hex; return `rgba(${Number.parseInt(n.slice(0, 2), 16)}, ${Number.parseInt(n.slice(2, 4), 16)}, ${Number.parseInt(n.slice(4, 6), 16)}, ${alpha})`; }

function createStyles(theme: GoalAgentTheme, compact: boolean) {
  return StyleSheet.create({
    content: { padding: compact ? 16 : 24, gap: 20, paddingBottom: 40 },
    pageHead: { gap: 8 }, pageCopy: { gap: 8 },
    title: { color: theme.colors.text, fontSize: compact ? 24 : 28, fontWeight: "600" },
    subtitle: { color: theme.colors.muted, fontSize: 13, lineHeight: 19, maxWidth: 720 },
    statusStrip: { flexDirection: "row", flexWrap: "wrap", borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, borderRadius: 16, overflow: "hidden", backgroundColor: theme.colors.surface },
    statusCell: { width: compact ? "100%" : "25%", padding: 16, borderRightWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, gap: 8 },
    statusLabelRow: { flexDirection: "row", alignItems: "center", gap: 8 }, statusDot: { width: 6, height: 6, borderRadius: 3 }, statusLabel: { color: theme.colors.muted, fontSize: 12 }, statusValue: { color: theme.colors.text, fontSize: 14, fontWeight: "600" }, statusNote: { color: theme.colors.muted, fontSize: 12 },
    dashboard: { flexDirection: compact ? "column" : "row", gap: 20, alignItems: "flex-start" }, mainStack: { flex: 1, gap: 20, width: "100%" }, sideStack: { width: compact ? "100%" : 300, gap: 20 },
    heroCard: { borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, borderRadius: 16, overflow: "hidden", backgroundColor: theme.colors.surface }, heroTop: { padding: 20, flexDirection: "row", alignItems: "flex-start", gap: 12 }, goalIcon: { width: 36, height: 36, borderRadius: 10, alignItems: "center", justifyContent: "center" }, heroCopy: { flex: 1, gap: 8 }, metaRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }, meta: { color: theme.colors.muted, fontSize: 12, lineHeight: 18 }, heroTitle: { color: theme.colors.text, fontSize: 18, fontWeight: "600", lineHeight: 24 }, spineWrap: { paddingHorizontal: 20, paddingBottom: 20 }, agentStrip: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, backgroundColor: theme.colors.control, padding: 16, flexDirection: "row", alignItems: "center", gap: 12 }, liveDot: { width: 7, height: 7, borderRadius: 4 }, agentCopy: { flex: 1, gap: 4 }, agentTitle: { color: theme.colors.text, fontSize: 13, fontWeight: "600" },
    panel: { borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, borderRadius: 16, overflow: "hidden", backgroundColor: theme.colors.surface }, panelHeading: { padding: 16, flexDirection: "row", alignItems: "center", gap: 8 }, panelTitle: { color: theme.colors.text, fontSize: 16, fontWeight: "600", flex: 1 }, panelBody: { padding: 16, paddingTop: 0, gap: 8 }, attentionCard: { borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, borderRadius: 16, overflow: "hidden", backgroundColor: theme.colors.surface }, attentionItem: { padding: 16, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, gap: 8 }, emptyLine: { color: theme.colors.muted, fontSize: 12, lineHeight: 18, padding: 16, paddingTop: 0 }, goalRow: { padding: 16, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap" }, goalRowMain: { flex: 1, minWidth: 180, gap: 4 }, rowTitle: { color: theme.colors.text, fontSize: 14, fontWeight: "600", lineHeight: 20 }, progressCol: { width: 80 }, progressTrack: { height: 4, borderRadius: 2, backgroundColor: theme.colors.border, overflow: "hidden" }, progressFill: { height: 4, borderRadius: 2 }, executionRow: { padding: 16, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, gap: 6 }, executionHeading: { flexDirection: "row", alignItems: "center", gap: 8 }, learningRow: { paddingVertical: 12, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, gap: 4 }, secondaryButton: { minHeight: 44, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, backgroundColor: theme.colors.surface, paddingHorizontal: 16, alignItems: "center", justifyContent: "center" }, buttonText: { color: theme.colors.text, fontSize: 13, fontWeight: "600" },
  });
}
