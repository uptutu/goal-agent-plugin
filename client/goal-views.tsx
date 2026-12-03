import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";

import type { GoalSnapshot } from "../shared/snapshot";
import type { GoalSpec } from "../shared/model";
import { shortGoalId } from "../shared/goal-title";
import { goalActionRpc } from "../shared/rpc";
import { EmptyState, SectionHeader, StatusBadge } from "./components";
import { GoalEvidence } from "./goal-composer";
import { GoalWorkspace } from "./goal-workspace";
import { executionStepLabel, formatEvidenceStatus, getGoalStatusMeta, selectCurrentGoal } from "./goal-view";
import { formatDateTime, useMessages } from "./messages";
import { formatRsiStatus } from "./rsi-view";
import type { GoalAgentTheme } from "./theme";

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
  const selected = data.goals.find((goal) => goal.id === selectedGoalId) ?? data.goals[0];
  const styles = createStyles(theme, mode);
  const singleColumn = mode === "compact" || mode === "mobile";
  if (!selected) {
    return (
      <View style={styles.page}>
        <PageHead title={t("pages.goals.title")} description={t("pages.goals.description")} theme={theme} styles={styles} />
        <EmptyState title={t("overview.noGoalsYet")} detail={t("goals.noGoalsDescription")} theme={theme} />
      </View>
    );
  }
  return (
    <View style={styles.page}>
      <PageHead title={t("pages.goals.title")} description={t("pages.goals.description")} theme={theme} styles={styles} />
      <View nativeID="goal-agent-workspace-grid" style={[styles.workspaceGrid, { flexDirection: singleColumn ? "column" : "row" }]}>
        <View nativeID="goal-agent-goal-index" style={[styles.index, singleColumn ? styles.fullWidth : styles.workspaceIndexColumn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
          <View style={styles.indexHead}>
            <Text style={[styles.panelTitle, { color: theme.colors.text }]}>{t("pages.goals.allGoals")}</Text>
            <View style={styles.spacer} />
            <Text style={[styles.meta, { color: theme.colors.muted }]}>{data.goals.length}</Text>
          </View>
          {data.goals.map((goal) => {
            const status = getGoalStatusMeta(goal.status, t);
            return (
            <Pressable
              key={goal.id}
              accessibilityRole="button"
              accessibilityState={{ selected: goal.id === selected.id }}
              onPress={() => onSelectGoal(goal.id)}
              style={[styles.indexItem, { backgroundColor: goal.id === selected.id ? theme.colors.control : "transparent", borderColor: goal.id === selected.id ? theme.colors.border : "transparent" }]}
            >
              <Text numberOfLines={2} style={[styles.indexTitle, { color: theme.colors.text }]}>{goal.title}</Text>
              <View style={styles.indexMeta}>
                <View style={[styles.dot, { backgroundColor: theme.colors[status.tone === "neutral" ? "muted" : status.tone] }]} />
                <Text style={[styles.meta, { color: theme.colors.muted }]}>{status.label} · r{goal.specRevision}</Text>
              </View>
            </Pressable>
            );
          })}
        </View>
        <View nativeID="goal-agent-goal-detail" style={[styles.detailHost, singleColumn ? styles.fullWidth : styles.workspaceDetailColumn]}>
          <GoalWorkspace key={selected.id} goal={selected} executions={data.executions} evidence={data.evidence} events={data.events} onChanged={onChanged} onRefresh={onChanged} theme={theme} mode={mode} cwd={data.project?.directory} />
        </View>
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
  const actionRpc = useRpc(goalActionRpc);
  const client = useQueryClient();
  const toast = useToast();
  const styles = createStyles(theme, mode);
  const singleColumn = mode === "compact" || mode === "mobile";
  const action = useMutation({
    // Scoped to the Goal's owning Project; unowned legacy Goals are rejected server-side.
    mutationFn: (input: { goalId: string; action: "pause" | "resume" }) => {
      const owner = data.goals.find((goal) => goal.id === input.goalId)?.workspaceId;
      return owner ? actionRpc({ ...input, workspaceId: owner }) : Promise.reject(new Error(t("goals.noProjectOwner")));
    },
    onSuccess: () => { onChanged(); void client.invalidateQueries({ queryKey: ["goal-agent"] }); toast.show(t("goals.executionUpdated"), { variant: "success" }); },
    onError: (error) => toast.error(String(error)),
  });
  const selectedGoal = data.goals.find((goal) => goal.id === selectedGoalId) ?? selectCurrentGoal(data.goals);
  const runs = [...data.executions].filter((run) => !selectedGoal || run.goalId === selectedGoal.id).sort((a, b) => b.attempt - a.attempt);
  const run = runs[0];

  if (!run) {
    return (
      <View style={styles.page}>
        <PageHead title={t("pages.execution.title")} description={t("pages.execution.description")} theme={theme} styles={styles} />
        <EmptyState title={t("pages.execution.noRun")} detail={t("pages.execution.noRunDetail")} theme={theme} />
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
            {selectedGoal && !["merged", "canceled", "rejected"].includes(selectedGoal.status) ? (
              <Pressable accessibilityRole="button" disabled={action.isPending} onPress={() => action.mutate({ goalId: selectedGoal.id, action: selectedGoal.status === "paused" ? "resume" : "pause" })} style={[styles.ghostButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
                <Text style={styles.ghostButtonText}>{t(selectedGoal.status === "paused" ? "goals.resumeExecution" : "goals.pauseExecution")}</Text>
              </Pressable>
            ) : null}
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
export function EvidenceView({ data, theme, mode, selectedGoalId, onOpenView }: SharedProps & { onOpenView: (view: ViewId) => void }) {
  const { t } = useMessages();
  const styles = createStyles(theme, mode);
  const items = data.evidence.filter((item) => !selectedGoalId || item.goalId === selectedGoalId);
  const passed = items.filter((item) => item.status === "passed").length;
  const failed = items.filter((item) => item.status === "failed").length;
  const notRun = items.filter((item) => item.status === "not_run").length;
  const required = items.filter((item) => item.required).length;
  const blocked = items.some((item) => item.required && item.status !== "passed");
  const goal = data.goals.find((item) => item.id === selectedGoalId) ?? selectCurrentGoal(data.goals);
  const summaryColumns = mode === "mobile" ? 1 : mode === "tablet" || mode === "compact" ? 2 : 4;
  return (
    <View style={styles.page}>
      <PageHead
        title={t("pages.evidence.title")}
        description={t("pages.evidence.description")}
        theme={theme}
        styles={styles}
        actions={(
          <Pressable accessibilityRole="button" onPress={() => onOpenView("execution")} style={[styles.ghostButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <Text style={styles.ghostButtonText}>{t("pages.evidence.viewExecution")}</Text>
          </Pressable>
        )}
      />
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
            {goal ? `${shortGoalId(goal.id)} · ${goal.title}` : t("pages.evidence.title")}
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
    indexItem: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, gap: 8 },
    indexTitle: { fontSize: 12, fontWeight: "600", lineHeight: 17 },
    indexMeta: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
    detailHost: { flex: 1, minWidth: 0, width: "100%" },
    // Execution (prototype `.execution-grid`).
    executionGrid: { gap: 20, alignItems: "flex-start" },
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
