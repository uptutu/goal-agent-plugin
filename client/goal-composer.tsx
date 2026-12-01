import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { goalCreateRpc, goalActionRpc, goalConfirmRpc, riskApprovalRpc } from "../shared/rpc";
import type { GoalRow } from "../shared/snapshot";

export function GoalComposer({ projectId, onGoalChanged }: { projectId: string; onGoalChanged: () => void }) {
  const create = useRpc(goalCreateRpc);
  const client = useQueryClient();
  const [rawInput, setRawInput] = useState("");
  const mutation = useMutation({ mutationFn: () => create({ projectId, rawInput }), onSuccess: () => { setRawInput(""); onGoalChanged(); void client.invalidateQueries({ queryKey: ["goal-agent"] }); } });
  return <View style={{ gap: 8 }}><TextInput value={rawInput} onChangeText={setRawInput} placeholder="Describe the outcome you want" editable={!mutation.isPending} style={{ borderWidth: 1, borderRadius: 8, padding: 10 }} /><Pressable onPress={() => mutation.mutate()} disabled={!rawInput.trim() || mutation.isPending}><Text>{mutation.isPending ? "Creating…" : "Create goal"}</Text></Pressable>{mutation.isError ? <Text>{String(mutation.error)}</Text> : null}</View>;
}

export function GoalDetail({ goal, onChanged }: { goal: GoalRow; onChanged: () => void }) {
  const actionRpc = useRpc(goalActionRpc);
  const confirmRpc = useRpc(goalConfirmRpc);
  const riskRpc = useRpc(riskApprovalRpc);
  const action = useMutation({ mutationFn: (input: { goalId: string; action: "pause" | "resume" | "cancel" | "reject" | "request-changes" }) => actionRpc(input) });
  const confirm = useMutation({ mutationFn: (input: { goalId: string; spec: never }) => confirmRpc(input) });
  const risk = useMutation({ mutationFn: (input: { goalId: string; decision: "approve" | "reject"; reason: string }) => riskRpc(input) });
  const [reason, setReason] = useState("");
  const client = useQueryClient();
  const refresh = () => { onChanged(); void client.invalidateQueries({ queryKey: ["goal-agent"] }); };
  return <View style={{ gap: 8, marginTop: 8 }}>
    <Text>Spec revision: {goal.specRevision} · {goal.specHash?.slice(0, 12) ?? "unconfirmed"}</Text>
    {goal.blockedReason ? <Text>Blocked: {goal.blockedReason}</Text> : null}
    {goal.pendingSpec ? <Text>{JSON.stringify(goal.pendingSpec, null, 2)}</Text> : null}
    {goal.status === "awaiting-confirmation" && goal.pendingSpec ? <><Pressable onPress={() => confirm.mutateAsync({ goalId: goal.id, spec: goal.pendingSpec as never }).then(refresh).catch(() => {})}><Text>Confirm specification</Text></Pressable><Pressable onPress={() => action.mutateAsync({ goalId: goal.id, action: "request-changes" }).then(refresh).catch(() => {})}><Text>Request changes</Text></Pressable></> : null}
    {["approved", "ready", "running", "verifying", "reviewing", "pr-open", "paused"].includes(goal.status) ? <Pressable onPress={() => action.mutateAsync({ goalId: goal.id, action: goal.status === "paused" ? "resume" : "pause" }).then(refresh).catch(() => {})}><Text>{goal.status === "paused" ? "Resume" : "Pause"}</Text></Pressable> : null}
    {goal.status === "blocked" ? <><TextInput value={reason} onChangeText={setReason} placeholder="Approval reason" /><Pressable onPress={() => risk.mutateAsync({ goalId: goal.id, decision: "approve", reason }).then(refresh).catch(() => {})}><Text>Approve risk</Text></Pressable><Pressable onPress={() => risk.mutateAsync({ goalId: goal.id, decision: "reject", reason }).then(refresh).catch(() => {})}><Text>Reject</Text></Pressable></> : null}
    {!["merged", "canceled", "rejected"].includes(goal.status) ? <Pressable onPress={() => action.mutateAsync({ goalId: goal.id, action: "cancel" }).then(refresh).catch(() => {})}><Text>Cancel goal</Text></Pressable> : null}
  </View>;
}

export function GoalEvidence({ items }: { items: Array<{ id: string; label: string; status: string; reason: string | null; observedSha: string | null }> }) {
  return <View style={{ gap: 6 }}>{items.map((item) => <View key={item.id}><Text>{item.label}: {item.status === "not_run" ? "Not run" : item.status} · {item.observedSha?.slice(0, 10) ?? "no SHA"}</Text>{item.reason ? <Text>{item.reason}</Text> : null}</View>)}</View>;
}

export function useScreenStyles(theme: PluginScreenProps["theme"]) {
  return StyleSheet.create({ screen: { flex: 1, backgroundColor: theme.colors.surface0 }, content: { padding: 16, gap: 16 }, title: { color: theme.colors.foreground, fontSize: 20, fontWeight: "600" }, section: { color: theme.colors.foregroundMuted, fontSize: 13, fontWeight: "600" }, card: { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 10, padding: 12, gap: 6 }, text: { color: theme.colors.foreground }, muted: { color: theme.colors.foregroundMuted, fontSize: 12 }, input: { color: theme.colors.foreground, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 8, padding: 10 } });
}
