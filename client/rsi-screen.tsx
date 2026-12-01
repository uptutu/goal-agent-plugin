import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { goalSnapshotRpc } from "../shared/snapshot";
import { rsiMemoryPurgeRpc, rsiOpportunityDecisionRpc, rsiPolicySuggestionDecisionRpc, rsiScanNowRpc, rsiSkillDecisionRpc } from "../shared/rsi-rpc";
import { canDecideOpportunity, formatMemoryScope, formatOpportunityStatus } from "./rsi-view";

export function RsiScreen({ theme }: PluginScreenProps) {
  const snapshot = useRpc(goalSnapshotRpc);
  const scanRpc = useRpc(rsiScanNowRpc);
  const opportunityRpc = useRpc(rsiOpportunityDecisionRpc);
  const memoryRpc = useRpc(rsiMemoryPurgeRpc);
  const skillRpc = useRpc(rsiSkillDecisionRpc);
  const policyRpc = useRpc(rsiPolicySuggestionDecisionRpc);
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["goal-agent", "snapshot"], queryFn: () => snapshot({}), refetchInterval: 15_000 });
  const [reason, setReason] = useState("");
  const styles = useStyles(theme);
  const refresh = () => { void query.refetch(); void client.invalidateQueries({ queryKey: ["goal-agent"] }); };
  const scan = useMutation({ mutationFn: () => scanRpc({ trigger: "manual" }), onSuccess: refresh });
  const decide = useMutation({ mutationFn: (input: { opportunityId: string; decision: "approve" | "reject" | "defer" }) => opportunityRpc({ ...input, reason }), onSuccess: () => { setReason(""); refresh(); } });
  const purge = useMutation({ mutationFn: (memoryId: string) => memoryRpc({ memoryId, reason }), onSuccess: () => { setReason(""); refresh(); } });
  const confirmPurge = (memoryId: string) => {
    if (!reason.trim()) { Alert.alert("Reason required", "Enter a deletion reason before permanently deleting memory."); return; }
    Alert.alert("Permanently delete memory?", "This removes all local and global copies. This cannot be undone.", [
      { text: "Cancel", style: "cancel" }, { text: "Delete permanently", style: "destructive", onPress: () => purge.mutate(memoryId) },
    ]);
  };
  const skill = useMutation({ mutationFn: (input: { skillId: string; decision: "approve" | "reject" }) => skillRpc({ ...input, reason }), onSuccess: () => { setReason(""); refresh(); } });
  const policy = useMutation({ mutationFn: (input: { suggestionId: string; decision: "approve" | "reject" }) => policyRpc({ ...input, reason }), onSuccess: () => { setReason(""); refresh(); } });

  if (query.isPending) return <View style={styles.centered}><Loading /></View>;
  if (query.isError) return <View style={styles.content}><Text style={styles.error}>{String(query.error)}</Text><Pressable onPress={refresh}><Text>Retry</Text></Pressable></View>;
  const data = query.data;
  return <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
    <View style={styles.header}><View style={styles.copy}><Text style={styles.title}>RSI workspace</Text><Text style={styles.subtitle}>Continuous project analysis, evidence-backed opportunities, and layered agent memory.</Text></View><Pressable style={styles.button} onPress={() => scan.mutate()} disabled={scan.isPending}><Text style={styles.buttonText}>{scan.isPending ? "Scanning…" : "Scan now"}</Text></Pressable></View>
    <View style={styles.strip}><Metric label="Reports" value={String(data.rsiReports.length)} styles={styles} /><Metric label="Opportunities" value={String(data.opportunities.length)} styles={styles} /><Metric label="Project memory" value={String(data.projectMemories.length)} styles={styles} /><Metric label="Global memory" value={String(data.globalMemories.length)} styles={styles} /></View>
    <Text style={styles.section}>Analysis reports</Text>
    {data.rsiReports.length === 0 ? <Text style={styles.muted}>No reports yet. Run a scan or wait for the scheduled Review.</Text> : null}
    {[...data.rsiReports].reverse().map((report) => <View key={report.id} style={styles.card}><View style={styles.row}><Text style={styles.cardTitle}>{report.trigger} Review</Text><Text style={styles.muted}>{report.status}</Text></View><Text style={styles.muted}>{new Date(report.finishedAt).toLocaleString()} · {report.budgetUsed.agentCalls} agent calls · {Math.round(report.budgetUsed.durationMs / 1000)}s</Text>{report.noActionReason ? <Text>{report.noActionReason}</Text> : null}{report.exclusions.map((item) => <Text key={`exclusion-${item}`} style={styles.warning}>Excluded: {item}</Text>)}{report.unresolvedQuestions.map((item) => <Text key={`question-${item}`} style={styles.warning}>Open question: {item}</Text>)}{report.unavailable.map((item) => <Text key={item} style={styles.warning}>{item}</Text>)}{report.dimensions.map((dimension) => <Text key={dimension.dimension} style={styles.muted}>{dimension.dimension}: {dimension.summary}</Text>)}</View>)}

    <Text style={styles.section}>Opportunity backlog</Text>
    <TextInput style={styles.input} value={reason} onChangeText={setReason} placeholder="Decision reason (required)" />
    {data.opportunities.length === 0 ? <Text style={styles.muted}>No opportunities.</Text> : null}
    {[...data.opportunities].sort((a, b) => b.score - a.score).map((opportunity) => <View key={opportunity.id} style={styles.card}><View style={styles.row}><Text style={styles.cardTitle}>{opportunity.title}</Text><Text style={styles.muted}>{formatOpportunityStatus(opportunity.status)}</Text></View><Text>{opportunity.summary}</Text><Text style={styles.muted}>{opportunity.dimension} · risk {opportunity.risk} · score {opportunity.score.toFixed(2)} · confidence {opportunity.confidence.toFixed(2)}</Text><Text style={styles.muted}>Paths: {opportunity.paths.join(", ") || "—"}</Text>{opportunity.evidence.map((item, index) => <Text key={`${item.ref}-${index}`} style={styles.muted}>Evidence: {item.ref} — {item.summary}</Text>)}{canDecideOpportunity(opportunity.status) ? <View style={styles.row}><Pressable style={styles.button} onPress={() => decide.mutate({ opportunityId: opportunity.id, decision: "approve" })}><Text style={styles.buttonText}>Approve</Text></Pressable><Pressable style={styles.secondary} onPress={() => decide.mutate({ opportunityId: opportunity.id, decision: "defer" })}><Text>Defer</Text></Pressable><Pressable style={styles.secondary} onPress={() => decide.mutate({ opportunityId: opportunity.id, decision: "reject" })}><Text>Reject</Text></Pressable></View> : null}</View>)}

    <Text style={styles.section}>Project & global memory</Text>
    {[...data.projectMemories.map((memory) => ({ ...memory, displayScope: "project" })), ...data.globalMemories.map((memory) => ({ ...memory, displayScope: "global" }))].map((memory) => <View key={memory.id} style={styles.card}><View style={styles.row}><Text style={styles.cardTitle}>{memory.rule}</Text><Text style={styles.muted}>{formatMemoryScope(memory.displayScope)}</Text></View><Text style={styles.muted}>{memory.reason}</Text><Text style={styles.muted}>Confidence {memory.confidence.toFixed(2)} · used {memory.usageCount}× · Seen {new Set(memory.seenDates).size}× · {memory.status}</Text><Text style={styles.muted}>Evidence: {memory.evidenceRefs.join(", ") || "—"}</Text><Pressable style={styles.secondary} onPress={() => confirmPurge(memory.id)}><Text>Permanently delete</Text></Pressable></View>)}

    <Text style={styles.section}>Skill proposals</Text>
    {data.skillProposals.map((proposal) => <View key={proposal.id} style={styles.card}><Text style={styles.cardTitle}>{proposal.title}</Text><Text style={styles.muted}>{proposal.status}</Text><Text>{proposal.rationale}</Text>{proposal.status === "awaiting-approval" ? <View style={styles.row}><Pressable style={styles.button} onPress={() => skill.mutate({ skillId: proposal.id, decision: "approve" })}><Text style={styles.buttonText}>Approve</Text></Pressable><Pressable style={styles.secondary} onPress={() => skill.mutate({ skillId: proposal.id, decision: "reject" })}><Text>Reject</Text></Pressable></View> : null}</View>)}

    <Text style={styles.section}>Policy suggestions</Text>
    {data.policySuggestions.map((suggestion) => <View key={suggestion.id} style={styles.card}><Text style={styles.cardTitle}>{suggestion.expectedImpact}</Text><Text style={styles.muted}>{suggestion.status} · risk {suggestion.risk}</Text>{suggestion.status === "proposed" ? <View style={styles.row}><Pressable style={styles.button} onPress={() => policy.mutate({ suggestionId: suggestion.id, decision: "approve" })}><Text style={styles.buttonText}>Approve</Text></Pressable><Pressable style={styles.secondary} onPress={() => policy.mutate({ suggestionId: suggestion.id, decision: "reject" })}><Text>Reject</Text></Pressable></View> : null}</View>)}
    <Text style={styles.section}>Maintenance history</Text>
    {data.maintenanceRuns.map((run) => <View key={run.id} style={styles.card}><Text style={styles.cardTitle}>{run.kind} · {run.dateKey}</Text><Text style={styles.muted}>{run.status} — {run.summary}</Text><Text style={styles.muted}>Cleanup candidates: {run.cleanupCandidates.length} · skills: {run.skillProposalIds.length} · rule upgrades: {run.ruleUpgradeGoalIds.length} · policy suggestions: {run.policySuggestionIds.length}</Text></View>)}

    <Text style={styles.section}>Recent audit events</Text>
    {[...data.events].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 12).map((event) => <View key={event.id} style={styles.card}><Text style={styles.cardTitle}>{event.action}</Text><Text style={styles.muted}>{event.at} · {event.actor} · {event.result}</Text></View>)}
  </ScrollView>;
}

