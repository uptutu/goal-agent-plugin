import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import type { ExecutionRow, EventRow, EvidenceRow, GoalRow } from "../shared/snapshot";
import { goalAnswerRpc } from "../shared/rpc";
import { GoalDetail, GoalEvidence } from "./goal-composer";
import { executionStepLabel } from "./goal-view";
import { StatusBadge } from "./components";
import type { GoalAgentTheme } from "./theme";
import { GoalAlignment, GoalUnderstandingEditor } from "./goal-alignment-view";
import { formatDateTime, useMessages } from "./messages";

type Tab = "spec" | "conversation" | "activity";

export function GoalWorkspace({ goal, executions, evidence, events, onChanged, theme }: { goal: GoalRow; executions: ExecutionRow[]; evidence: EvidenceRow[]; events: EventRow[]; onChanged: () => void; theme: GoalAgentTheme }) {
  const { t, locale } = useMessages();
  const [tab, setTab] = useState<Tab>("spec");
  const goalRuns = executions.filter((run) => run.goalId === goal.id);
  const goalEvidence = evidence.filter((item) => item.goalId === goal.id);
  const goalEvents = events.filter((event) => event.goalId === goal.id).sort((a, b) => b.at.localeCompare(a.at));

  return (
    <View style={styles.workspace}>
      <View style={styles.header}>
        <View style={styles.headerCopy}>
          <Text style={[styles.kicker, { color: theme.colors.muted }]}>{goal.id} · {t(`goals.kind.${goal.kind}`)} · {t("goals.specRevision", { revision: goal.specRevision })}</Text>
          <Text style={[styles.title, { color: theme.colors.text }]}>{goal.title}</Text>
        </View>
        <StatusBadge status={goal.status} theme={theme} />
      </View>
      <View style={[styles.tabs, { borderColor: theme.colors.border }]}>
        {(["spec", "conversation", "activity"] as const).map((item) => (
          <Pressable key={item} accessibilityRole="tab" accessibilityState={{ selected: tab === item }} onPress={() => setTab(item)} style={[styles.tab, { borderBottomColor: tab === item ? theme.colors.accent : "transparent" }]}>
            <Text style={[styles.tabText, { color: tab === item ? theme.colors.text : theme.colors.muted }]}>{t(`goals.tab.${item}`)}</Text>
          </Pressable>
        ))}
      </View>
      {tab === "spec" ? goal.status === "awaiting-confirmation" ? <GoalUnderstandingEditor goal={goal} onChanged={onChanged} theme={theme} /> : <GoalDetail goal={goal} onChanged={onChanged} theme={theme} /> : null}
      {tab === "conversation" ? goal.status === "clarifying" && goal.questionnaire ? <GoalAlignment goal={goal} onChanged={onChanged} theme={theme} /> : <ClarificationThread goal={goal} onChanged={onChanged} theme={theme} /> : null}
      {tab === "activity" ? (
        <View style={styles.pane}>
          <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t("goals.runs")}</Text>
          {goalRuns.length === 0 ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.noRuns")}</Text> : null}
          {goalRuns.map((run) => (
            <View key={run.id} style={[styles.row, { borderColor: theme.colors.border }]}>
              <View style={styles.rowHeading}><Icon name="GitBranch" size={16} color={theme.colors.accent} /><Text style={[styles.rowTitle, { color: theme.colors.text }]}>{run.id}</Text><Text style={[styles.meta, { color: theme.colors.muted }]}>{t("overview.attempt", { attempt: run.attempt })}</Text></View>
              <Text style={[styles.meta, { color: theme.colors.muted }]}>{executionStepLabel(run.currentStep, t)} · {run.headSha?.slice(0, 12) ?? t("overview.noHead")}</Text>
              {run.plan.map((step) => <Text key={step.id} style={[styles.meta, { color: theme.colors.muted }]}>• {step.title}</Text>)}
            </View>
          ))}
          <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{t("goals.evidence")}</Text>
          <GoalEvidence items={goalEvidence} theme={theme} />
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

function ClarificationThread({ goal, onChanged, theme }: { goal: GoalRow; onChanged: () => void; theme: GoalAgentTheme }) {
  const { t, locale } = useMessages();
  const answerRpc = useRpc(goalAnswerRpc);
  const client = useQueryClient();
  const toast = useToast();
  const [answer, setAnswer] = useState("");
  const mutation = useMutation({
    // Scoped to the Goal's owning Workspace; unowned legacy Goals are rejected server-side.
    mutationFn: () => goal.workspaceId ? answerRpc({ workspaceId: goal.workspaceId, goalId: goal.id, answer }) : Promise.reject(new Error(t("goals.noWorkspaceOwner"))),
    onSuccess: () => {
      setAnswer("");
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
      {goal.status === "clarifying" ? (
        <View style={styles.composer}>
          <TextInput value={answer} onChangeText={setAnswer} placeholder={t("goals.clarificationPlaceholder")} placeholderTextColor={theme.colors.muted} accessibilityLabel={t("goals.clarificationAnswer")} multiline style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]} />
          <Pressable accessibilityRole="button" disabled={!answer.trim() || mutation.isPending} onPress={() => mutation.mutate()} style={[styles.primaryButton, { backgroundColor: theme.colors.accent, opacity: !answer.trim() || mutation.isPending ? 0.5 : 1 }]}><Text style={[styles.buttonText, { color: theme.colors.onAccent }]}>{t(mutation.isPending ? "goals.sendingAnswer" : "goals.sendAnswer")}</Text></Pressable>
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
  workspace: { gap: 16 },
  header: { flexDirection: "row", alignItems: "flex-start", gap: 16 },
  headerCopy: { flex: 1, gap: 6 },
  kicker: { fontSize: 12 },
  title: { fontSize: 18, fontWeight: "600", lineHeight: 24 },
  tabs: { flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth, gap: 4 },
  tab: { minHeight: 44, paddingHorizontal: 12, justifyContent: "center", borderBottomWidth: 2 },
  tabText: { fontSize: 13, fontWeight: "500" },
  pane: { gap: 12 },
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
