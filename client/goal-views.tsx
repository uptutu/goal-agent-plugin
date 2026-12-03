import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useEffect, useState } from "react";

import type { GoalSnapshot } from "../shared/snapshot";
import type { GoalSpec } from "../shared/model";
import { shortGoalId } from "../shared/goal-title";
import { goalActionRpc } from "../shared/rpc";
import { canOrganizeGoal, goalBucket } from "../shared/goal-organization";
import { EmptyState, SectionHeader, StatusBadge } from "./components";
import { GoalEvidence } from "./goal-composer";
import { GoalWorkspace } from "./goal-workspace";
import { executionStepLabel, formatEvidenceStatus, getGoalStatusMeta, selectCurrentGoal } from "./goal-view";
import { formatDateTime, useMessages } from "./messages";
import { formatRsiStatus } from "./rsi-view";
import type { GoalAgentTheme } from "./theme";
import { filterGoals, goalsInBucket, type GoalListBucket } from "./goal-list";
import { GoalOrganizationControls } from "./goal-organization-controls";
import { goalAttemptEvidence } from "./goal-attempt-evidence";
import { GoalRecoveryControls } from "./goal-recovery-controls";

type ViewId = "overview" | "goals" | "execution" | "evidence" | "learning" | "settings";

type SharedProps = {
  data: GoalSnapshot;
  theme: GoalAgentTheme;
  mode: "wide" | "tablet" | "compact" | "mobile";
  selectedGoalId: string | null;
  onSelectGoal: (goalId: string) => void;
  onChanged: () => void;
};

/**
 * The goal workbench.
 *
 * The prototype splits the page into a goal index and a goal detail panel, side by side, and the
 * detail panel carries a confirmed-contract banner above the specification grid. Both halves are
 * preserved here: the index keeps every Goal of the Project, and the detail panel keeps the
 * specification, the clarification conversation, and the progress/audit trail.
 */
