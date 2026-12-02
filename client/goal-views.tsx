import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";

import type { GoalSnapshot } from "../shared/snapshot";
import { goalActionRpc } from "../shared/rpc";
import { EmptyState, SectionHeader, StageSpine, StatusBadge } from "./components";
import { GoalEvidence } from "./goal-composer";
import { GoalWorkspace } from "./goal-workspace";
import { executionStepLabel, formatEvidenceStatus, selectCurrentGoal } from "./goal-view";
import { formatDateTime, useMessages } from "./messages";
import { formatRsiStatus } from "./rsi-view";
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
  const { t } = useMessages();
  const selected = data.goals.find((goal) => goal.id === selectedGoalId) ?? data.goals[0];
  if (!selected) return <EmptyState title={t("overview.noGoalsYet")} detail={t("goals.noGoalsDescription")} theme={theme} />;
  return (
    <View style={[styles.split, { flexDirection: compact ? "column" : "row" }]}>
      <View style={[styles.index, { width: compact ? "100%" : 280, borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        <Text style={[styles.indexTitle, { color: theme.colors.text }]}>{t("goals.allGoals")}</Text>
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
  const { t, locale } = useMessages();
  const actionRpc = useRpc(goalActionRpc);
  const client = useQueryClient();
  const toast = useToast();
  const action = useMutation({
    // Scoped to the Goal's owning Workspace; unowned legacy Goals are rejected server-side.
    mutationFn: (input: { goalId: string; action: "pause" | "resume" }) => {
      const owner = data.goals.find((goal) => goal.id === input.goalId)?.workspaceId;
      return owner ? actionRpc({ ...input, workspaceId: owner }) : Promise.reject(new Error(t("goals.noWorkspaceOwner")));
    },
    onSuccess: () => { onChanged(); void client.invalidateQueries({ queryKey: ["goal-agent"] }); toast.show(t("goals.executionUpdated"), { variant: "success" }); },
    onError: (error) => toast.error(String(error)),
  });
  const selectedGoal = data.goals.find((goal) => goal.id === selectedGoalId) ?? selectCurrentGoal(data.goals);
  const runs = [...data.executions].filter((run) => !selectedGoal || run.goalId === selectedGoal.id).sort((a, b) => b.attempt - a.attempt);
  const run = runs[0];
  if (!run) return <EmptyState title={t("overview.noExecution")} detail={t("overview.executionDetail")} theme={theme} />;
  const evidence = data.evidence.filter((item) => item.runId === run.id);
  return (
    <View style={styles.stack}>
      <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        <View style={styles.panelHead}>
          <View style={styles.panelCopy}><Text style={[styles.kicker, { color: theme.colors.muted }]}>{run.goalId} · {t("overview.attempt", { attempt: run.attempt })}</Text><Text style={[styles.panelTitle, { color: theme.colors.text }]}>{executionStepLabel(run.currentStep, t)}</Text></View>
          <StatusBadge status={run.status} theme={theme} />
        </View>
        <View style={styles.spineWrap}><StageSpine status={selectedGoal?.status ?? run.status} theme={theme} /></View>
        <View style={styles.kv}>
          <KV label={t("goals.worktree")} value={run.worktreePath ?? t("goals.notCreated")} theme={theme} />
          <KV label={t("goals.baseSha")} value={run.baseSha ?? t("goals.unknown")} theme={theme} />
          <KV label={t("goals.currentHead")} value={run.headSha ?? t("goals.unknown")} theme={theme} />
          <KV label={t("goals.agents")} value={run.agentIds.join(", ") || t("goals.none")} theme={theme} />
          <KV label={t("goals.started")} value={formatDateTime(run.startedAt, locale)} theme={theme} />
          <KV label={t("goals.finished")} value={run.finishedAt ? formatDateTime(run.finishedAt, locale) : t("status.running")} theme={theme} />
          {run.stopReason ? <KV label={t("goals.stopReason")} value={run.stopReason} theme={theme} /> : null}
        </View>
        <View style={styles.actionRow}>
          {selectedGoal ? <Pressable accessibilityRole="button" onPress={() => onOpenGoal(selectedGoal.id)} style={styles.linkButton}><Text style={[styles.linkText, { color: theme.colors.accent }]}>{t("overview.openGoal")}</Text></Pressable> : null}
          {selectedGoal && !["merged", "canceled", "rejected"].includes(selectedGoal.status) ? <Pressable accessibilityRole="button" disabled={action.isPending} onPress={() => action.mutate({ goalId: selectedGoal.id, action: selectedGoal.status === "paused" ? "resume" : "pause" })} style={[styles.secondaryButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}><Text style={[styles.linkText, { color: theme.colors.text }]}>{t(selectedGoal.status === "paused" ? "goals.resumeExecution" : "goals.pauseExecution")}</Text></Pressable> : null}
        </View>
      </View>
      <SectionHeader title={t("goals.workflow")} detail={t("goals.stepCount", { count: run.plan.length })} theme={theme} />
      <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        {run.plan.length === 0 ? <Text style={[styles.meta, { color: theme.colors.muted, padding: 16 }]}>{t("goals.noPlan")}</Text> : null}
        {run.plan.map((step, index) => (
          <View key={step.id} style={[styles.step, { borderColor: theme.colors.border }]}>
            <View style={[styles.stepNode, { borderColor: theme.colors.border, backgroundColor: theme.colors.control }]}><Text style={[styles.meta, { color: theme.colors.muted }]}>{index + 1}</Text></View>
            <View style={styles.stepCopy}><Text style={[styles.rowTitle, { color: theme.colors.text }]}>{step.title}</Text><Text style={[styles.meta, { color: theme.colors.muted }]}>{step.outcome}</Text><Text style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.stopCondition", { condition: step.stopCondition })}</Text></View>
          </View>
        ))}
      </View>
      <SectionHeader title={t("goals.runEvidence")} detail={t("goals.recordCount", { count: evidence.length })} theme={theme} />
      <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}><GoalEvidence items={evidence} theme={theme} /></View>
    </View>
  );
}

export function EvidenceView({ data, theme, selectedGoalId }: SharedProps) {
  const { t } = useMessages();
  const items = data.evidence.filter((item) => !selectedGoalId || item.goalId === selectedGoalId);
  const passed = items.filter((item) => item.status === "passed").length;
  const failed = items.filter((item) => item.status === "failed").length;
  const notRun = items.filter((item) => item.status === "not_run").length;
  const blocked = items.some((item) => item.required && item.status !== "passed");
  return (
    <View style={styles.stack}>
      <View style={styles.statsRow}>
        <Stat label={formatEvidenceStatus("passed", t)} value={passed} color={theme.colors.success} theme={theme} />
        <Stat label={formatEvidenceStatus("failed", t)} value={failed} color={theme.colors.danger} theme={theme} />
        <Stat label={formatEvidenceStatus("not_run", t)} value={notRun} color={theme.colors.warning} theme={theme} />
        <Stat label={t("goals.required")} value={items.filter((item) => item.required).length} color={theme.colors.muted} theme={theme} />
      </View>
      {blocked ? <View style={[styles.banner, { borderColor: theme.colors.warning, backgroundColor: withAlpha(theme.colors.warning, 0.1) }]}><Icon name="CircleAlert" size={18} color={theme.colors.warning} /><Text style={[styles.body, { color: theme.colors.text }]}>{t("goals.mergeBlocked")}</Text></View> : null}
      <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        <View style={styles.panelHead}><Text style={[styles.panelTitle, { color: theme.colors.text }]}>{t("goals.acceptanceEvidence")}</Text><Text style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.recordCount", { count: items.length })}</Text></View>
        <GoalEvidence items={items} theme={theme} />
      </View>
    </View>
  );
}

export function LearningView({ data, theme }: SharedProps) {
  const { t, locale } = useMessages();
  const rsiGoals = data.goals.filter((goal) => goal.kind === "rsi").slice(0, 5);
  const rsiStatus = data.rsiState.lastStatus ?? "idle";
  return (
    <View style={[styles.split, { flexDirection: theme ? "column" : "column" }]}>
      <View style={styles.stack}>
        <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
          <View style={styles.panelHead}><View style={styles.panelCopy}><Text style={[styles.kicker, { color: theme.colors.muted }]}>{t("goals.recursiveSelfImprovement")}</Text><Text style={[styles.panelTitle, { color: theme.colors.text }]}>{t("overview.rsiLoop")}</Text></View><StatusBadge status={rsiStatus} label={formatRsiStatus(rsiStatus, t)} theme={theme} /></View>
          <View style={styles.panelBody}>
            <Text style={[styles.rowTitle, { color: theme.colors.text }]}>{data.rsiState.nextScanAt ? t("overview.nextScan", { time: formatDateTime(data.rsiState.nextScanAt, locale) }) : t("overview.noScan")}</Text>
            <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("overview.rsiLoopDetail")}</Text>
            {data.rsiState.lastMergedAt ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.lastMerged", { time: formatDateTime(data.rsiState.lastMergedAt, locale) })}</Text> : null}
          </View>
        </View>
        <SectionHeader title={t("goals.rsiHistory")} detail={t("goals.recentGoalCount", { count: rsiGoals.length })} theme={theme} />
        <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
          {rsiGoals.length === 0 ? <Text style={[styles.meta, { color: theme.colors.muted, padding: 16 }]}>{t("goals.noRsiGoals")}</Text> : null}
          {rsiGoals.map((goal) => {
            const displayedAt = goal.mergedAt || goal.createdAt;
            return <View key={goal.id} style={[styles.row, { borderColor: theme.colors.border }]}><Text style={[styles.rowTitle, { color: theme.colors.text }]}>{goal.title}</Text><View style={styles.indexMeta}><StatusBadge status={goal.status} theme={theme} /><Text style={[styles.meta, { color: theme.colors.muted }]}>{displayedAt ? formatDateTime(displayedAt, locale) : ""}</Text></View></View>;
          })}
        </View>
      </View>
      <View style={styles.stack}>
        <SectionHeader title={t("goals.nightlyReports")} detail={t("goals.reportCount", { count: data.nightlyReports.length })} theme={theme} />
        {data.nightlyReports.length === 0 ? <EmptyState title={t("goals.noNightlyReports")} detail={t("goals.nightlyReportsDescription")} theme={theme} /> : null}
        {data.nightlyReports.slice(0, 3).map((report) => (
          <View key={report.id} style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <View style={styles.panelBody}><Text style={[styles.kicker, { color: theme.colors.muted }]}>{formatReportDate(report.dateKey, locale)}</Text><Text style={[styles.panelTitle, { color: theme.colors.text }]}>{report.summary}</Text>{report.dream ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{report.dream}</Text> : null}{report.doneRight.map((item) => <Text key={item} style={[styles.meta, { color: theme.colors.success }]}>{t("goals.doneRight", { text: item })}</Text>)}</View>
          </View>
        ))}
        <SectionHeader title={t("goals.lessons")} detail={t("goals.recordCount", { count: data.lessons.length })} theme={theme} />
        {data.lessons.length === 0 ? <EmptyState title={t("goals.noLessons")} detail={t("goals.lessonsDescription")} theme={theme} /> : null}
        {data.lessons.slice(0, 6).map((lesson) => (
          <View key={lesson.id} style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <View style={styles.panelBody}><Text style={[styles.rowTitle, { color: theme.colors.text }]}>{lesson.rule}</Text><Text style={[styles.meta, { color: theme.colors.muted }]}>{t("overview.lessonSeen", { status: t(`overview.lesson.${lesson.status}`), count: new Set(lesson.seenDates).size })}</Text>{lesson.reason ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{lesson.reason}</Text> : null}</View>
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

function formatReportDate(value: string, locale: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return value;
  return date.toLocaleDateString(locale, { timeZone: "UTC" });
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
