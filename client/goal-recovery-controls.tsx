import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useRef } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import type { GoalRecoveryAction } from "../shared/model";
import { goalRecoveryRpc } from "../shared/rpc";
import type { ExecutionRow, GoalRow } from "../shared/snapshot";
import { executionStepLabel } from "./goal-view";
import { formatDateTime, useMessages } from "./messages";
import type { GoalAgentTheme } from "./theme";
import { goalRecoveryViewState } from "./goal-recovery-view";

export function GoalRecoveryControls({ goal, runs, theme, onChanged }: {
  goal: GoalRow;
  runs: ExecutionRow[];
  theme: GoalAgentTheme;
  onChanged: () => void;
}) {
  const { t, locale } = useMessages();
  const recover = useRpc(goalRecoveryRpc);
  const client = useQueryClient();
  const toast = useToast();
  const requestIds = useRef(new Map<string, string>());
  const requestInFlight = useRef(false);
  const latestRun = [...runs].sort((a, b) => b.attempt - a.attempt || b.startedAt.localeCompare(a.startedAt))[0] ?? null;
  const retrySourceRun = latestRun?.retryOfRunId ? runs.find((run) => run.id === latestRun.retryOfRunId) : null;
  const recoveryState = goalRecoveryViewState(goal, latestRun);
  const mutation = useMutation({
    mutationFn: (action: GoalRecoveryAction) => {
      if (!goal.workspaceId) return Promise.reject(new Error(t("goals.noProjectOwner")));
      const requestKey = `${goal.id}:${action}:${latestRun?.id ?? "none"}`;
      let requestId = requestIds.current.get(requestKey);
      if (!requestId) {
        requestId = globalThis.crypto?.randomUUID?.().replaceAll("-", "") ?? `${Date.now()}${Math.random().toString(36).slice(2)}`;
        requestIds.current.set(requestKey, requestId);
      }
      return recover({
        workspaceId: goal.workspaceId,
        goalId: goal.id,
        action,
        requestId,
        ...(latestRun ? { sourceRunId: latestRun.id } : {}),
      });
    },
    onSuccess: () => {
      requestIds.current.clear();
      onChanged();
      void client.invalidateQueries({ queryKey: ["goal-agent"] });
      toast.show(t("goals.recovery.submitted"), { variant: "success" });
    },
    onError: (error) => {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      const message = code === "EFFECT_UNKNOWN"
        ? t("goals.recovery.remoteResultUnknown")
        : code === "GOAL_CHANGED"
          ? t("goals.recovery.sourceChanged")
          : code === "PERMISSION_REQUIRED"
            ? t("goals.recovery.permissionRequired")
            : String(error);
      toast.error(message);
    },
    onSettled: () => {
      requestInFlight.current = false;
    },
  });
  const actionCopy = (action: GoalRecoveryAction): { label: string; detail: string } => {
    if (action === "continue") return { label: t("goals.recovery.continue"), detail: t("goals.recovery.continueDetail") };
    if (action === "retry-implementation") return { label: t("goals.recovery.retryImplementation"), detail: t("goals.recovery.retryImplementationDetail") };
    if (action === "retry-verification") return { label: t("goals.recovery.retryVerification"), detail: t("goals.recovery.retryVerificationDetail") };
    return { label: t("goals.recovery.retryDelivery"), detail: t("goals.recovery.retryDeliveryDetail") };
  };

  if (recoveryState.actions.length === 0 && !recoveryState.needsRestore) return null;

  return (
    <View accessibilityLabel={t("goals.recovery.title")} style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
      <Text style={[styles.title, { color: theme.colors.text }]}>{t("goals.recovery.title")}</Text>
      {recoveryState.needsRestore
        ? <Text style={[styles.body, { color: theme.colors.muted }]}>{t("goals.recovery.restoreBeforeAction")}</Text>
        : null}
      {latestRun ? (
        <View style={[styles.attempt, { borderColor: theme.colors.border, backgroundColor: theme.colors.control }]}>
          <Text style={[styles.attemptTitle, { color: theme.colors.text }]}>{t("goals.recovery.latestAttempt", { attempt: latestRun.attempt })}</Text>
          <Text style={[styles.body, { color: theme.colors.muted }]}>{t("goals.recovery.resumeFrom", { stage: executionStepLabel(latestRun.currentStep, t) })}</Text>
          <Text style={[styles.body, { color: theme.colors.muted }]}>{latestRun.failureDiagnosis?.summary ?? latestRun.stopReason ?? goal.blockedReason ?? t("goals.recovery.noFailureReason")}</Text>
          {latestRun.failureDiagnosis ? <Text style={[styles.body, { color: theme.colors.muted }]}>{t(`goals.failureNext.${latestRun.failureDiagnosis.nextAction}`)}</Text> : null}
          <Text style={[styles.body, { color: theme.colors.muted }]}>{t("goals.recovery.runTime", { time: formatDateTime(latestRun.finishedAt ?? latestRun.startedAt, locale) })}</Text>
          {latestRun.headSha ? <Text style={[styles.body, { color: theme.colors.muted }]}>{t("goals.savedCommit", { sha: latestRun.headSha.slice(0, 12) })}</Text> : null}
          {latestRun.retryOfRunId ? <Text style={[styles.body, { color: theme.colors.muted }]}>{t("goals.recovery.newAttemptAfter", { attempt: retrySourceRun?.attempt ?? "—" })}</Text> : null}
          {latestRun.recoveryAction ? <Text style={[styles.body, { color: theme.colors.muted }]}>{t("goals.recovery.startedBy", {
            action: latestRun.automaticRepair ? t("goals.automaticRepair") : actionCopy(latestRun.recoveryAction).label,
          })}</Text> : null}
        </View>
      ) : null}
      {recoveryState.actions.map((action) => {
        const copy = actionCopy(action);
        return (
          <View key={action} style={[styles.action, { borderColor: theme.colors.border }]}>
            <Pressable
              accessibilityRole="button"
              disabled={mutation.isPending}
              onPress={() => {
                if (requestInFlight.current) return;
                requestInFlight.current = true;
                mutation.mutate(action);
              }}
              style={[styles.button, { backgroundColor: theme.colors.accent, opacity: mutation.isPending ? 0.55 : 1 }]}
            >
              <Text style={[styles.buttonText, { color: theme.colors.onAccent }]}>{copy.label}</Text>
            </Pressable>
            <Text style={[styles.body, { color: theme.colors.muted }]}>{copy.detail}</Text>
          </View>
        );
      })}
      {mutation.isPending ? <Text accessibilityLiveRegion="polite" style={[styles.body, { color: theme.colors.muted }]}>{t("goals.recovery.working")}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 16, gap: 12 },
  title: { fontSize: 15, fontWeight: "600" },
  attempt: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, gap: 4 },
  attemptTitle: { fontSize: 13, fontWeight: "600" },
  action: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 12, gap: 7 },
  body: { fontSize: 12, lineHeight: 18 },
  button: { minHeight: 44, alignSelf: "flex-start", justifyContent: "center", paddingHorizontal: 14, borderRadius: 9 },
  buttonText: { fontSize: 13, fontWeight: "600" },
});
