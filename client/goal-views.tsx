import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";

import type { GoalSnapshot } from "../shared/snapshot";
import { goalActionRpc } from "../shared/rpc";
import { EmptyState, SectionHeader, StageSpine, StatusBadge } from "./components";
import { GoalEvidence } from "./goal-composer";
import { GoalWorkspace } from "./goal-workspace";
import { selectCurrentGoal } from "./goal-view";
import type { GoalAgentTheme } from "./theme";

type SharedProps = {
  data: GoalSnapshot;
  theme: GoalAgentTheme;
  compact: boolean;
  selectedGoalId: string | null;
  onSelectGoal: (goalId: string) => void;
  onChanged: () => void;
};

export function GoalsView({ data, theme, compact, selectedGoalId, onSelectGoal, onChanged }: SharedProps) {
  const selected = data.goals.find((goal) => goal.id === selectedGoalId) ?? data.goals[0];
  if (!selected) return <EmptyState title="No goals yet" detail="Create a goal to start clarifying a specification." theme={theme} />;
  return (
    <View style={[styles.split, { flexDirection: compact ? "column" : "row" }]}>
      <View style={[styles.index, { width: compact ? "100%" : 280, borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        <Text style={[styles.indexTitle, { color: theme.colors.text }]}>All goals</Text>
        {data.goals.map((goal) => (
          <Pressable key={goal.id} accessibilityRole="button" accessibilityState={{ selected: goal.id === selected.id }} onPress={() => onSelectGoal(goal.id)} style={[styles.indexItem, { backgroundColor: goal.id === selected.id ? theme.colors.control : "transparent", borderColor: goal.id === selected.id ? theme.colors.border : "transparent" }]}>
            <Text style={[styles.rowTitle, { color: theme.colors.text }]}>{goal.title}</Text>
            <View style={styles.indexMeta}><StatusBadge status={goal.status} theme={theme} /><Text style={[styles.meta, { color: theme.colors.muted }]}>r{goal.specRevision}</Text></View>
          </Pressable>
        ))}
      </View>
      <View style={styles.workspaceHost}>
        <GoalWorkspace key={selected.id} goal={selected} executions={data.executions} evidence={data.evidence} events={data.events} onChanged={onChanged} theme={theme} />
      </View>
    </View>
  );
}

export function ExecutionView({ data, theme, selectedGoalId, onOpenGoal, onChanged }: SharedProps & { onOpenGoal: (goalId: string) => void }) {
  const actionRpc = useRpc(goalActionRpc);
  const client = useQueryClient();
  const toast = useToast();
  const action = useMutation({
    mutationFn: (input: { goalId: string; action: "pause" | "resume" }) => actionRpc(input),
    onSuccess: () => { onChanged(); void client.invalidateQueries({ queryKey: ["goal-agent"] }); toast.show("Execution state updated.", { variant: "success" }); },
    onError: (error) => toast.error(String(error)),
  });
  const selectedGoal = data.goals.find((goal) => goal.id === selectedGoalId) ?? selectCurrentGoal(data.goals);
  const runs = [...data.executions].filter((run) => !selectedGoal || run.goalId === selectedGoal.id).sort((a, b) => b.attempt - a.attempt);
  const run = runs[0];
  if (!run) return <EmptyState title="No execution yet" detail="A confirmed goal will create an isolated worktree and agent run." theme={theme} />;
  const evidence = data.evidence.filter((item) => item.runId === run.id);
  return (
    <View style={styles.stack}>
      <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        <View style={styles.panelHead}>
          <View style={styles.panelCopy}><Text style={[styles.kicker, { color: theme.colors.muted }]}>{run.goalId} · attempt {run.attempt}</Text><Text style={[styles.panelTitle, { color: theme.colors.text }]}>{run.currentStep}</Text></View>
          <StatusBadge status={run.status} theme={theme} />
        </View>
        <View style={styles.spineWrap}><StageSpine status={selectedGoal?.status ?? run.status} theme={theme} /></View>
        <View style={styles.kv}>
          <KV label="Worktree" value={run.worktreePath ?? "Not created"} theme={theme} />
          <KV label="Base SHA" value={run.baseSha ?? "Unknown"} theme={theme} />
          <KV label="Current HEAD" value={run.headSha ?? "Unknown"} theme={theme} />
          <KV label="Agents" value={run.agentIds.join(", ") || "None"} theme={theme} />
          <KV label="Started" value={formatTime(run.startedAt)} theme={theme} />
          <KV label="Finished" value={run.finishedAt ? formatTime(run.finishedAt) : "Running"} theme={theme} />
          {run.stopReason ? <KV label="Stop reason" value={run.stopReason} theme={theme} /> : null}
        </View>
        <View style={styles.actionRow}>
          {selectedGoal ? <Pressable accessibilityRole="button" onPress={() => onOpenGoal(selectedGoal.id)} style={styles.linkButton}><Text style={[styles.linkText, { color: theme.colors.accent }]}>Open goal</Text></Pressable> : null}
          {selectedGoal && !["merged", "canceled", "rejected"].includes(selectedGoal.status) ? <Pressable accessibilityRole="button" disabled={action.isPending} onPress={() => action.mutate({ goalId: selectedGoal.id, action: selectedGoal.status === "paused" ? "resume" : "pause" })} style={[styles.secondaryButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}><Text style={[styles.linkText, { color: theme.colors.text }]}>{selectedGoal.status === "paused" ? "Resume execution" : "Pause execution"}</Text></Pressable> : null}
        </View>
      </View>
      <SectionHeader title="Workflow" detail={`${run.plan.length} steps`} theme={theme} />
      <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        {run.plan.length === 0 ? <Text style={[styles.meta, { color: theme.colors.muted, padding: 16 }]}>No structured plan recorded.</Text> : null}
        {run.plan.map((step, index) => (
          <View key={step.id} style={[styles.step, { borderColor: theme.colors.border }]}>
            <View style={[styles.stepNode, { borderColor: theme.colors.border, backgroundColor: theme.colors.control }]}><Text style={[styles.meta, { color: theme.colors.muted }]}>{index + 1}</Text></View>
            <View style={styles.stepCopy}><Text style={[styles.rowTitle, { color: theme.colors.text }]}>{step.title}</Text><Text style={[styles.meta, { color: theme.colors.muted }]}>{step.outcome}</Text><Text style={[styles.meta, { color: theme.colors.muted }]}>Stop: {step.stopCondition}</Text></View>
          </View>
        ))}
      </View>
      <SectionHeader title="Run evidence" detail={`${evidence.length} records`} theme={theme} />
      <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}><GoalEvidence items={evidence} theme={theme} /></View>
    </View>
  );
}

export function EvidenceView({ data, theme, selectedGoalId }: SharedProps) {
  const items = data.evidence.filter((item) => !selectedGoalId || item.goalId === selectedGoalId);
  const passed = items.filter((item) => item.status === "passed").length;
  const failed = items.filter((item) => item.status === "failed").length;
  const notRun = items.filter((item) => item.status === "not_run").length;
  const blocked = items.some((item) => item.required && item.status !== "passed");
  return (
    <View style={styles.stack}>
      <View style={styles.statsRow}>
        <Stat label="Passed" value={passed} color={theme.colors.success} theme={theme} />
        <Stat label="Failed" value={failed} color={theme.colors.danger} theme={theme} />
        <Stat label="Not run" value={notRun} color={theme.colors.warning} theme={theme} />
        <Stat label="Required" value={items.filter((item) => item.required).length} color={theme.colors.muted} theme={theme} />
      </View>
      {blocked ? <View style={[styles.banner, { borderColor: theme.colors.warning, backgroundColor: withAlpha(theme.colors.warning, 0.1) }]}><Icon name="CircleAlert" size={18} color={theme.colors.warning} /><Text style={[styles.body, { color: theme.colors.text }]}>Merge is blocked. A required check failed or was not run.</Text></View> : null}
      <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        <View style={styles.panelHead}><Text style={[styles.panelTitle, { color: theme.colors.text }]}>Acceptance evidence</Text><Text style={[styles.meta, { color: theme.colors.muted }]}>{items.length} records</Text></View>
        <GoalEvidence items={items} theme={theme} />
      </View>
    </View>
  );
}

export function LearningView({ data, theme }: SharedProps) {
  const rsiGoals = data.goals.filter((goal) => goal.kind === "rsi").slice(0, 5);
  return (
    <View style={[styles.split, { flexDirection: theme ? "column" : "column" }]}>
      <View style={styles.stack}>
        <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
          <View style={styles.panelHead}><View style={styles.panelCopy}><Text style={[styles.kicker, { color: theme.colors.muted }]}>Recursive self-improvement</Text><Text style={[styles.panelTitle, { color: theme.colors.text }]}>RSI loop</Text></View><StatusBadge status={data.rsiState.lastStatus ?? "idle"} theme={theme} /></View>
          <View style={styles.panelBody}>
            <Text style={[styles.rowTitle, { color: theme.colors.text }]}>{data.rsiState.nextScanAt ? `Next scan ${formatTime(data.rsiState.nextScanAt)}` : "No scan scheduled"}</Text>
            <Text style={[styles.meta, { color: theme.colors.muted }]}>The next scan starts after the cooldown. No-action and failures back off instead of looping.</Text>
            {data.rsiState.lastMergedAt ? <Text style={[styles.meta, { color: theme.colors.muted }]}>Last merged {formatTime(data.rsiState.lastMergedAt)}</Text> : null}
          </View>
        </View>
        <SectionHeader title="RSI history" detail={`${rsiGoals.length} recent goals`} theme={theme} />
        <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
          {rsiGoals.length === 0 ? <Text style={[styles.meta, { color: theme.colors.muted, padding: 16 }]}>No RSI goals yet.</Text> : null}
          {rsiGoals.map((goal) => <View key={goal.id} style={[styles.row, { borderColor: theme.colors.border }]}><Text style={[styles.rowTitle, { color: theme.colors.text }]}>{goal.title}</Text><View style={styles.indexMeta}><StatusBadge status={goal.status} theme={theme} /><Text style={[styles.meta, { color: theme.colors.muted }]}>{goal.mergedAt ? formatTime(goal.mergedAt) : goal.createdAt ? formatTime(goal.createdAt) : ""}</Text></View></View>)}
        </View>
      </View>
      <View style={styles.stack}>
        <SectionHeader title="Nightly reports" detail={`${data.nightlyReports.length} reports`} theme={theme} />
        {data.nightlyReports.length === 0 ? <EmptyState title="No nightly reports" detail="The nightly runner will summarize events, evidence, and lessons." theme={theme} /> : null}
        {data.nightlyReports.slice(0, 3).map((report) => (
          <View key={report.id} style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <View style={styles.panelBody}><Text style={[styles.kicker, { color: theme.colors.muted }]}>{report.dateKey}</Text><Text style={[styles.panelTitle, { color: theme.colors.text }]}>{report.summary}</Text>{report.dream ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{report.dream}</Text> : null}{report.doneRight.map((item) => <Text key={item} style={[styles.meta, { color: theme.colors.success }]}>Done right: {item}</Text>)}</View>
          </View>
        ))}
        <SectionHeader title="Lessons" detail={`${data.lessons.length} records`} theme={theme} />
        {data.lessons.length === 0 ? <EmptyState title="No lessons yet" detail="Repeated corrections become lesson candidates after nightly review." theme={theme} /> : null}
        {data.lessons.slice(0, 6).map((lesson) => (
          <View key={lesson.id} style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <View style={styles.panelBody}><Text style={[styles.rowTitle, { color: theme.colors.text }]}>{lesson.rule}</Text><Text style={[styles.meta, { color: theme.colors.muted }]}>{lesson.status} · seen {new Set(lesson.seenDates).size}×</Text>{lesson.reason ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{lesson.reason}</Text> : null}</View>
          </View>
        ))}
      </View>
    </View>
  );
}

function KV({ label, value, theme }: { label: string; value: string; theme: GoalAgentTheme }) {
  return <View style={styles.kvRow}><Text style={[styles.meta, { color: theme.colors.muted }]}>{label}</Text><Text style={[styles.kvValue, { color: theme.colors.text }]}>{value}</Text></View>;
}

function Stat({ label, value, color, theme }: { label: string; value: number; color: string; theme: GoalAgentTheme }) {
  return <View style={[styles.stat, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}><Text style={[styles.statValue, { color }]}>{value}</Text><Text style={[styles.meta, { color: theme.colors.muted }]}>{label}</Text></View>;
}

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function withAlpha(hex: string, alpha: number): string {
  const normalized = hex.replace("#", "");
  if (normalized.length !== 6) return hex;
  return `rgba(${Number.parseInt(normalized.slice(0, 2), 16)}, ${Number.parseInt(normalized.slice(2, 4), 16)}, ${Number.parseInt(normalized.slice(4, 6), 16)}, ${alpha})`;
}

const styles = StyleSheet.create({
  stack: { gap: 20 },
  split: { gap: 20, alignItems: "flex-start" },
  index: { width: 280, borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 8 },
  indexTitle: { fontSize: 16, fontWeight: "600", padding: 12 },
  indexItem: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 12, gap: 8, marginBottom: 4 },
  indexMeta: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  workspaceHost: { flex: 1, width: "100%" },
  panel: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, overflow: "hidden" },
  panelHead: { padding: 20, flexDirection: "row", alignItems: "flex-start", gap: 12 },
  panelCopy: { flex: 1, gap: 6 },
  panelTitle: { fontSize: 18, fontWeight: "600", lineHeight: 24 },
  panelBody: { padding: 20, paddingTop: 0, gap: 8 },
  kicker: { fontSize: 12 },
  meta: { fontSize: 12, lineHeight: 18 },
  body: { fontSize: 13, lineHeight: 20 },
  rowTitle: { fontSize: 14, fontWeight: "600", lineHeight: 20 },
  spineWrap: { paddingHorizontal: 20, paddingBottom: 20 },
  kv: { paddingHorizontal: 20, paddingBottom: 20 },
  kvRow: { flexDirection: "row", gap: 16, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  kvValue: { flex: 1, fontSize: 12, lineHeight: 18 },
  actionRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 20, paddingBottom: 16, flexWrap: "wrap" },
  linkButton: { minHeight: 44, justifyContent: "center", paddingHorizontal: 4 },
  secondaryButton: { minHeight: 44, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, alignItems: "center", justifyContent: "center" },
  linkText: { fontSize: 13, fontWeight: "600" },
  step: { flexDirection: "row", gap: 12, padding: 16, borderTopWidth: StyleSheet.hairlineWidth },
  stepNode: { width: 28, height: 28, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  stepCopy: { flex: 1, gap: 4 },
  statsRow: { flexDirection: "row", gap: 12, flexWrap: "wrap" },
  stat: { minWidth: 120, flex: 1, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 16, gap: 4 },
  statValue: { fontSize: 28, fontWeight: "600" },
  banner: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 16, flexDirection: "row", gap: 10, alignItems: "flex-start" },
  row: { padding: 16, borderBottomWidth: StyleSheet.hairlineWidth, gap: 6 },
});
