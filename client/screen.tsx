import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { goalSnapshotRpc, type GoalSnapshot } from "../shared/snapshot";
import { GoalComposer, GoalDetail, GoalEvidence, useScreenStyles } from "./goal-composer";

export function GoalAgentScreen({ theme }: PluginScreenProps) {
  const snapshot = useRpc(goalSnapshotRpc);
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["goal-agent", "snapshot"], queryFn: () => snapshot({}), refetchInterval: 15_000 });
  const [openGoal, setOpenGoal] = useState<string | null>(null);
  const styles = useScreenStyles(theme);
  const refresh = () => { void query.refetch(); void client.invalidateQueries({ queryKey: ["goal-agent"] }); };
  if (query.isPending) return <View style={{ flex: 1, justifyContent: "center" }}><Loading /></View>;
  if (query.isError) return <View style={styles.content}><Text>Could not read goal state: {String(query.error)}</Text><Pressable onPress={refresh}><Text>Retry</Text></Pressable></View>;
  const data = query.data;
  const waiting = data.goals.filter((goal) => ["awaiting-confirmation", "blocked"].includes(goal.status));
  return <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
    <Text style={styles.title}>Goal agent</Text>
    <View style={styles.card}><Text style={styles.text}>{data.goals.filter((goal) => ["running", "verifying", "reviewing", "merging"].includes(goal.status)).length} active · {waiting.length} waiting · {data.metrics.failedRuns} failed</Text><Text style={styles.muted}>RSI: {data.rsiState.lastStatus ?? "idle"} · next {data.rsiState.nextScanAt ?? "never"}</Text><Text style={styles.muted}>Checks not run: {data.metrics.notRunChecks}</Text><Text style={styles.muted}>{data.home}</Text></View>
    <Text style={styles.section}>Create goal</Text>
    <GoalComposer projectId={data.projectId} onGoalChanged={refresh} />
    <Text style={styles.section}>Waiting for a person</Text>
    {waiting.length === 0 ? <Text style={styles.muted}>Nothing waiting.</Text> : null}
    {waiting.map((goal) => <GoalCard key={goal.id} data={data} goalId={goal.id} open={openGoal === goal.id} onToggle={() => setOpenGoal(openGoal === goal.id ? null : goal.id)} onChanged={refresh} styles={styles} />)}
    <Text style={styles.section}>All goals</Text>
    {data.goals.filter((goal) => !waiting.includes(goal)).map((goal) => <GoalCard key={goal.id} data={data} goalId={goal.id} open={openGoal === goal.id} onToggle={() => setOpenGoal(openGoal === goal.id ? null : goal.id)} onChanged={refresh} styles={styles} />)}
    <Text style={styles.section}>Execution</Text>
    {data.executions.map((run) => <View key={run.id} style={styles.card}><Text style={styles.text}>{run.goalId} · attempt {run.attempt} · {run.status}</Text><Text style={styles.muted}>{run.currentStep} · {run.headSha?.slice(0, 12) ?? "no HEAD"}</Text><Text style={styles.muted}>{run.worktreePath ?? "no worktree"}</Text></View>)}
    <Text style={styles.section}>Acceptance evidence</Text>
    <GoalEvidence items={data.evidence} />
    <Text style={styles.section}>RSI & learning</Text>
    {data.nightlyReports.map((raw) => { const report = raw as { id: string; summary: string; dream: string; doneRight: string[] }; return <View key={report.id} style={styles.card}><Text style={styles.text}>{report.id}</Text><Text>{report.summary}</Text><Text style={styles.muted}>{report.dream}</Text>{report.doneRight.map((item) => <Text key={item} style={styles.muted}>Done right: {item}</Text>)}</View>; })}
    {data.lessons.map((raw) => { const lesson = raw as { id: string; rule: string; seenDates: string[]; status: string }; return <View key={lesson.id} style={styles.card}><Text style={styles.text}>{lesson.rule}</Text><Text style={styles.muted}>{lesson.status} · Seen {new Set(lesson.seenDates).size}×</Text></View>; })}
  </ScrollView>;
}

function GoalCard({ data, goalId, open, onToggle, onChanged, styles }: { data: GoalSnapshot; goalId: string; open: boolean; onToggle: () => void; onChanged: () => void; styles: ReturnType<typeof useScreenStyles> }) {
  const goal = data.goals.find((item) => item.id === goalId)!;
  return <Pressable style={styles.card} onPress={onToggle}><View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}><Icon name="Target" size={13} color={goal.status === "blocked" ? "#f59e0b" : "#3b82f6"} /><Text style={styles.text}>{goal.title}</Text></View><Text style={styles.muted}>{goal.status} · {goal.id}</Text>{open ? <GoalDetail goal={goal} onChanged={onChanged} /> : null}</Pressable>;
}
