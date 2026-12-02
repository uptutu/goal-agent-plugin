import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import type { GoalSpec } from "../shared/model";
import { goalActionRpc, goalConfirmRpc, goalCreateRpc, riskApprovalRpc } from "../shared/rpc";
import type { GoalRow } from "../shared/snapshot";
import type { WorkspaceSummary } from "../shared/workspace";
import { StatusBadge } from "./components";
import { formatEvidenceStatus } from "./goal-view";
import { useMessages } from "./messages";
import { canStartWorkspaceWork, workspaceBlockedReason } from "./rsi-view";
import type { GoalAgentTheme } from "./theme";

export function GoalComposer({ workspaceId, workspace, onGoalChanged, theme }: { workspaceId: string | null; workspace: WorkspaceSummary | null; onGoalChanged: () => void; theme: GoalAgentTheme }) {
  const { t } = useMessages();
  const create = useRpc(goalCreateRpc);
  const client = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [rawInput, setRawInput] = useState("");
  // No new Goal starts on a paused or non-active Workspace (controller ruling); the server
  // enforces it too — the button mirrors it so the blocked action is visible before the click.
  // `workspace` is the freshest summary the screen has (scoped snapshot first, select-time second),
  // so a pause or outage after selection blocks creation immediately.
  const canCreate = canStartWorkspaceWork(workspaceId, workspace);
  const blockedReason = workspaceBlockedReason(workspace, t);
  const mutation = useMutation({
    // Goal creation is Workspace-scoped; without a selected Workspace there is no valid target.
    mutationFn: () => workspaceId ? create({ workspaceId, rawInput }) : Promise.reject(new Error(t("goals.selectWorkspace"))),
    onSuccess: () => {
      setRawInput("");
      setOpen(false);
      onGoalChanged();
      void client.invalidateQueries({ queryKey: ["goal-agent"] });
      toast.show(t("goals.created"), { variant: "success" });
    },
    onError: (error) => toast.error(String(error)),
  });

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("goals.createGoal")}
        accessibilityHint={blockedReason ?? undefined}
        disabled={!canCreate}
        onPress={() => setOpen(true)}
        style={[styles.primaryButton, { backgroundColor: theme.colors.accent, opacity: canCreate ? 1 : 0.5 }]}
      >
        <Icon name="Plus" size={16} color={theme.colors.onAccent} />
        <Text style={[styles.primaryButtonText, { color: theme.colors.onAccent }]}>{t("goals.createGoal")}</Text>
      </Pressable>
      <Modal open={open} onOpenChange={setOpen} title={t("goals.createGoal")} icon={<Icon name="Target" size={18} color={theme.colors.accent} />}>
        <Modal.Content>
          <View style={styles.form}>
            <Text style={[styles.label, { color: theme.colors.muted }]}>{t("goals.desiredOutcome")}</Text>
            <TextInput
              value={rawInput}
              onChangeText={setRawInput}
              placeholder={t("goals.describeOutcome")}
              placeholderTextColor={theme.colors.muted}
              editable={!mutation.isPending}
              multiline
              accessibilityLabel={t("goals.desiredOutcome")}
              style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]}
            />
            <Text style={[styles.help, { color: theme.colors.muted }]}>{t("goals.creationDescription")}</Text>
            <View style={styles.actions}>
              <Pressable accessibilityRole="button" onPress={() => setOpen(false)} style={[styles.secondaryButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
                <Text style={[styles.secondaryButtonText, { color: theme.colors.text }]}>{t("goals.cancel")}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={!rawInput.trim() || mutation.isPending}
                onPress={() => mutation.mutate()}
                style={[styles.primaryButton, styles.flexButton, { backgroundColor: theme.colors.accent, opacity: !rawInput.trim() || mutation.isPending ? 0.5 : 1 }]}
              >
                <Text style={[styles.primaryButtonText, { color: theme.colors.onAccent }]}>{t(mutation.isPending ? "goals.creating" : "goals.startClarification")}</Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>
    </>
  );
}