function Metric({ label, value, styles }: { label: string; value: string; styles: ReturnType<typeof useStyles> }) {
  return <View style={{ gap: 2 }}><Text style={styles.muted}>{label}</Text><Text style={styles.metricValue}>{value}</Text></View>;
}

function useStyles(theme: PluginScreenProps["theme"]) {
  return useMemo(() => StyleSheet.create({
    screen: { flex: 1, backgroundColor: theme.colors.surface0 }, content: { padding: 16, gap: 14 }, centered: { flex: 1, alignItems: "center", justifyContent: "center" },
    header: { gap: 12 }, copy: { gap: 4 }, title: { color: theme.colors.foreground, fontSize: 22, fontWeight: "600" }, subtitle: { color: theme.colors.foregroundMuted, fontSize: 13 },
    strip: { flexDirection: "row", flexWrap: "wrap", gap: 20, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, padding: 12 },
    section: { color: theme.colors.foregroundMuted, fontSize: 13, fontWeight: "600", marginTop: 8 }, metricValue: { color: theme.colors.foreground, fontSize: 18, fontWeight: "600" }, card: { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 10, padding: 12, gap: 6 },
    cardTitle: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }, row: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }, muted: { color: theme.colors.foregroundMuted, fontSize: 12 }, warning: { color: theme.colors.statusWarning, fontSize: 12 },
    input: { color: theme.colors.foreground, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 8, padding: 10 }, button: { backgroundColor: theme.colors.accent, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 }, buttonText: { color: theme.colors.surface0, fontWeight: "600" }, secondary: { borderColor: theme.colors.border, borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 }, error: { color: theme.colors.statusDanger },
  }), [theme]);
}
