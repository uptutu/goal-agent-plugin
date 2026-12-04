import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import type { ExecutionRow, EventRow, EvidenceRow, GoalRow } from "../shared/snapshot";
import type { GoalSpec } from "../shared/model";
import { goalAnswerRpc } from "../shared/rpc";
import { GoalDetail, GoalEvidence } from "./goal-composer";
import { cancellationDisplayState, executionStepLabel } from "./goal-view";
import { StatusBadge } from "./components";
import type { GoalAgentTheme } from "./theme";
import { GoalAlignment, GoalUnderstandingEditor } from "./goal-alignment-view";
import { clarificationState } from "./clarification-state";
import { automaticProvider } from "../shared/project";
import { formatDateTime, useMessages } from "./messages";
import { goalAttemptEvidence } from "./goal-attempt-evidence";
import { GoalRecoveryControls } from "./goal-recovery-controls";
import { GoalOrganizationControls } from "./goal-organization-controls";

type Tab = "spec" | "conversation" | "activity";

export function GoalWorkspace({ goal, executions, evidence, events, onChanged, onRefresh, theme, mode, cwd }: { goal: GoalRow; executions: ExecutionRow[]; evidence: EvidenceRow[]; events: EventRow[]; onChanged: () => void; onRefresh: () => void; theme: GoalAgentTheme; mode: "wide" | "tablet" | "compact" | "mobile"; cwd?: string }) {
  const { t, locale } = useMessages();
  const [tab, setTab] = useState<Tab>(goal.status === "clarifying" ? "conversation" : "spec");
  const client = useQueryClient();
  const toast = useToast();
  const attemptEvidence = goalAttemptEvidence(goal.id, executions, evidence);
  const goalRuns = [attemptEvidence.current, ...attemptEvidence.history].flatMap((group) => group ? [group.run] : []);
  const latestGoalRun = attemptEvidence.current?.run ?? null;
  const cancellationState = cancellationDisplayState(goal.status, latestGoalRun);
  const unlinkedEvidence = attemptEvidence.unlinked;
  const goalEvents = events.filter((event) => event.goalId === goal.id).sort((a, b) => b.at.localeCompare(a.at));
  const spec = (goal.spec ?? goal.pendingSpec) as GoalSpec | undefined;
  const clarification = clarificationState(goal);
  const hidden = Boolean(goal.archivedAt || goal.deletedAt);

  return (
    <View style={[styles.workspace, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
      <View style={[styles.header, { borderColor: theme.colors.border }]}>
        {mode !== "mobile" ? <View style={[styles.goalSymbol, { backgroundColor: theme.colors.control }]}><Icon name="Target" size={18} color={theme.colors.accent} /></View> : null}
        <View style={styles.headerCopy}>
          <View style={styles.kickerRow}>
            <Text style={[styles.kicker, { color: theme.colors.muted }]}>{goal.id} · {t(`goals.kind.${goal.kind}`)}</Text>
            <StatusBadge status={goal.status} theme={theme} />
            <View style={[styles.riskBadge, { borderColor: theme.colors.border, backgroundColor: theme.colors.control }]}><Text style={[styles.kicker, { color: theme.colors.muted }]}>{t(`project.risk.${goal.riskLevel}`)}</Text></View>
          </View>
          <Text style={[styles.title, { color: theme.colors.text }]}>{goal.title}</Text>
          {spec?.desiredOutcome ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{spec.desiredOutcome}</Text> : null}
          {goal.provider && goal.provider !== automaticProvider ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.selectedProvider", { provider: goal.provider })}</Text> : null}
        </View>
      </View>
      {cancellationState ? (
        <View accessibilityLiveRegion="polite" style={[styles.phaseBanner, { borderColor: theme.colors.warning, backgroundColor: theme.colors.control }]}>
          <Icon name={cancellationState === "stopping" ? "Info" : "CircleCheck"} size={18} color={theme.colors.warning} />
          <View style={styles.phaseCopy}>
            <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t(`goals.cancellation.${cancellationState}.title`)}</Text>
            <Text style={[styles.meta, { color: theme.colors.muted }]}>{t(`goals.cancellation.${cancellationState}.detail`)}</Text>
          </View>
        </View>
      ) : null}
      <View style={styles.recoveryPane}>
        <GoalRecoveryControls goal={goal} runs={goalRuns} theme={theme} onChanged={onChanged} />
        <GoalOrganizationControls goal={goal} theme={theme} onChanged={onChanged} />
      </View>
      <View style={[styles.tabs, { borderColor: theme.colors.border }]}>
        {(["spec", "conversation", "activity"] as const).map((item) => (
          <Pressable key={item} accessibilityRole="tab" accessibilityState={{ selected: tab === item }} onPress={() => setTab(item)} style={[styles.tab, { borderBottomColor: tab === item ? theme.colors.accent : "transparent" }]}>
            <Text style={[styles.tabText, { color: tab === item ? theme.colors.text : theme.colors.muted }]}>{t(`goals.tab.${item}`)}</Text>
          </Pressable>
        ))}
      </View>
      {clarification ? <ClarificationStatus goal={goal} phase={clarification.phase} busy={clarification.busy} tab={tab} onRefresh={onRefresh} onOpenTab={setTab} theme={theme} /> : null}
      {tab === "spec" ? goal.status === "awaiting-confirmation" && !hidden ? <GoalUnderstandingEditor goal={goal} onChanged={onChanged} onRework={() => setTab("conversation")} theme={theme} /> : (
        <View style={styles.specPane}>
          {!spec ? (
            <>
              <View style={[styles.callout, { borderColor: theme.colors.border, backgroundColor: theme.colors.control }]}>
                <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t("goals.noUnderstandingYet")}</Text>
                <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.originalInput")}</Text>
                <Text style={[styles.body, { color: theme.colors.text }]}>{goal.rawInput}</Text>
              </View>
              {["clarifying", "blocked"].includes(goal.status) ? <GoalDetail goal={goal} onChanged={onChanged} theme={theme} mode={mode} cwd={cwd} /> : null}
            </>
          ) : (
            <>
              <View style={[styles.contractBanner, { borderColor: theme.colors.border, backgroundColor: theme.colors.control }]}>
                <Icon name="ShieldCheck" size={18} color={theme.colors.accent} />
                <View style={styles.contractBannerCopy}>
                  <Text style={[styles.contractTitle, { color: theme.colors.accent }]}>{t(goal.specHash ? "goals.contractTitle" : "goals.contractUnconfirmed", { revision: goal.specRevision || 1 })}</Text>
                  <Text style={[styles.meta, { color: theme.colors.muted }]}>
                    {goal.specHash
                      ? t("goals.contractDetail", { hash: goal.specHash.slice(0, 12), time: goal.createdAt ? formatDateTime(goal.createdAt, locale) : t("goals.unknown") })
                      : t("goals.contractUnconfirmedDetail")}
                  </Text>
                </View>
              </View>
              <GoalDetail goal={goal} onChanged={onChanged} theme={theme} mode={mode} cwd={cwd} />
            </>
          )}
        </View>
      ) : null}
      {tab === "conversation" ? goal.status === "clarifying" && clarification?.phase === "answering" && goal.questionnaire && !hidden ? <GoalAlignment goal={goal} onChanged={onChanged} theme={theme} /> : <ClarificationThread goal={goal} onChanged={onChanged} theme={theme} readOnly={hidden} /> : null}
      {tab === "activity" ? (
        <View style={styles.pane}>
          <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t("goals.runs")}</Text>
          {goalRuns.length === 0 ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.noRuns")}</Text> : null}
          {goalRuns.map((run, index) => (
            <View key={run.id} style={[styles.row, { borderColor: theme.colors.border }]}>
              <View style={styles.rowHeading}><Icon name="GitBranch" size={16} color={theme.colors.accent} /><Text style={[styles.rowTitle, { color: theme.colors.text }]}>{t(index === 0 ? "goals.currentAttempt" : "goals.previousAttempt", { attempt: run.attempt })}</Text><Text style={[styles.meta, { color: theme.colors.muted }]}>{t("overview.attempt", { attempt: run.attempt })}</Text></View>
              <Text style={[styles.meta, { color: theme.colors.muted }]}>{executionStepLabel(run.currentStep, t)} · {run.headSha?.slice(0, 12) ?? t("overview.noHead")}</Text>
              {run.automaticRepair ? <Text style={[styles.rowTitle, { color: theme.colors.text }]}>{t("goals.automaticRepair")}</Text> : null}
              {run.failureDiagnosis || run.stopReason ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{run.failureDiagnosis?.summary ?? run.stopReason}</Text> : null}
              {run.repairSummary ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{run.repairSummary}</Text> : null}
              <Text style={[styles.meta, { color: theme.colors.muted }]}>{run.finishedAt
                ? formatDateTime(run.finishedAt, locale)
                : goal.status === "canceled" && index === 0 ? t("goals.cancellation.stopping.title") : t("status.running")}</Text>
              {run.plan.map((step) => <Text key={step.id} style={[styles.meta, { color: theme.colors.muted }]}>• {step.title}</Text>)}
            </View>
          ))}
          {latestGoalRun ? (
            <>
              <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t("goals.currentAttemptEvidence", { attempt: latestGoalRun.attempt })}</Text>
              <GoalEvidence items={attemptEvidence.current?.evidence ?? []} theme={theme} />
            </>
          ) : null}
          {attemptEvidence.history.map(({ run, evidence: runEvidence }) => {
            return runEvidence.length > 0 ? (
              <View key={run.id}>
                <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t("goals.previousAttemptEvidence", { attempt: run.attempt })}</Text>
                <GoalEvidence items={runEvidence} theme={theme} />
              </View>
            ) : null;
          })}
          {unlinkedEvidence.length > 0 ? (
            <>
              <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t("goals.unlinkedEvidence")}</Text>
              <GoalEvidence items={unlinkedEvidence} theme={theme} />
            </>
          ) : null}
          <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t("goals.audit")}</Text>
          {goalEvents.length === 0 ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.noAuditEvents")}</Text> : null}
          {goalEvents.map((event) => (
            <View key={event.id} style={[styles.row, { borderColor: theme.colors.border }]}>
              <Text style={[styles.rowTitle, { color: theme.colors.text }]}>{event.action}</Text>
              <Text style={[styles.meta, { color: theme.colors.muted }]}>{t(`auditActor.${event.actor}`)} · {event.result} · {formatDateTime(event.at, locale)}</Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function ClarificationStatus({ goal, phase, busy, tab, onRefresh, onOpenTab, theme }: {
  goal: GoalRow;
  phase: NonNullable<ReturnType<typeof clarificationState>>["phase"];
  busy: boolean;
  tab: Tab;
  onRefresh: () => void;
  onOpenTab: (tab: Tab) => void;
  theme: GoalAgentTheme;
}) {
  const { t } = useMessages();
  const action: { tab: Tab; label: "goals.reviewUnderstanding" | "goals.answerQuestions" | "goals.reviewBlockedControls" } | null = phase === "ready" && tab !== "spec"
    ? { tab: "spec", label: "goals.reviewUnderstanding" }
    : phase === "answering" && tab !== "conversation"
      ? { tab: "conversation", label: "goals.answerQuestions" }
      : phase === "blocked" && tab !== "spec"
        ? { tab: "spec", label: "goals.reviewBlockedControls" }
        : null;
  const questionnaireHasRefresh = tab === "conversation" && phase === "answering" && Boolean(goal.questionnaire);
  return (
    <View nativeID="goal-agent-clarification-status" accessibilityLiveRegion="polite" style={[styles.phaseBanner, { borderColor: phase === "blocked" ? theme.colors.danger : theme.colors.border, backgroundColor: theme.colors.control }]}>
      {busy ? <ActivityIndicator accessibilityLabel={t("goals.clarificationBusy")} color={theme.colors.accent} /> : <Icon name={phase === "blocked" ? "CircleAlert" : "Info"} size={18} color={phase === "blocked" ? theme.colors.danger : theme.colors.accent} />}
      <View style={styles.phaseCopy}>
        <Text accessibilityRole="text" style={[styles.sectionTitle, { color: phase === "blocked" ? theme.colors.danger : theme.colors.text }]}>{t(`goals.clarificationPhase.${phase}.title`)}</Text>
        <Text style={[styles.meta, { color: theme.colors.muted }]}>{t(`goals.clarificationPhase.${phase}.detail`)}</Text>
        {phase === "blocked" && goal.blockedReason ? <Text style={[styles.meta, { color: theme.colors.danger }]}>{goal.blockedReason}</Text> : null}
        <View style={styles.phaseActions}>
          {!questionnaireHasRefresh ? <Pressable accessibilityRole="button" onPress={onRefresh}><Text style={[styles.link, { color: theme.colors.accent }]}>{t("goals.refreshStatus")}</Text></Pressable> : null}
          {action ? <Pressable accessibilityRole="button" onPress={() => onOpenTab(action.tab)}><Text style={[styles.link, { color: theme.colors.accent }]}>{t(action.label, {})}</Text></Pressable> : null}
        </View>
      </View>
    </View>
  );
}

function ClarificationThread({ goal, onChanged, theme, readOnly = false }: { goal: GoalRow; onChanged: () => void; theme: GoalAgentTheme; readOnly?: boolean }) {
  const { t, locale } = useMessages();
  const answerRpc = useRpc(goalAnswerRpc);
  const client = useQueryClient();
  const toast = useToast();
  const [answer, setAnswer] = useState("");
  const clarification = clarificationState(goal);
  const canAnswer = !readOnly && goal.status === "clarifying" && clarification?.phase === "answering";
  const answerKey = `${goal.id}:${goal.clarificationPhase}:${goal.clarificationMessages.length}`;
  const [submittedKey, setSubmittedKey] = useState<string | null>(null);
  const alreadySubmitted = submittedKey === answerKey;
  const mutation = useMutation({
    // Scoped to the Goal's owning Workspace; unowned legacy Goals are rejected server-side.
    mutationFn: () => goal.workspaceId ? answerRpc({ workspaceId: goal.workspaceId, goalId: goal.id, answer }) : Promise.reject(new Error(t("goals.noProjectOwner"))),
    onSuccess: () => {
      setAnswer("");
      setSubmittedKey(answerKey);
      onChanged();
      void client.invalidateQueries({ queryKey: ["goal-agent"] });
      toast.show(t("goals.answerRecorded"), { variant: "success" });
    },
    onError: (error) => toast.error(String(error)),
  });

  return (
    <View style={styles.pane}>
      {goal.restatement ? <View style={[styles.callout, { borderColor: theme.colors.border, backgroundColor: theme.colors.control }]}><Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t("goals.agentRestatement")}</Text><Text style={[styles.body, { color: theme.colors.muted }]}>{goal.restatement}</Text></View> : null}
      {goal.assumptions.length > 0 ? <><Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t("goals.assumptions")}</Text>{goal.assumptions.map((item) => <Text key={item} style={[styles.body, { color: theme.colors.muted }]}>• {item}</Text>)}</> : null}
      {goal.status === "clarifying" && clarification?.phase === "understanding" ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.answersReceived")}</Text> : null}
      {canAnswer && goal.clarificationQuestions.length > 0 ? (
        <View style={styles.callout}>
          <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t("goals.agentQuestions")}</Text>
          {goal.clarificationQuestions.map((question, index) => <Text key={`${index}-${question}`} style={[styles.body, { color: theme.colors.text }]}>{index + 1}. {question}</Text>)}
        </View>
      ) : null}
      <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t("goals.conversation")}</Text>
      {goal.clarificationMessages.length === 0 ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.noMessages")}</Text> : null}
      {goal.clarificationMessages.map((message) => (
        <View key={message.id} style={styles.messageRow}>
          <View style={[styles.avatar, { backgroundColor: message.role === "agent" ? withAlpha(theme.colors.accent, 0.14) : theme.colors.control }]}><Text style={[styles.meta, { color: message.role === "agent" ? theme.colors.accent : theme.colors.muted }]}>{t(`goals.messageAvatar.${message.role}`)}</Text></View>
          <View style={[styles.messageBody, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <Text style={[styles.meta, { color: theme.colors.muted }]}>{t(`goals.messageAuthor.${message.role}`)} · {formatDateTime(message.at, locale)}</Text>
            <Text style={[styles.body, { color: theme.colors.text }]}>{message.text}</Text>
          </View>
        </View>
      ))}
      {canAnswer ? (
        <View style={styles.composer}>
          <TextInput value={answer} onChangeText={setAnswer} editable={!mutation.isPending && !alreadySubmitted} placeholder={t("goals.clarificationPlaceholder")} placeholderTextColor={theme.colors.muted} accessibilityLabel={t("goals.clarificationAnswer")} multiline style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]} />
          <Pressable accessibilityRole="button" disabled={!answer.trim() || mutation.isPending || alreadySubmitted} onPress={() => mutation.mutate()} style={[styles.primaryButton, { backgroundColor: theme.colors.accent, opacity: !answer.trim() || mutation.isPending || alreadySubmitted ? 0.5 : 1 }]}><Text style={[styles.buttonText, { color: theme.colors.onAccent }]}>{t(mutation.isPending ? "goals.sendingAnswer" : "goals.sendAnswer")}</Text></Pressable>
        </View>
      ) : null}
    </View>
  );
}

function withAlpha(hex: string, alpha: number): string {
  const normalized = hex.replace("#", "");
  if (normalized.length !== 6) return hex;
  return `rgba(${Number.parseInt(normalized.slice(0, 2), 16)}, ${Number.parseInt(normalized.slice(2, 4), 16)}, ${Number.parseInt(normalized.slice(4, 6), 16)}, ${alpha})`;
}

const styles = StyleSheet.create({
  workspace: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, minWidth: 0, overflow: "hidden" },
  recoveryPane: { paddingHorizontal: 16, paddingTop: 16, gap: 8 },
  header: { flexDirection: "row", alignItems: "flex-start", gap: 16, padding: 20, borderBottomWidth: StyleSheet.hairlineWidth },
  headerCopy: { flex: 1, gap: 6, minWidth: 0 },
  goalSymbol: { width: 38, height: 38, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  kickerRow: { flexDirection: "row", gap: 8, alignItems: "center", flexWrap: "wrap" },
  riskBadge: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 },
  headerButton: { minHeight: 44, borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, paddingHorizontal: 12, justifyContent: "center" },
  specPane: { padding: 20, gap: 20 },
  contractBanner: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 11, paddingVertical: 16, paddingHorizontal: 14, flexDirection: "row", alignItems: "center", gap: 11 },
  contractBannerCopy: { gap: 4, minWidth: 0, flex: 1 },
  phaseBanner: { margin: 16, marginBottom: 0, borderWidth: StyleSheet.hairlineWidth, borderRadius: 11, padding: 14, flexDirection: "row", alignItems: "flex-start", gap: 11 },
  phaseCopy: { flex: 1, minWidth: 0, gap: 4 },
  phaseActions: { flexDirection: "row", flexWrap: "wrap", gap: 16, alignItems: "center" },
  link: { fontSize: 13, paddingVertical: 8 },
  contractTitle: { fontSize: 12, fontWeight: "600" },
  kicker: { fontSize: 12 },
  title: { fontSize: 18, fontWeight: "600", lineHeight: 24 },
  tabs: { flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth, gap: 4, paddingHorizontal: 16 },
  tab: { minHeight: 44, paddingHorizontal: 12, justifyContent: "center", borderBottomWidth: 2 },
  tabText: { fontSize: 13, fontWeight: "500" },
  pane: { gap: 12, padding: 20 },
  sectionTitle: { fontSize: 16, fontWeight: "600", marginTop: 4 },
  body: { fontSize: 13, lineHeight: 20 },
  meta: { fontSize: 12, lineHeight: 18 },
  callout: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 16, gap: 8 },
  row: { borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: 12, gap: 6 },
  rowHeading: { flexDirection: "row", alignItems: "center", gap: 8 },
  rowTitle: { fontSize: 14, fontWeight: "600", flex: 1 },
  messageRow: { flexDirection: "row", gap: 8, alignItems: "flex-start" },
  avatar: { width: 28, height: 28, borderRadius: 8, alignItems: "center", justifyContent: "center" },
  messageBody: { flex: 1, borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, gap: 6 },
  composer: { gap: 8, marginTop: 8 },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, fontSize: 14, minHeight: 88, textAlignVertical: "top" },
  primaryButton: { minHeight: 44, borderRadius: 10, paddingHorizontal: 16, alignItems: "center", justifyContent: "center", alignSelf: "flex-end" },
  buttonText: { fontSize: 13, fontWeight: "600" },
});