export function GoalsView({ data, theme, mode, selectedGoalId, onSelectGoal, onChanged }: SharedProps) {
  const { t } = useMessages();
  const [bucket, setBucket] = useState<GoalListBucket>(() => {
    const selectedGoal = data.goals.find((goal) => goal.id === selectedGoalId);
    return selectedGoal ? goalBucket(selectedGoal) : "current";
  });
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const actionRpc = useRpc(goalActionRpc);
  const client = useQueryClient();
  const toast = useToast();
  const styles = createStyles(theme, mode);
  const singleColumn = mode === "compact" || mode === "mobile";
  const bucketGoals = goalsInBucket(data.goals, bucket);
  const statuses = [...new Set(bucketGoals.map((goal) => goal.status))].sort();
  const filteredGoals = filterGoals(bucketGoals, search, status);
  const selected = filteredGoals.find((goal) => goal.id === selectedGoalId) ?? filteredGoals[0];
  useEffect(() => {
    if (selected && selected.id !== selectedGoalId) onSelectGoal(selected.id);
  }, [onSelectGoal, selected?.id, selectedGoalId]);
  const selectedForBulk = bucketGoals.filter((goal) => selectedIds.includes(goal.id));
  const bulkActions = (["archive", "trash"] as const).filter((action) => selectedForBulk.length > 0 && selectedForBulk.every((goal) => canOrganizeGoal(goal, action)));
  const bulk = useMutation({
    mutationFn: async (action: "archive" | "trash") => {
      await Promise.all(selectedForBulk.map((goal) => {
        if (!canOrganizeGoal(goal, action)) return Promise.reject(new Error(t("goals.actionUnavailable")));
        return goal.workspaceId
          ? actionRpc({ workspaceId: goal.workspaceId, goalId: goal.id, action })
          : Promise.reject(new Error(t("goals.noProjectOwner")));
      }));
    },
    onSuccess: (_result, action) => {
      setSelectedIds([]);
      toast.show(t(action === "archive" ? "goals.archived" : "goals.trashed"), { variant: "success" });
    },
    onError: (error) => toast.error(String(error)),
    onSettled: () => {
      onChanged();
      void client.invalidateQueries({ queryKey: ["goal-agent"] });
    },
  });
  const bucketTabs = [
    { id: "current" as const, label: "goals.currentGoals" as const },
    { id: "history" as const, label: "goals.historyGoals" as const },
    { id: "trash" as const, label: "goals.trashGoals" as const },
  ];
  return (
    <View style={styles.page}>
      <PageHead title={t("pages.goals.title")} description={t("pages.goals.description")} theme={theme} styles={styles} />
      <View nativeID="goal-agent-workspace-grid" style={[styles.workspaceGrid, { flexDirection: singleColumn ? "column" : "row" }]}>
        <View nativeID="goal-agent-goal-index" style={[styles.index, singleColumn ? styles.fullWidth : styles.workspaceIndexColumn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
          <View style={styles.indexHead}>
            <Text style={[styles.panelTitle, { color: theme.colors.text }]}>{t("pages.goals.allGoals")}</Text>
            <View style={styles.spacer} />
            <Text style={[styles.meta, { color: theme.colors.muted }]}>{filteredGoals.length}</Text>
          </View>
          <View style={styles.bucketTabs} accessibilityRole="tablist">
            {bucketTabs.map((item) => (
              <Pressable key={item.id} accessibilityRole="tab" accessibilityState={{ selected: bucket === item.id }} onPress={() => { setBucket(item.id); setStatus("all"); setSelectedIds([]); }} style={[styles.bucketTab, { borderColor: bucket === item.id ? theme.colors.accent : theme.colors.border, backgroundColor: bucket === item.id ? theme.colors.control : "transparent" }]}>
                <Text style={[styles.meta, { color: bucket === item.id ? theme.colors.text : theme.colors.muted }]}>{t(item.label)} · {goalsInBucket(data.goals, item.id).length}</Text>
              </Pressable>
            ))}
          </View>
          <TextInput value={search} onChangeText={setSearch} placeholder={t("goals.searchGoals")} placeholderTextColor={theme.colors.muted} accessibilityLabel={t("goals.searchGoals")} style={[styles.goalSearch, { color: theme.colors.text, borderColor: theme.colors.border, backgroundColor: theme.colors.control }]} />
          <View style={styles.filterRow} accessibilityLabel={t("goals.filterByStatus")}>
            <Pressable accessibilityRole="button" accessibilityState={{ selected: status === "all" }} onPress={() => setStatus("all")} style={[styles.filterChip, { borderColor: status === "all" ? theme.colors.accent : theme.colors.border }]}><Text style={[styles.meta, { color: theme.colors.text }]}>{t("goals.allStatuses")}</Text></Pressable>
            {statuses.map((item) => <Pressable key={item} accessibilityRole="button" accessibilityState={{ selected: status === item }} onPress={() => setStatus(item)} style={[styles.filterChip, { borderColor: status === item ? theme.colors.accent : theme.colors.border }]}><Text style={[styles.meta, { color: theme.colors.text }]}>{getGoalStatusMeta(item, t).label}</Text></Pressable>)}
          </View>
          {selectedIds.length > 0 ? (
            <View style={styles.bulkActions}>
              <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.selectedCount", { count: selectedForBulk.length })}</Text>
              {bulkActions.map((action) => <Pressable key={action} accessibilityRole="button" disabled={bulk.isPending} onPress={() => bulk.mutate(action)}><Text style={{ color: action === "trash" ? theme.colors.danger : theme.colors.accent }}>{t(action === "archive" ? "goals.archiveSelected" : "goals.trashSelected")}</Text></Pressable>)}
              <Pressable accessibilityRole="button" onPress={() => setSelectedIds([])}><Text style={{ color: theme.colors.muted }}>{t("goals.clearSelection")}</Text></Pressable>
            </View>
          ) : null}
          {filteredGoals.length === 0 ? <Text style={[styles.emptyLine, { color: theme.colors.muted }]}>{t(bucket === "current" && data.goals.length === 0 ? "goals.noCurrentGoals" : "goals.noGoalsInView")}</Text> : null}
          {filteredGoals.map((goal) => {
            const status = getGoalStatusMeta(goal.status, t);
            return (
            <View key={goal.id} style={[styles.indexItem, { backgroundColor: goal.id === selected?.id ? theme.colors.control : "transparent", borderColor: goal.id === selected?.id ? theme.colors.border : "transparent" }]}>
              <View style={styles.goalIndexRow}>
                <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: selectedIds.includes(goal.id) }} accessibilityLabel={t("goals.selectGoal", { title: goal.title })} onPress={() => setSelectedIds((ids) => ids.includes(goal.id) ? ids.filter((id) => id !== goal.id) : [...ids, goal.id])} style={[styles.selectGoalButton, { borderColor: selectedIds.includes(goal.id) ? theme.colors.accent : theme.colors.border, backgroundColor: selectedIds.includes(goal.id) ? theme.colors.accent : "transparent" }]}>
                  {selectedIds.includes(goal.id) ? <Icon name="Check" size={13} color={theme.colors.onAccent} /> : null}
                </Pressable>
                <Pressable accessibilityRole="button" accessibilityState={{ selected: goal.id === selected?.id }} onPress={() => onSelectGoal(goal.id)} style={styles.goalIndexCopy}>
                  <Text numberOfLines={2} style={[styles.indexTitle, { color: theme.colors.text }]}>{goal.title}</Text>
                  <View style={styles.indexMeta}>
                    <View style={[styles.dot, { backgroundColor: theme.colors[status.tone === "neutral" ? "muted" : status.tone] }]} />
                    <Text style={[styles.meta, { color: theme.colors.muted }]}>{status.label} · r{goal.specRevision}</Text>
                  </View>
                </Pressable>
              </View>
              <GoalOrganizationControls goal={goal} theme={theme} onChanged={onChanged} compact />
            </View>
            );
          })}
        </View>
        {selected ? (
          <View nativeID="goal-agent-goal-detail" style={[styles.detailHost, singleColumn ? styles.fullWidth : styles.workspaceDetailColumn]}>
            <GoalWorkspace key={selected.id} goal={selected} executions={data.executions} evidence={data.evidence} events={data.events} onChanged={onChanged} onRefresh={onChanged} theme={theme} mode={mode} cwd={data.project?.directory} />
          </View>
        ) : null}
      </View>
    </View>
  );
}

