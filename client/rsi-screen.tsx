import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { goalSnapshotRpc } from "../shared/snapshot";
import { rsiMemoryPurgeRpc, rsiOpportunityDecisionRpc, rsiPolicySuggestionDecisionRpc, rsiScanNowRpc, rsiSkillDecisionRpc } from "../shared/rsi-rpc";
import type { MemoryScope } from "../shared/rsi-model";
import { formatDateTime, useMessages } from "./messages";
import {
  canDecideOpportunity,
  canStartWorkspaceWork,
  formatMaintenancePeriod,
  formatMemoryScope,
  formatOpportunityStatus,
  formatRsiStatus,
  freshestWorkspace,
  workspaceBlockedReason,
} from "./rsi-view";
import { useWorkspaceSelection } from "./use-workspace-selection";
import { WorkspacePicker } from "./workspace-picker";

export function RsiScreen({ theme }: PluginScreenProps) {
  const { t, locale } = useMessages();
  const snapshot = useRpc(goalSnapshotRpc);
  const scanRpc = useRpc(rsiScanNowRpc);
  const opportunityRpc = useRpc(rsiOpportunityDecisionRpc);
  const memoryRpc = useRpc(rsiMemoryPurgeRpc);
  const skillRpc = useRpc(rsiSkillDecisionRpc);
  const policyRpc = useRpc(rsiPolicySuggestionDecisionRpc);
  const client = useQueryClient();
  const workspaceSelection = useWorkspaceSelection();
  const workspaceId = workspaceSelection.selectedWorkspaceId;
  const query = useQuery({
    queryKey: ["goal-agent", "snapshot", workspaceId],
    queryFn: () => snapshot({ workspaceId: workspaceId! }),
    refetchInterval: 15_000,
    // Phase 4: every snapshot is Workspace-scoped, so there is nothing to read before a Workspace
    // is selected. Selection-gated too: never paint a scoped read before the Workspace binding
    // (and its `configured` overlay) has completed, so the first paint can't flash
    // `configured: false`.
    enabled: Boolean(workspaceId) && !workspaceSelection.selectPending,
  });
  const [reason, setReason] = useState("");
  // A Workspace switch must not carry the previous scope's decision reason into the next.
  useEffect(() => { setReason(""); }, [workspaceId]);
  const styles = useStyles(theme);
  const refresh = () => { void query.refetch(); void client.invalidateQueries({ queryKey: ["goal-agent"] }); };
  const noScope = t("workspaces.rsi.noScope");
  // No new work starts on a paused or non-active Workspace (controller ruling). Scanning and
  // approving an opportunity both create work — a scan can auto-execute low-risk opportunities and
  // an approval creates and confirms a Goal — so both mirror the server's gate. Reject, defer, and
  // purge stay available as recovery actions.
  //
  // Gating reads the scoped snapshot's summary first: it is re-resolved on every snapshot read, so
  // a pause or a Paseo outage that happened after selection gates immediately. The select-time
  // summary is only the fallback for the window before the first scoped snapshot lands.
  const workspace = freshestWorkspace(query.data?.workspace, workspaceSelection.workspace);
  const canStartWork = canStartWorkspaceWork(workspaceId, workspace);
  const blockedReason = workspaceBlockedReason(workspace, t);
  // Every RSI mutation is Workspace-scoped: without a selected Workspace there is no valid
  // target and the button stays disabled.
  const scan = useMutation({ mutationFn: () => workspaceId ? scanRpc({ workspaceId, trigger: "manual" }) : Promise.reject(new Error(noScope)), onSuccess: refresh });
  const decide = useMutation({ mutationFn: (input: { opportunityId: string; decision: "approve" | "reject" | "defer" }) => workspaceId ? opportunityRpc({ workspaceId, ...input, reason }) : Promise.reject(new Error(noScope)), onSuccess: () => { setReason(""); refresh(); } });
  const purge = useMutation({ mutationFn: (target: { memoryId: string; memoryScope: MemoryScope }) => workspaceId ? memoryRpc({ workspaceId, ...target, reason }) : Promise.reject(new Error(noScope)), onSuccess: () => { setReason(""); refresh(); } });
  const confirmPurge = (memoryId: string, memoryScope: MemoryScope) => {
    if (!reason.trim()) {
      Alert.alert(t("workspaces.rsi.reasonRequired"), t("workspaces.rsi.purgeReason"), [
        { text: t("workspaces.rsi.dismiss") },
      ]);
      return;
    }
    Alert.alert(t("workspaces.rsi.purgeTitle"), t("workspaces.rsi.purgeDetail"), [
      { text: t("workspaces.rsi.cancel"), style: "cancel" },
      { text: t("workspaces.rsi.confirmDelete"), style: "destructive", onPress: () => purge.mutate({ memoryId, memoryScope }) },
    ]);
  };
  const skill = useMutation({ mutationFn: (input: { skillId: string; decision: "approve" | "reject" }) => workspaceId ? skillRpc({ workspaceId, ...input, reason }) : Promise.reject(new Error(noScope)), onSuccess: () => { setReason(""); refresh(); } });
  const policy = useMutation({ mutationFn: (input: { suggestionId: string; decision: "approve" | "reject" }) => workspaceId ? policyRpc({ workspaceId, ...input, reason }) : Promise.reject(new Error(noScope)), onSuccess: () => { setReason(""); refresh(); } });

  // Phase 4: RSI is Workspace-scoped end to end, so without a selected Workspace there is nothing
  // to read and no valid target for any action. The picker stays reachable from this state.
  if (!workspaceId) return <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
    <WorkspacePicker selection={workspaceSelection} theme={theme} />
    <View style={styles.header}>
      <View style={styles.copy}>
        <Text style={styles.title}>{t("workspaces.rsi.title")}</Text>
        <Text style={styles.subtitle}>{t("workspaces.rsi.noWorkspace")}</Text>
      </View>
    </View>
  </ScrollView>;
  if (query.isPending) return <View style={styles.centered}><Loading /></View>;
  if (query.isError) return <View style={styles.content}>
    <Text style={styles.error}>{String(query.error)}</Text>
    <Pressable accessibilityRole="button" onPress={refresh}><Text>{t("workspaces.retry")}</Text></Pressable>
  </View>;
  const data = query.data;
  const reasonLabel = t("workspaces.rsi.decisionReason");
  return <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
    <WorkspacePicker selection={workspaceSelection} theme={theme} />
    <View style={styles.header}>
      <View style={styles.copy}>
        <Text style={styles.title}>{t("workspaces.rsi.title")}</Text>
        <Text style={styles.subtitle}>{t("workspaces.rsi.intro")}</Text>
      </View>
      <Pressable accessibilityRole="button" accessibilityHint={blockedReason ?? undefined} style={[styles.button, !canStartWork ? styles.disabled : null]} onPress={() => scan.mutate()} disabled={scan.isPending || !canStartWork}>
        <Text style={styles.buttonText}>{scan.isPending ? t("workspaces.rsi.scanning") : t("workspaces.rsi.scan")}</Text>
      </Pressable>
    </View>
    {blockedReason ? <Text style={styles.warning}>{t("workspaces.rsi.blockedDetail", { reason: blockedReason })}</Text> : null}
    <View style={styles.strip}>
      <Metric label={t("workspaces.rsi.reportCount")} value={String(data.rsiReports.length)} styles={styles} />
      <Metric label={t("workspaces.rsi.opportunityCount")} value={String(data.opportunities.length)} styles={styles} />
      <Metric label={t("workspaces.rsi.projectMemoryCount")} value={String(data.projectMemories.length)} styles={styles} />
      <Metric label={t("workspaces.rsi.globalMemoryCount")} value={String(data.globalMemories.length)} styles={styles} />
    </View>

    <Text style={styles.section}>{t("workspaces.rsi.reportsTitle")}</Text>
    {data.rsiReports.length === 0 ? <Text style={styles.muted}>{t("workspaces.rsi.noReports")}</Text> : null}
    {[...data.rsiReports].reverse().map((report) => (
      <View key={report.id} style={styles.card}>
        <View style={styles.row}>
          <Text style={styles.cardTitle}>{t(`workspaces.reportTitle.${report.trigger}`)}</Text>
          <Text style={styles.muted}>{formatRsiStatus(report.status, t)}</Text>
        </View>
        <Text style={styles.muted}>{t("workspaces.rsi.reportMeta", {
          date: formatDateTime(report.finishedAt, locale),
          count: report.budgetUsed.agentCalls,
          seconds: Math.round(report.budgetUsed.durationMs / 1000),
        })}</Text>
        {report.noActionReason ? <Text>{report.noActionReason}</Text> : null}
        {report.exclusions.map((item) => <Text key={`exclusion-${item}`} style={styles.warning}>{t("workspaces.rsi.excluded", { item })}</Text>)}
        {report.unresolvedQuestions.map((item) => <Text key={`question-${item}`} style={styles.warning}>{t("workspaces.rsi.openQuestion", { item })}</Text>)}
        {report.unavailable.map((item) => <Text key={item} style={styles.warning}>{item}</Text>)}
        {report.dimensions.map(({ dimension, summary }) => (
          <Text key={dimension} style={styles.muted}>{t("workspaces.rsi.dimensionSummary", {
            dimension: t(`workspaces.dimension.${dimension}`),
            summary,
          })}</Text>
        ))}
      </View>
    ))}

    <Text style={styles.section}>{t("workspaces.rsi.opportunitiesTitle")}</Text>
    <TextInput style={styles.input} value={reason} onChangeText={setReason} placeholder={reasonLabel} accessibilityLabel={reasonLabel} />
    {data.opportunities.length === 0 ? <Text style={styles.muted}>{t("workspaces.rsi.noOpportunities")}</Text> : null}
    {[...data.opportunities].sort((a, b) => b.score - a.score).map((opportunity) => (
      <View key={opportunity.id} style={styles.card}>
        <View style={styles.row}>
          <Text style={styles.cardTitle}>{opportunity.title}</Text>
          <Text style={styles.muted}>{formatOpportunityStatus(opportunity.status, t)}</Text>
        </View>
        <Text>{opportunity.summary}</Text>
        <Text style={styles.muted}>{t("workspaces.rsi.opportunityMeta", {
          dimension: t(`workspaces.dimension.${opportunity.dimension}`),
          risk: t(`workspaces.risk.${opportunity.risk}`),
          score: opportunity.score.toFixed(2),
          confidence: opportunity.confidence.toFixed(2),
        })}</Text>
        <Text style={styles.muted}>{t("workspaces.rsi.paths", { paths: opportunity.paths.join(", ") || "—" })}</Text>
        {opportunity.evidence.map(({ ref, summary }, index) => (
          <Text key={`${ref}-${index}`} style={styles.muted}>{t("workspaces.rsi.opportunityEvidence", { ref, summary })}</Text>
        ))}
        {canDecideOpportunity(opportunity.status) ? <View style={styles.row}>
          <Pressable accessibilityRole="button" accessibilityHint={blockedReason ?? undefined} style={[styles.button, !canStartWork ? styles.disabled : null]} disabled={!canStartWork} onPress={() => decide.mutate({ opportunityId: opportunity.id, decision: "approve" })}>
            <Text style={styles.buttonText}>{t("workspaces.rsi.approve")}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={[styles.secondary, !workspaceId ? styles.disabled : null]} disabled={!workspaceId} onPress={() => decide.mutate({ opportunityId: opportunity.id, decision: "defer" })}>
            <Text>{t("workspaces.rsi.defer")}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={[styles.secondary, !workspaceId ? styles.disabled : null]} disabled={!workspaceId} onPress={() => decide.mutate({ opportunityId: opportunity.id, decision: "reject" })}>
            <Text>{t("workspaces.rsi.reject")}</Text>
          </Pressable>
        </View> : null}
      </View>
    ))}

    <Text style={styles.section}>{t("workspaces.rsi.memoryTitle")}</Text>
    {[...data.projectMemories.map((memory) => ({ ...memory, displayScope: "project" })), ...data.globalMemories.map((memory) => ({ ...memory, displayScope: "global" }))].map((memory) => (
      <View key={`${memory.displayScope}:${memory.id}`} style={styles.card}>
        <View style={styles.row}>
          <Text style={styles.cardTitle}>{memory.rule}</Text>
          <Text style={styles.muted}>{formatMemoryScope(memory.displayScope, t)}</Text>
        </View>
        <Text style={styles.muted}>{memory.reason}</Text>
        <Text style={styles.muted}>{t("workspaces.rsi.memoryMeta", {
          confidence: memory.confidence.toFixed(2),
          uses: memory.usageCount,
          seen: new Set(memory.seenDates).size,
          status: formatRsiStatus(memory.status, t),
        })}</Text>
        <Text style={styles.muted}>{t("workspaces.rsi.memoryEvidence", { refs: memory.evidenceRefs.join(", ") || "—" })}</Text>
        <Pressable accessibilityRole="button" style={[styles.secondary, !workspaceId ? styles.disabled : null]} disabled={!workspaceId} onPress={() => confirmPurge(memory.id, memory.scope)}>
          <Text>{t("workspaces.rsi.delete")}</Text>
        </Pressable>
      </View>
    ))}

    <Text style={styles.section}>{t("workspaces.rsi.skillsTitle")}</Text>
    {data.skillProposals.map((proposal) => (
      <View key={proposal.id} style={styles.card}>
        <Text style={styles.cardTitle}>{proposal.title}</Text>
        <Text style={styles.muted}>{formatRsiStatus(proposal.status, t)}</Text>
        <Text>{proposal.rationale}</Text>
        {proposal.status === "awaiting-approval" ? <View style={styles.row}>
          <Pressable accessibilityRole="button" style={[styles.button, !workspaceId ? styles.disabled : null]} disabled={!workspaceId} onPress={() => skill.mutate({ skillId: proposal.id, decision: "approve" })}>
            <Text style={styles.buttonText}>{t("workspaces.rsi.approve")}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={[styles.secondary, !workspaceId ? styles.disabled : null]} disabled={!workspaceId} onPress={() => skill.mutate({ skillId: proposal.id, decision: "reject" })}>
            <Text>{t("workspaces.rsi.reject")}</Text>
          </Pressable>
        </View> : null}
      </View>
    ))}

    <Text style={styles.section}>{t("workspaces.rsi.policiesTitle")}</Text>
    {data.policySuggestions.map((suggestion) => (
      <View key={suggestion.id} style={styles.card}>
        <Text style={styles.cardTitle}>{suggestion.expectedImpact}</Text>
        <Text style={styles.muted}>{t("workspaces.rsi.suggestionMeta", {
          status: formatRsiStatus(suggestion.status, t),
          risk: t(`workspaces.risk.${suggestion.risk}`),
        })}</Text>
        {suggestion.status === "proposed" ? <View style={styles.row}>
          <Pressable accessibilityRole="button" style={[styles.button, !workspaceId ? styles.disabled : null]} disabled={!workspaceId} onPress={() => policy.mutate({ suggestionId: suggestion.id, decision: "approve" })}>
            <Text style={styles.buttonText}>{t("workspaces.rsi.approve")}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={[styles.secondary, !workspaceId ? styles.disabled : null]} disabled={!workspaceId} onPress={() => policy.mutate({ suggestionId: suggestion.id, decision: "reject" })}>
            <Text>{t("workspaces.rsi.reject")}</Text>
          </Pressable>
        </View> : null}
      </View>
    ))}

    <Text style={styles.section}>{t("workspaces.rsi.maintenanceTitle")}</Text>
    {data.maintenanceRuns.map((run) => (
      <View key={run.id} style={styles.card}>
        <Text style={styles.cardTitle}>{t("workspaces.rsi.maintenanceHeading", {
          kind: t(`workspaces.maintenanceKind.${run.kind}`),
          period: formatMaintenancePeriod(run.dateKey, locale, t),
        })}</Text>
        <Text style={styles.muted}>{t("workspaces.rsi.maintenanceSummary", { status: formatRsiStatus(run.status, t), summary: run.summary })}</Text>
        <Text style={styles.muted}>{t("workspaces.rsi.maintenanceCounts", {
          cleanup: run.cleanupCandidates.length,
          skills: run.skillProposalIds.length,
          upgrades: run.ruleUpgradeGoalIds.length,
          suggestions: run.policySuggestionIds.length,
        })}</Text>
      </View>
    ))}

    <Text style={styles.section}>{t("workspaces.rsi.auditTitle")}</Text>
    {[...data.events].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 12).map((event) => (
      <View key={event.id} style={styles.card}>
        <Text style={styles.cardTitle}>{event.action}</Text>
        <Text style={styles.muted}>{t("workspaces.rsi.auditMeta", {
          date: formatDateTime(event.at, locale),
          actor: t(`auditActor.${event.actor}`),
          result: event.result,
        })}</Text>
      </View>
    ))}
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
    input: { color: theme.colors.foreground, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 8, padding: 10 }, button: { backgroundColor: theme.colors.accent, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 }, disabled: { opacity: 0.5 }, buttonText: { color: theme.colors.surface0, fontWeight: "600" }, secondary: { borderColor: theme.colors.border, borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 }, error: { color: theme.colors.statusDanger },
  }), [theme]);
}