export function GoalDetail({ goal, onChanged, theme }: { goal: GoalRow; onChanged: () => void; theme: GoalAgentTheme }) {
  const { t } = useMessages();
  const actionRpc = useRpc(goalActionRpc);
  const confirmRpc = useRpc(goalConfirmRpc);
  const riskRpc = useRpc(riskApprovalRpc);
  const toast = useToast();
  const client = useQueryClient();
  const [reason, setReason] = useState("");
  // Every Goal mutation is scoped to the Goal's owning Workspace; an unowned legacy Goal cannot
  // be mutated (the server rejects it as NOT_FOUND), so surface that instead of a wrong call.
  const owner = goal.workspaceId;
  const action = useMutation({
    mutationFn: (input: { goalId: string; action: "pause" | "resume" | "cancel" | "reject" | "request-changes" }) => {
      if (!owner) return Promise.reject(new Error(t("goals.noWorkspaceOwner")));
      return actionRpc({ ...input, workspaceId: owner });
    },
    onSuccess: () => {
      onChanged();
      void client.invalidateQueries({ queryKey: ["goal-agent"] });
      toast.show(t("goals.updated"), { variant: "success" });
    },
    onError: (error) => toast.error(String(error)),
  });
  const confirm = useMutation({
    mutationFn: (input: { goalId: string; spec: GoalSpec }) => {
      if (!owner) return Promise.reject(new Error(t("goals.noWorkspaceOwner")));
      return confirmRpc({ ...input, workspaceId: owner });
    },
    onSuccess: () => {
      onChanged();
      void client.invalidateQueries({ queryKey: ["goal-agent"] });
      toast.show(t("goals.specConfirmed"), { variant: "success" });
    },
    onError: (error) => toast.error(String(error)),
  });
  const risk = useMutation({
    mutationFn: (input: { goalId: string; decision: "approve" | "reject"; reason: string }) => {
      if (!owner) return Promise.reject(new Error(t("goals.noWorkspaceOwner")));
      return riskRpc({ ...input, workspaceId: owner });
    },
    onSuccess: () => {
      onChanged();
      void client.invalidateQueries({ queryKey: ["goal-agent"] });
      toast.show(t("goals.riskRecorded"), { variant: "success" });
    },
    onError: (error) => toast.error(String(error)),
  });

  const spec = (goal.spec ?? goal.pendingSpec) as GoalSpec | undefined;
  const canPause = ["approved", "ready", "running", "verifying", "reviewing", "pr-open", "paused"].includes(goal.status);
  const isPaused = goal.status === "paused";

  return (
    <View style={styles.detail}>
      <View style={styles.metaRow}>
        <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.specRevision", { revision: goal.specRevision || 1 })} · {goal.specHash?.slice(0, 12) ?? t("goals.unconfirmed")}</Text>
        <StatusBadge status={goal.status} theme={theme} />
      </View>
      {goal.blockedReason ? <Text style={[styles.blocked, { color: theme.colors.danger }]}>{goal.blockedReason}</Text> : null}
      {spec ? (
        <View style={[styles.specCard, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
          <Text style={[styles.specTitle, { color: theme.colors.text }]}>{spec.title}</Text>
          <Text style={[styles.specText, { color: theme.colors.muted }]}>{spec.problem}</Text>
          <Text style={[styles.specText, { color: theme.colors.text }]}>{spec.desiredOutcome}</Text>
          <View style={styles.divider} />
          <Text style={[styles.label, { color: theme.colors.muted }]}>{t("goals.acceptanceCriteria")}</Text>
          {spec.acceptanceCriteria?.map((criterion) => (
            <View key={criterion.id} style={styles.criterion}>
              <Icon name="CircleCheck" size={16} color={theme.colors.success} />
              <Text style={[styles.specText, { color: theme.colors.text }]}>{criterion.description}</Text>
            </View>
          ))}
          {spec.nonGoals?.length > 0 ? <><View style={styles.divider} /><Text style={[styles.label, { color: theme.colors.muted }]}>{t("goals.nonGoals")}</Text>{spec.nonGoals.map((item) => <Text key={item} style={[styles.specText, { color: theme.colors.muted }]}>• {item}</Text>)}</> : null}
          {spec.constraints?.length > 0 ? <><View style={styles.divider} /><Text style={[styles.label, { color: theme.colors.muted }]}>{t("goals.constraints")}</Text>{spec.constraints.map((item) => <Text key={item} style={[styles.specText, { color: theme.colors.muted }]}>• {item}</Text>)}</> : null}
          <View style={styles.divider} />
          <Text style={[styles.label, { color: theme.colors.muted }]}>{t("goals.allowedPaths")}</Text>
          <Text style={[styles.specText, { color: theme.colors.muted }]}>{spec.allowedPaths?.join(", ") || t("goals.noneSpecified")}</Text>
          <Text style={[styles.label, { color: theme.colors.muted }]}>{t("goals.forbiddenPaths")}</Text>
          <Text style={[styles.specText, { color: theme.colors.muted }]}>{spec.forbiddenPaths?.join(", ") || t("goals.noneSpecified")}</Text>
        </View>
      ) : null}
      <View style={styles.actions}>
        {goal.status === "awaiting-confirmation" && spec ? (
          <>
            <Pressable accessibilityRole="button" onPress={() => confirm.mutate({ goalId: goal.id, spec })} disabled={confirm.isPending} style={[styles.primaryButton, { backgroundColor: theme.colors.accent, opacity: confirm.isPending ? 0.5 : 1 }]}>
              <Text style={[styles.primaryButtonText, { color: theme.colors.onAccent }]}>{t("goals.confirmSpec")}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={() => action.mutate({ goalId: goal.id, action: "request-changes" })} style={[styles.secondaryButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
              <Text style={[styles.secondaryButtonText, { color: theme.colors.text }]}>{t("goals.requestChanges")}</Text>
            </Pressable>
          </>
        ) : null}
        {canPause ? (
          <Pressable accessibilityRole="button" onPress={() => action.mutate({ goalId: goal.id, action: isPaused ? "resume" : "pause" })} style={[styles.secondaryButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <Text style={[styles.secondaryButtonText, { color: theme.colors.text }]}>{t(isPaused ? "goals.resume" : "goals.pause")}</Text>
          </Pressable>
        ) : null}
        {goal.status === "blocked" ? (
          <View style={styles.riskForm}>
            <TextInput
              value={reason}
              onChangeText={setReason}
              placeholder={t("goals.riskReasonPlaceholder")}
              placeholderTextColor={theme.colors.muted}
              accessibilityLabel={t("goals.riskReason")}
              style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.control, borderColor: theme.colors.border }]}
            />
            <View style={styles.actions}>
              <Pressable accessibilityRole="button" disabled={!reason.trim() || risk.isPending} onPress={() => risk.mutate({ goalId: goal.id, decision: "approve", reason })} style={[styles.primaryButton, { backgroundColor: theme.colors.accent, opacity: !reason.trim() || risk.isPending ? 0.5 : 1 }]}>
                <Text style={[styles.primaryButtonText, { color: theme.colors.onAccent }]}>{t("goals.approveRisk")}</Text>
              </Pressable>
              <Pressable accessibilityRole="button" disabled={!reason.trim() || risk.isPending} onPress={() => risk.mutate({ goalId: goal.id, decision: "reject", reason })} style={[styles.dangerButton, { borderColor: theme.colors.danger, opacity: !reason.trim() || risk.isPending ? 0.5 : 1 }]}>
                <Text style={[styles.dangerButtonText, { color: theme.colors.danger }]}>{t("goals.reject")}</Text>
              </Pressable>
            </View>
          </View>
        ) : null}
        {!["merged", "canceled", "rejected"].includes(goal.status) ? (
          <Pressable accessibilityRole="button" onPress={() => action.mutate({ goalId: goal.id, action: "cancel" })} style={styles.textButton}>
            <Text style={[styles.dangerButtonText, { color: theme.colors.danger }]}>{t("goals.cancelGoal")}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export function GoalEvidence({ items, theme }: { items: Array<{ id: string; label: string; status: string; reason: string | null; observedSha: string | null }>; theme: GoalAgentTheme }) {
  const { t } = useMessages();
  if (items.length === 0) {
    return <Text style={[styles.help, { color: theme.colors.muted }]}>{t("goals.noEvidence")}</Text>;
  }
  return (
    <View style={styles.evidenceList}>
      {items.map((item) => {
        const color = item.status === "passed" ? theme.colors.success : item.status === "failed" ? theme.colors.danger : theme.colors.warning;
        const label = formatEvidenceStatus(item.status, t);
        return (
          <View key={item.id} style={[styles.evidenceRow, { borderColor: theme.colors.border }]}>
            <View style={styles.evidenceHeading}>
              <Icon name={item.status === "passed" ? "CircleCheck" : item.status === "failed" ? "CircleX" : "CircleAlert"} size={16} color={color} />
              <Text style={[styles.evidenceLabel, { color: theme.colors.text }]}>{item.label}</Text>
              <Text style={[styles.evidenceStatus, { color }]}>{label}</Text>
            </View>
            <Text style={[styles.meta, { color: theme.colors.muted }]}>{item.observedSha?.slice(0, 12) ?? t("goals.noSha")}</Text>
            {item.reason ? <Text style={[styles.help, { color: theme.colors.warning }]}>{item.reason}</Text> : null}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  primaryButton: { minHeight: 44, borderRadius: 10, paddingHorizontal: 16, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 7 },
  primaryButtonText: { fontSize: 13, fontWeight: "600" },
  secondaryButton: { minHeight: 44, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, alignItems: "center", justifyContent: "center" },
  secondaryButtonText: { fontSize: 13, fontWeight: "600" },
  dangerButton: { minHeight: 44, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, alignItems: "center", justifyContent: "center" },
  dangerButtonText: { fontSize: 13, fontWeight: "600" },
  textButton: { minHeight: 44, justifyContent: "center", paddingHorizontal: 4 },
  form: { gap: 12 },
  label: { fontSize: 12, fontWeight: "500" },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, fontSize: 14, minHeight: 48 },
  help: { fontSize: 12, lineHeight: 18 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" },
  flexButton: { flex: 1 },
  detail: { gap: 12, marginTop: 12, width: "100%" },
  metaRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" },
  meta: { fontSize: 12 },
  blocked: { fontSize: 13, lineHeight: 19 },
  specCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16, gap: 12 },
  specTitle: { fontSize: 16, fontWeight: "600" },
  specText: { fontSize: 13, lineHeight: 19 },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: "transparent", marginVertical: 4 },
  criterion: { flexDirection: "row", alignItems: "flex-start", gap: 7 },
  riskForm: { gap: 12, width: "100%" },
  evidenceList: { gap: 12 },
  evidenceRow: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 16, gap: 8 },
  evidenceHeading: { flexDirection: "row", alignItems: "center", gap: 7 },
  evidenceLabel: { fontSize: 13, fontWeight: "600", flex: 1 },
  evidenceStatus: { fontSize: 12, fontWeight: "600" },
});