/**
 * The execution floor.
 *
 * The prototype splits the page into the workflow on the left and the run context plus the
 * boundary conditions on the right. The workflow steps come from the run's own plan, so a run
 * without a plan shows an explicit empty state rather than the prototype's example rows.
 */
export function ExecutionView({ data, theme, mode, selectedGoalId, onOpenGoal, onOpenView, onChanged }: SharedProps & { onOpenGoal: (goalId: string) => void; onOpenView: (view: ViewId) => void }) {
  const { t, locale } = useMessages();
  const styles = createStyles(theme, mode);
  const singleColumn = mode === "compact" || mode === "mobile";
  const selectedGoal = data.goals.find((goal) => goal.id === selectedGoalId);
  const runs = selectedGoal
    ? [...data.executions].filter((run) => run.goalId === selectedGoal.id).sort((a, b) => b.attempt - a.attempt)
    : [];
  const run = runs[0];

  if (!selectedGoal || !run) {
    const missingGoal = !selectedGoal;
    return (
      <View style={styles.page}>
        <PageHead
          title={t("pages.execution.title")}
          description={t("pages.execution.description")}
          theme={theme}
          styles={styles}
          actions={missingGoal ? (
            <Pressable accessibilityRole="button" onPress={() => onOpenView("goals")} style={[styles.ghostButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
              <Text style={styles.ghostButtonText}>{t("pages.execution.backToGoals")}</Text>
            </Pressable>
          ) : null}
        />
        <EmptyState
          title={t(missingGoal ? "pages.execution.selectGoal" : "pages.execution.noRun")}
          detail={t(missingGoal ? "pages.execution.selectGoalDetail" : "pages.execution.noRunDetail")}
          theme={theme}
        />
      </View>
    );
  }
  const evidence = data.evidence.filter((item) => item.runId === run.id);
  const spec = (selectedGoal?.spec ?? selectedGoal?.pendingSpec) as GoalSpec | undefined;
  return (
    <View style={styles.page}>
      <PageHead
        title={t("pages.execution.title")}
        description={t("pages.execution.description")}
        theme={theme}
        styles={styles}
        actions={(
          <>
            <Pressable accessibilityRole="button" onPress={() => onOpenView("goals")} style={[styles.ghostButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
              <Text style={styles.ghostButtonText}>{t("pages.execution.backToGoals")}</Text>
            </Pressable>
          </>
        )}
      />
      <View nativeID="goal-agent-execution-grid" style={[styles.executionGrid, { flexDirection: singleColumn ? "column" : "row" }]}>
        <View nativeID="goal-agent-execution-main" style={[styles.stack, singleColumn ? styles.fullWidth : styles.executionMainColumn]}>
          <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <View style={styles.panelHead}>
              <Text style={[styles.panelTitle, { color: theme.colors.text }]}>{t("pages.execution.workflow")}</Text>
              <Text style={[styles.badge, { color: theme.colors.accent }]}>{t("overview.attempt", { attempt: run.attempt })}</Text>
              <View style={styles.spacer} />
              {run.headSha ? <Text style={[styles.sha, { color: theme.colors.muted }]}>{run.headSha.slice(0, 7)}</Text> : null}
            </View>
            {selectedGoal ? <View style={styles.executionRecovery}><GoalRecoveryControls goal={selectedGoal} runs={runs} theme={theme} onChanged={onChanged} /></View> : null}
            {run.plan.length === 0 ? (
              <Text style={[styles.emptyLine, { color: theme.colors.muted }]}>{t("pages.execution.noPlan")}</Text>
            ) : run.plan.map((step, index) => (
              <View key={step.id} style={[styles.step, { borderColor: theme.colors.border }]}>
                <View style={[styles.stepNode, { borderColor: theme.colors.border }]}>
                  <Text style={[styles.meta, { color: theme.colors.muted }]}>{index + 1}</Text>
                </View>
                <View style={styles.stepCopy}>
                  <Text style={[styles.stepTitle, { color: theme.colors.text }]}>{step.title}</Text>
                  <Text style={styles.meta}>{step.outcome}</Text>
                  <Text style={styles.meta}>{t("goals.stopCondition", { condition: step.stopCondition })}</Text>
                </View>
                <Text style={[styles.meta, { color: theme.colors.muted }]}>{executionStepLabel(run.currentStep, t)}</Text>
              </View>
            ))}
          </View>
          <SectionHeader title={t("goals.runEvidence")} detail={t("goals.recordCount", { count: evidence.length })} theme={theme} />
          <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <GoalEvidence items={evidence} theme={theme} />
          </View>
        </View>
        <View nativeID="goal-agent-execution-side" style={[styles.stack, singleColumn ? styles.fullWidth : styles.executionSideColumn]}>
          <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <View style={styles.panelHead}>
              <Text style={[styles.panelTitle, { color: theme.colors.text }]}>{t("pages.execution.runContext")}</Text>
              <View style={styles.spacer} />
              <Text style={[styles.badge, { color: theme.colors.success }]}>{t("pages.execution.isolated")}</Text>
            </View>
            <View style={styles.panelBody}>
              <View style={styles.kv}>
                <KV label={t("goals.worktree")} value={run.worktreePath ?? t("goals.notCreated")} theme={theme} styles={styles} />
                <KV label={t("goals.baseSha")} value={run.baseSha ?? t("goals.unknown")} theme={theme} styles={styles} />
                <KV label={t("goals.currentHead")} value={run.headSha ?? t("goals.unknown")} theme={theme} styles={styles} />
                <KV label={t("goals.agents")} value={run.agentIds.join(", ") || t("goals.none")} theme={theme} styles={styles} />
                <KV label={t("goals.started")} value={formatDateTime(run.startedAt, locale)} theme={theme} styles={styles} />
                <KV label={t("goals.finished")} value={run.finishedAt ? formatDateTime(run.finishedAt, locale) : t("status.running")} theme={theme} styles={styles} />
                {run.stopReason ? <KV label={t("goals.stopReason")} value={run.stopReason} theme={theme} styles={styles} /> : null}
              </View>
            </View>
          </View>
          <View nativeID="goal-agent-execution-boundaries" style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <View style={styles.panelHead}>
              <Text style={[styles.panelTitle, { color: theme.colors.text }]}>{t("pages.execution.boundaries")}</Text>
            </View>
            <View style={styles.panelBody}>
              <View style={styles.safetyList}>
                {spec?.allowedPaths?.length ? (
                  <SafetyItem text={t("goals.allowedPaths")} detail={spec.allowedPaths.join(", ")} theme={theme} styles={styles} />
                ) : null}
                {spec?.forbiddenPaths?.length ? (
                  <SafetyItem text={t("goals.forbiddenPaths")} detail={spec.forbiddenPaths.join(", ")} theme={theme} styles={styles} />
                ) : null}
                {run.plan.length > 0 ? (
                  <SafetyItem text={t("goals.stopCondition", { condition: run.plan.map((step) => step.stopCondition).filter(Boolean).join(" · ") || "—" })} detail="" theme={theme} styles={styles} />
                ) : null}
                {selectedGoal ? (
                  <Pressable accessibilityRole="button" onPress={() => onOpenGoal(selectedGoal.id)} style={[styles.ghostButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
                    <Text style={styles.ghostButtonText}>{t("pages.goals.openGoal")}</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}

/**
 * The acceptance and evidence page.
 *
 * The prototype shows four summary numbers, a merge-blocked notice, and a four-column evidence
 * table (check, status, bound HEAD, note). Every value comes from the Project's real evidence
 * rows; a check that did not run keeps its reason visible.
 */
export function EvidenceView({ data, theme, mode, selectedGoalId, onSelectGoal, onOpenView }: SharedProps & { onOpenView: (view: ViewId) => void }) {
  const { t } = useMessages();
  const styles = createStyles(theme, mode);
  const goal = data.goals.find((item) => item.id === selectedGoalId) ?? selectCurrentGoal(data.goals);
  const attemptEvidence = goal ? goalAttemptEvidence(goal.id, data.executions, data.evidence) : null;
  const items = attemptEvidence?.current?.evidence ?? [];
  const passed = items.filter((item) => item.status === "passed").length;
  const failed = items.filter((item) => item.status === "failed").length;
  const notRun = items.filter((item) => item.status === "not_run").length;
  const required = items.filter((item) => item.required).length;
  const blocked = items.some((item) => item.required && item.status !== "passed");
  const summaryColumns = mode === "mobile" ? 1 : mode === "tablet" || mode === "compact" ? 2 : 4;
  return (
    <View style={styles.page}>
      <PageHead
        title={t("pages.evidence.title")}
        description={t("pages.evidence.description")}
        theme={theme}
        styles={styles}
        actions={(
          <Pressable accessibilityRole="button" onPress={() => { if (goal) onSelectGoal(goal.id); onOpenView("execution"); }} style={[styles.ghostButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <Text style={styles.ghostButtonText}>{t("pages.evidence.viewExecution")}</Text>
          </Pressable>
        )}
      />
      {goal && attemptEvidence?.current ? (
        <SectionHeader
          title={t("goals.currentAttempt", { attempt: attemptEvidence.current.run.attempt })}
          detail={goal.title}
          theme={theme}
        />
      ) : null}
      <View nativeID="goal-agent-evidence-summary" style={[styles.evidenceSummary, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        <Stat label={t("pages.evidence.passed")} value={passed} color={theme.colors.success} theme={theme} styles={styles} basis={summaryColumns} />
        <Stat label={t("pages.evidence.failed")} value={failed} color={theme.colors.danger} theme={theme} styles={styles} basis={summaryColumns} />
        <Stat label={t("pages.evidence.notRun")} value={notRun} color={theme.colors.warning} theme={theme} styles={styles} basis={summaryColumns} />
        <Stat label={t("pages.evidence.requiredChecks")} value={required} color={theme.colors.text} theme={theme} styles={styles} basis={summaryColumns} />
      </View>
      {blocked ? (
        <View style={[styles.gateNote, { borderColor: theme.colors.warning, backgroundColor: withAlpha(theme.colors.warning, 0.12) }]}>
          <View style={[styles.dot, { backgroundColor: theme.colors.warning, marginTop: 5 }]} />
          <Text style={[styles.gateNoteCopy, { color: theme.colors.text }]}>
            <Text style={{ fontWeight: "600", color: theme.colors.warning }}>{t("pages.evidence.mergedBlocked")}</Text>
            {` ${t("pages.evidence.mergedBlockedDetail")}`}
          </Text>
        </View>
      ) : null}
      <View nativeID="goal-agent-evidence-table" style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        <View style={styles.panelHead}>
          {/* The full id is the technical locator; a raw uuid in front of the title would cover
              the summary a person reads. */}
          <Text numberOfLines={1} style={[styles.panelTitle, { color: theme.colors.text, flex: 1 }]}>
            {goal
              ? `${shortGoalId(goal.id)} · ${goal.title}${attemptEvidence?.current ? ` · ${t("goals.currentAttempt", { attempt: attemptEvidence.current.run.attempt })}` : ""}`
              : t("pages.evidence.title")}
          </Text>
        </View>
        {items.length === 0 ? (
          <Text style={[styles.emptyLine, { color: theme.colors.muted }]}>{t("pages.evidence.noEvidence")}</Text>
        ) : (
          <>
            <View nativeID="goal-agent-evidence-header" style={[styles.evidenceRow, styles.evidenceHeader, styles.evidenceHeaderRow, { borderColor: theme.colors.border }]}>
              <Text nativeID="goal-agent-evidence-check-column" style={[styles.evidenceColumnCheck, styles.evidenceHeaderText, { color: theme.colors.muted }]}>{t("pages.evidence.check")}</Text>
              <Text nativeID="goal-agent-evidence-status-column" style={[styles.evidenceColumnStatus, styles.evidenceHeaderText, { color: theme.colors.muted }]}>{t("pages.evidence.status")}</Text>
              {mode !== "mobile" ? <Text nativeID="goal-agent-evidence-head-column" style={[styles.evidenceColumnHead, styles.evidenceHeaderText, { color: theme.colors.muted }]}>{t("pages.evidence.boundHead")}</Text> : null}
              <Text nativeID="goal-agent-evidence-note-column" style={[styles.evidenceColumnReason, styles.evidenceHeaderText, { color: theme.colors.muted }]}>{t("pages.evidence.note")}</Text>
            </View>
            {items.map((item) => (
          <View key={item.id} style={[styles.evidenceRow, { borderColor: theme.colors.border }]}>
            <View style={styles.evidenceColumnCheck}>
              <Text numberOfLines={2} style={[styles.evidenceName, { color: theme.colors.text }]}>{item.label}</Text>
              {item.command?.length ? <Text numberOfLines={1} style={styles.meta}>{item.command.join(" ")}</Text> : null}
            </View>
            <View style={styles.evidenceColumnStatus}>
              <StatusBadge status={item.status} label={formatEvidenceStatus(item.status, t)} theme={theme} />
            </View>
            {mode !== "mobile" ? <Text numberOfLines={1} style={[styles.evidenceColumnHead, styles.sha, { color: theme.colors.muted }]}>{item.observedSha?.slice(0, 7) ?? "—"}</Text> : null}
            <Text numberOfLines={2} style={[styles.evidenceColumnReason, styles.meta, { color: item.status === "not_run" ? theme.colors.warning : theme.colors.muted }]}>
              {item.reason ?? item.summary ?? "—"}
            </Text>
          </View>
            ))}
          </>
        )}
      </View>
      {attemptEvidence?.history.map(({ run, evidence: historicalItems }) => (
        <View key={run.id} nativeID={`goal-agent-evidence-history-${run.id}`} style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
          <View style={styles.panelHead}>
            <Text style={[styles.panelTitle, { color: theme.colors.text }]}>
              {t("goals.previousAttemptEvidence", { attempt: run.attempt })}
            </Text>
          </View>
          {historicalItems.length === 0
            ? <Text style={[styles.emptyLine, { color: theme.colors.muted }]}>{t("pages.evidence.noEvidence")}</Text>
            : <GoalEvidence items={historicalItems} theme={theme} />}
        </View>
      ))}
      {attemptEvidence?.unlinked.length ? (
        <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
          <View style={styles.panelHead}><Text style={[styles.panelTitle, { color: theme.colors.text }]}>{t("goals.unlinkedEvidence")}</Text></View>
          <GoalEvidence items={attemptEvidence.unlinked} theme={theme} />
        </View>
      ) : null}
    </View>
  );
}

/**
 * The RSI and learning page.
 *
 * The prototype puts the nightly report and the RSI history in the main column and the LESSONS
 * candidates plus the escalation rules in the side column. Every entry comes from the Project's
 * real records.
 */
export function LearningView({ data, theme, mode, onOpenView }: SharedProps & { onOpenView: (view: ViewId) => void }) {
  const { t, locale } = useMessages();
  const styles = createStyles(theme, mode);
  const singleColumn = mode === "compact" || mode === "mobile";
  const rsiGoals = data.goals.filter((goal) => goal.kind === "rsi");
  const rsiStatus = data.rsiState.lastStatus ?? "idle";
  const report = data.nightlyReports[0];
  return (
    <View style={styles.page}>
      <PageHead
        title={t("pages.learning.title")}
        description={t("pages.learning.description")}
        theme={theme}
        styles={styles}
        actions={(
          <Pressable accessibilityRole="button" onPress={() => onOpenView("settings")} style={[styles.ghostButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <Text style={styles.ghostButtonText}>{t("pages.learning.configure")}</Text>
          </Pressable>
        )}
      />
      <View nativeID="goal-agent-learning-grid" style={[styles.learningGrid, { flexDirection: singleColumn ? "column" : "row" }]}>
        <View nativeID="goal-agent-learning-main" style={[styles.stack, singleColumn ? styles.fullWidth : styles.learningMainColumn]}>
          <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            {report ? (
              <>
                <View style={[styles.reportHero, { borderColor: theme.colors.border }]}>
                  <Text style={[styles.reportDate, { color: theme.colors.muted }]}>{report.dateKey}</Text>
                  <Text style={[styles.reportTitle, { color: theme.colors.text }]}>{t("pages.learning.nightlyTitle")}</Text>
                  <Text style={[styles.reportSummary, { color: theme.colors.muted }]}>{report.summary}</Text>
                </View>
                {report.doneRight.length ? (
                  <View style={[styles.reportSection, { borderColor: theme.colors.border }]}>
                    <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t("pages.learning.doneRight")}</Text>
                    {report.doneRight.map((item) => <Text key={item} style={styles.meta}>· {item}</Text>)}
                  </View>
                ) : null}
                {report.dream ? (
                  <View style={[styles.reportSection, { borderColor: theme.colors.border }]}>
                    <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t("pages.learning.tomorrow")}</Text>
                    <Text style={styles.meta}>{report.dream}</Text>
                  </View>
                ) : null}
              </>
            ) : (
              <Text style={[styles.emptyLine, { color: theme.colors.muted }]}>{t("pages.learning.noReport")}</Text>
            )}
          </View>
          <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <View style={styles.panelHead}>
              <Text style={[styles.panelTitle, { color: theme.colors.text }]}>{t("goals.rsiHistory")}</Text>
              <View style={styles.spacer} />
              <StatusBadge status={rsiStatus} label={formatRsiStatus(rsiStatus, t)} theme={theme} />
            </View>
            {rsiGoals.length === 0 ? (
              <Text style={[styles.emptyLine, { color: theme.colors.muted }]}>{t("goals.noRsiGoals")}</Text>
            ) : rsiGoals.map((goal) => {
              const displayedAt = goal.mergedAt || goal.createdAt;
              return (
                <View key={goal.id} style={[styles.learningItem, { borderColor: theme.colors.border }]}>
                  <Text style={[styles.rowTitle, { color: theme.colors.text }]}>{goal.title}</Text>
                  <View style={styles.indexMeta}>
                    <StatusBadge status={goal.status} theme={theme} />
                    {displayedAt ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{formatDateTime(displayedAt, locale)}</Text> : null}
                  </View>
                </View>
              );
            })}
          </View>
        </View>
        <View nativeID="goal-agent-learning-side" style={[styles.stack, singleColumn ? styles.fullWidth : styles.learningSideColumn]}>
          <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <View style={styles.panelHead}>
              <Text style={[styles.panelTitle, { color: theme.colors.text }]}>{t("pages.learning.lessonsTitle")}</Text>
              <View style={styles.spacer} />
              <Text style={[styles.meta, { color: theme.colors.muted }]}>{data.lessons.length}</Text>
            </View>
            {data.lessons.length === 0 ? (
              <Text style={[styles.emptyLine, { color: theme.colors.muted }]}>{t("goals.noLessons")}</Text>
            ) : data.lessons.map((lesson) => {
              const seen = new Set(lesson.seenDates).size;
              return (
                <View key={lesson.id} style={[styles.learningItem, { borderColor: theme.colors.border }]}>
                  <Text style={[styles.rowTitle, { color: theme.colors.text }]}>{lesson.rule}</Text>
                  <View style={styles.indexMeta}>
                    <StatusBadge status={lesson.status === "promoted" ? "merged" : "draft"} label={t(`overview.lesson.${lesson.status}`)} theme={theme} />
                    <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("overview.lessonSeen", { status: "", count: seen }).replace(" · ", " ")}</Text>
                  </View>
                  <View style={styles.lessonProgress} accessibilityLabel={t("pages.learning.seenDays", { count: seen })}>
                    {[0, 1, 2].map((index) => (
                      <View key={index} style={[styles.lessonDay, { backgroundColor: index < Math.min(seen, 3) ? theme.colors.accent : theme.colors.border }]} />
                    ))}
                  </View>
                </View>
              );
            })}
          </View>
          <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <View style={styles.panelHead}>
              <Text style={[styles.panelTitle, { color: theme.colors.text }]}>{t("pages.learning.escalationRules")}</Text>
            </View>
            <View style={styles.panelBody}>
              <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("pages.learning.escalationDetail")}</Text>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}

/**
 * The page header the prototype uses on every page: a title, one explanatory sentence, and the
 * page's actions on the right.
 */
function PageHead({ title, description, theme, styles, actions }: {
  title: string;
  description: string;
  theme: GoalAgentTheme;
  styles: ReturnType<typeof createStyles>;
  actions?: React.ReactNode;
}) {
  return (
    <View style={styles.pageHead}>
      <View style={styles.pageCopy}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.subtitle}>{description}</Text>
      </View>
      {actions ? <View style={styles.headActions}>{actions}</View> : null}
    </View>
  );
}

function KV({ label, value, theme, styles }: { label: string; value: string; theme: GoalAgentTheme; styles: ReturnType<typeof createStyles> }) {
  return (
    <View style={styles.kvRow}>
      <Text style={[styles.meta, { color: theme.colors.muted }]}>{label}</Text>
      <Text numberOfLines={2} style={[styles.kvValue, { color: theme.colors.text }]}>{value}</Text>
    </View>
  );
}

function SafetyItem({ text, detail, theme, styles }: { text: string; detail: string; theme: GoalAgentTheme; styles: ReturnType<typeof createStyles> }) {
  return (
    <View style={styles.safetyItem}>
      <Icon name="Check" size={14} color={theme.colors.success} />
      <View style={styles.safetyCopy}>
        <Text style={[styles.meta, { color: theme.colors.text }]}>{text}</Text>
        {detail ? <Text numberOfLines={2} style={[styles.meta, { color: theme.colors.muted }]}>{detail}</Text> : null}
      </View>
    </View>
  );
}

function Stat({ label, value, color, theme, styles, basis }: {
  label: string;
  value: number;
  color: string;
  theme: GoalAgentTheme;
  styles: ReturnType<typeof createStyles>;
  basis: number;
}) {
  return (
    <View style={[styles.evidenceStat, { borderColor: theme.colors.border, flexBasis: `${100 / basis}%` }]}>
      <Text style={[styles.evidenceNumber, { color }]}>{value}</Text>
      <Text style={[styles.meta, { color: theme.colors.muted }]}>{label}</Text>
    </View>
  );
}

function withAlpha(hex: string, alpha: number): string {
  const normalized = hex.replace("#", "");
  if (normalized.length !== 6) return hex;
  return `rgba(${Number.parseInt(normalized.slice(0, 2), 16)}, ${Number.parseInt(normalized.slice(2, 4), 16)}, ${Number.parseInt(normalized.slice(4, 6), 16)}, ${alpha})`;
}

function createStyles(theme: GoalAgentTheme, mode: "wide" | "tablet" | "compact" | "mobile") {
  const mobile = mode === "mobile";
  return StyleSheet.create({
    page: { gap: 24 },
    pageHead: { flexDirection: mobile ? "column" : "row", alignItems: "flex-start", gap: 16 },
    pageHeadRow: { flexDirection: "row" },
    pageCopy: { flex: 1, gap: 8, minWidth: 0 },
    title: { color: theme.colors.text, fontSize: mobile ? 24 : 28, fontWeight: "600", lineHeight: 34 },
    subtitle: { color: theme.colors.muted, fontSize: 13, lineHeight: 21, maxWidth: 506 },
    headActions: { flexDirection: "row", gap: 8, alignItems: "center", flexWrap: "wrap" },
    ghostButton: { minHeight: 44, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, alignItems: "center", justifyContent: "center" },
    ghostButtonText: { color: theme.colors.text, fontSize: 13, fontWeight: "600" },
    stack: { gap: 20, minWidth: 0 },
    fullWidth: { width: "100%" },
    equalColumn: { flex: 1 },
    spacer: { flex: 1 },
    meta: { color: theme.colors.muted, fontSize: 12, lineHeight: 18 },
    panel: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, overflow: "hidden" },
    panelHead: { padding: 16, paddingBottom: 12, flexDirection: "row", alignItems: "center", gap: 8 },
    panelBody: { paddingHorizontal: 16, paddingBottom: 16, gap: 8 },
    panelTitle: { fontSize: 16, fontWeight: "600" },
    sectionTitle: { fontSize: 12, fontWeight: "600" },
    badge: { fontSize: 12, fontWeight: "600" },
    sha: { fontSize: 12 },
    emptyLine: { padding: 16, fontSize: 12, lineHeight: 18 },
    // Goal index (prototype `.workspace-grid`: a narrow index beside a wide detail).
    workspaceGrid: { gap: 20, alignItems: "flex-start" },
    workspaceIndexColumn: { flex: 0.69 },
    workspaceDetailColumn: { flex: 1.7 },
    index: { width: "100%", borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 8, gap: 4 },
    indexHead: { flexDirection: "row", alignItems: "center", gap: 8, padding: 8 },
    bucketTabs: { flexDirection: "row", flexWrap: "wrap", gap: 6, paddingHorizontal: 6, paddingVertical: 4 },
    bucketTab: { minHeight: 40, borderWidth: StyleSheet.hairlineWidth, borderRadius: 9, paddingHorizontal: 9, justifyContent: "center" },
    goalSearch: { minHeight: 42, borderWidth: StyleSheet.hairlineWidth, borderRadius: 9, paddingHorizontal: 10, marginHorizontal: 6 },
    filterRow: { flexDirection: "row", flexWrap: "wrap", gap: 6, paddingHorizontal: 6, paddingVertical: 4 },
    filterChip: { minHeight: 36, borderWidth: StyleSheet.hairlineWidth, borderRadius: 999, paddingHorizontal: 9, justifyContent: "center" },
    bulkActions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12, paddingHorizontal: 8, paddingVertical: 8 },
    indexItem: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, gap: 8 },
    goalIndexRow: { flexDirection: "row", alignItems: "center", gap: 8 },
    selectGoalButton: { width: 26, height: 26, borderWidth: 1, borderRadius: 6, alignItems: "center", justifyContent: "center" },
    goalIndexCopy: { flex: 1, minWidth: 0, gap: 4 },
    indexTitle: { fontSize: 12, fontWeight: "600", lineHeight: 17 },
    indexMeta: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
    detailHost: { flex: 1, minWidth: 0, width: "100%" },
    // Execution (prototype `.execution-grid`).
    executionGrid: { gap: 20, alignItems: "flex-start" },
    executionRecovery: { paddingHorizontal: 16, paddingBottom: 12 },
    executionMainColumn: { flex: 1.55 },
    executionSideColumn: { flex: 0.8 },
    step: { flexDirection: "row", gap: 11, padding: 16, borderTopWidth: StyleSheet.hairlineWidth, alignItems: "flex-start" },
    stepNode: { width: 24, height: 24, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
    stepCopy: { flex: 1, gap: 4, minWidth: 0 },
    stepTitle: { fontSize: 12, fontWeight: "600" },
    kv: { gap: 0 },
    kvRow: { flexDirection: "row", gap: 12, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border },
    kvValue: { flex: 1, fontSize: 12, lineHeight: 18 },
    safetyList: { gap: 11 },
    safetyItem: { flexDirection: "row", gap: 8, alignItems: "flex-start" },
    safetyCopy: { flex: 1, gap: 2, minWidth: 0 },
    // Evidence (prototype `.evidence-summary` and `.evidence-table`).
    evidenceSummary: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, overflow: "hidden", flexDirection: "row", flexWrap: "wrap" },
    evidenceStat: { padding: 16, borderRightWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth, gap: 4, flexGrow: 1 },
    evidenceNumber: { fontSize: 22, fontWeight: "600" },
    gateNote: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 11, padding: 15, flexDirection: "row", gap: 12, alignItems: "flex-start" },
    gateNoteCopy: { fontSize: 12, lineHeight: 20, flex: 1 },
    dot: { width: 7, height: 7, borderRadius: 4 },
    evidenceRow: { flexDirection: "row", paddingVertical: 16, paddingHorizontal: 0, borderTopWidth: StyleSheet.hairlineWidth, alignItems: "flex-start" },
    evidenceHeader: { paddingTop: 0, paddingBottom: 0, borderTopWidth: 0, borderBottomWidth: StyleSheet.hairlineWidth },
    evidenceHeaderText: { fontSize: 12, fontWeight: "500", paddingHorizontal: 16, paddingVertical: 12 },
    evidenceHeaderRow: { paddingVertical: 0 },
    evidenceColumnCheck: { flex: 1.92, minWidth: 0, gap: 4, paddingHorizontal: 14 },
    evidenceColumnStatus: { flex: 1.03, minWidth: 84, paddingHorizontal: 14 },
    evidenceColumnHead: { flex: 0.97, minWidth: 0, paddingHorizontal: 14 },
    evidenceColumnReason: { flex: 2.08, minWidth: 0, paddingHorizontal: 14 },
    evidenceName: { fontSize: 12, fontWeight: "600" },
    evidenceStatus: { minWidth: 84 },
    // Learning (prototype `.learning-grid`).
    learningGrid: { gap: 20, alignItems: "flex-start" },
    learningMainColumn: { flex: 1.4 },
    learningSideColumn: { flex: 0.85 },
    reportHero: { padding: 20, borderBottomWidth: StyleSheet.hairlineWidth, gap: 8 },
    reportDate: { fontSize: 12 },
    reportTitle: { fontSize: 18, fontWeight: "600" },
    reportSummary: { fontSize: 12, lineHeight: 21 },
    reportSection: { padding: 16, paddingHorizontal: 18, borderTopWidth: StyleSheet.hairlineWidth, gap: 8 },
    learningItem: { padding: 12, paddingHorizontal: 16, borderTopWidth: StyleSheet.hairlineWidth, gap: 5 },
    rowTitle: { color: theme.colors.text, fontSize: 14, fontWeight: "600", lineHeight: 20 },
    lessonProgress: { flexDirection: "row", gap: 4, marginTop: 4 },
    lessonDay: { height: 5, flex: 1, borderRadius: 3 },
  });
}
