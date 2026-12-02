import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

import type { MemoryScope } from "../shared/rsi-model";
import { rsiMemoryPurgeRpc, rsiOpportunityDecisionRpc, rsiPolicySuggestionDecisionRpc, rsiScanNowRpc, rsiSkillDecisionRpc } from "../shared/rsi-rpc";
import { goalSnapshotRpc } from "../shared/snapshot";
import { formatDateTime, useMessages } from "./messages";
import { ProjectPicker } from "./project-picker";
import {
  canDecideOpportunity,
  canStartProjectWork,
  formatMaintenancePeriod,
  formatMemoryScope,
  formatOpportunityStatus,
  formatRsiStatus,
  freshestProject,
  projectBlockedReason,
} from "./rsi-view";
import { createGoalAgentTheme, type GoalAgentTheme } from "./theme";
import { useProjectSelection } from "./use-project-selection";

/**
 * The standalone Project RSI entry.
 *
 * It is the same surface as the console's "RSI & learning" page, opened as its own host screen:
 * the Project picker, the page head with the scan action, the four-cell status strip, and then
 * the project's reports, opportunities, memories, skill proposals, policy suggestions, maintenance
 * runs, and audit trail.
 *
 * The unit is a Paseo **Project**, so the screen reads and writes through the same Project scope
 * the console uses, and it inherits the console's selection through the shared selection store.
 */
export function RsiScreen({ theme }: PluginScreenProps) {
  const { t, locale } = useMessages();
  const uiTheme = useMemo(() => createGoalAgentTheme(theme), [theme]);
  const styles = useMemo(() => createStyles(uiTheme), [uiTheme]);
  const snapshot = useRpc(goalSnapshotRpc);
  const scanRpc = useRpc(rsiScanNowRpc);
  const opportunityRpc = useRpc(rsiOpportunityDecisionRpc);
  const memoryRpc = useRpc(rsiMemoryPurgeRpc);
  const skillRpc = useRpc(rsiSkillDecisionRpc);
  const policyRpc = useRpc(rsiPolicySuggestionDecisionRpc);
  const client = useQueryClient();
  const selection = useProjectSelection();
  const scope = selection.selectedScope;
  const query = useQuery({
    queryKey: ["goal-agent", "snapshot", scope],
    queryFn: () => snapshot({ workspaceId: scope! }),
    refetchInterval: 15_000,
    // Every snapshot is Project-scoped, so there is nothing to read before a Project is selected.
    // Selection-gated too: never paint a scoped read before the Project binding (and its
    // `configured` overlay) has completed, so the first paint cannot flash `configured: false`.
    enabled: Boolean(scope) && !selection.selectPending,
  });
  const [reason, setReason] = useState("");
  // A Project switch must not carry the previous scope's decision reason into the next.
  useEffect(() => { setReason(""); }, [scope]);
  const refresh = () => { void query.refetch(); void client.invalidateQueries({ queryKey: ["goal-agent"] }); };
  const noScope = t("project.rsi.noScope");

  // No new work starts on a paused or non-active Project. Scanning and approving an opportunity
  // both create work — a scan can auto-execute low-risk opportunities and an approval creates and
  // confirms a Goal — so both mirror the server's gate. Reject, defer, and purge stay available as
  // recovery actions.
  //
  // Gating reads the scoped snapshot's summary first: it is re-resolved on every snapshot read, so
  // a pause or a Paseo outage that happened after selection gates immediately. The select-time
  // summary is only the fallback for the window before the first scoped snapshot lands.
  const project = freshestProject(query.data?.project ?? null, selection.project);
  const canStartWork = canStartProjectWork(scope, project);
  const blockedReason = projectBlockedReason(project, t);

  // Every RSI mutation is Project-scoped: without a selected Project there is no valid target and
  // the button stays disabled.
  const scan = useMutation({ mutationFn: () => scope ? scanRpc({ workspaceId: scope, trigger: "manual" }) : Promise.reject(new Error(noScope)), onSuccess: refresh });
  const decide = useMutation({ mutationFn: (input: { opportunityId: string; decision: "approve" | "reject" | "defer" }) => scope ? opportunityRpc({ workspaceId: scope, ...input, reason }) : Promise.reject(new Error(noScope)), onSuccess: () => { setReason(""); refresh(); } });
  const purge = useMutation({ mutationFn: (target: { memoryId: string; memoryScope: MemoryScope }) => scope ? memoryRpc({ workspaceId: scope, ...target, reason }) : Promise.reject(new Error(noScope)), onSuccess: () => { setReason(""); refresh(); } });
  const skill = useMutation({ mutationFn: (input: { skillId: string; decision: "approve" | "reject" }) => scope ? skillRpc({ workspaceId: scope, ...input, reason }) : Promise.reject(new Error(noScope)), onSuccess: () => { setReason(""); refresh(); } });
  const policy = useMutation({ mutationFn: (input: { suggestionId: string; decision: "approve" | "reject" }) => scope ? policyRpc({ workspaceId: scope, ...input, reason }) : Promise.reject(new Error(noScope)), onSuccess: () => { setReason(""); refresh(); } });

  const confirmPurge = (memoryId: string, memoryScope: MemoryScope) => {
    if (!reason.trim()) {
      Alert.alert(t("project.rsi.reasonRequired"), t("project.rsi.purgeReason"), [
        { text: t("project.rsi.dismiss") },
      ]);
      return;
    }
    Alert.alert(t("project.rsi.purgeTitle"), t("project.rsi.purgeDetail"), [
      { text: t("project.rsi.cancel"), style: "cancel" },
      { text: t("project.rsi.confirmDelete"), style: "destructive", onPress: () => purge.mutate({ memoryId, memoryScope }) },
    ]);
  };

  if (!scope) {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <View style={styles.pickerRow}>
          <ProjectPicker selection={selection} theme={uiTheme} variant="topbar" />
        </View>
        <View style={styles.pageHead}>
          <View style={styles.pageCopy}>
            <Text style={[styles.title, { color: uiTheme.colors.text }]}>{t("project.rsi.title")}</Text>
            <Text style={[styles.subtitle, { color: uiTheme.colors.muted }]}>{t("project.rsi.noProject")}</Text>
          </View>
        </View>
      </ScrollView>
    );
  }
  if (query.isPending) return <View style={styles.centered}><Loading /></View>;
  if (query.isError) {
    return (
      <View style={styles.content}>
        <Text style={[styles.error, { color: uiTheme.colors.danger }]}>{String(query.error)}</Text>
        <Pressable accessibilityRole="button" onPress={refresh} style={[styles.ghostButton, { borderColor: uiTheme.colors.border }]}>
          <Text style={[styles.ghostButtonText, { color: uiTheme.colors.text }]}>{t("project.retry")}</Text>
        </Pressable>
      </View>
    );
  }

  const data = query.data;
  const reasonLabel = t("project.rsi.decisionReason");
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.pickerRow}>
        <ProjectPicker selection={selection} theme={uiTheme} variant="topbar" />
      </View>
      <View style={styles.pageHead}>
        <View style={styles.pageCopy}>
          <Text style={[styles.title, { color: uiTheme.colors.text }]}>{t("project.rsi.title")}</Text>
          <Text style={[styles.subtitle, { color: uiTheme.colors.muted }]}>{t("project.rsi.intro")}</Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityHint={blockedReason ?? undefined}
          style={[styles.primaryButton, { backgroundColor: uiTheme.colors.accent, opacity: scan.isPending || !canStartWork ? 0.5 : 1 }]}
          onPress={() => scan.mutate()}
          disabled={scan.isPending || !canStartWork}
        >
          <Text style={[styles.primaryButtonText, { color: uiTheme.colors.onAccent }]}>{scan.isPending ? t("project.rsi.scanning") : t("project.rsi.scan")}</Text>
        </Pressable>
      </View>
      {blockedReason ? (
        <View style={[styles.gateNote, { borderColor: uiTheme.colors.warning }]}>
          <View style={[styles.dot, { backgroundColor: uiTheme.colors.warning }]} />
          <Text style={[styles.gateNoteCopy, { color: uiTheme.colors.text }]}>{t("project.rsi.blockedDetail", { reason: blockedReason })}</Text>
        </View>
      ) : null}

      <View style={[styles.statusStrip, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.surface }]}>
        <Metric label={t("project.rsi.reportCount")} value={String(data.rsiReports.length)} theme={uiTheme} styles={styles} />
        <Metric label={t("project.rsi.opportunityCount")} value={String(data.opportunities.length)} theme={uiTheme} styles={styles} />
        <Metric label={t("project.rsi.projectMemoryCount")} value={String(data.projectMemories.length)} theme={uiTheme} styles={styles} />
        <Metric label={t("project.rsi.globalMemoryCount")} value={String(data.globalMemories.length)} theme={uiTheme} styles={styles} />
      </View>

      <Section title={t("project.rsi.reportsTitle")} theme={uiTheme} styles={styles}>
        {data.rsiReports.length === 0 ? <Text style={[styles.emptyLine, { color: uiTheme.colors.muted }]}>{t("project.rsi.noReports")}</Text> : null}
        {[...data.rsiReports].reverse().map((report) => (
          <View key={report.id} style={[styles.item, { borderColor: uiTheme.colors.border }]}>
            <View style={styles.itemHead}>
              <Text style={[styles.itemTitle, { color: uiTheme.colors.text }]}>{t(`project.reportTitle.${report.trigger}`)}</Text>
              <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{formatRsiStatus(report.status, t)}</Text>
            </View>
            <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{t("project.rsi.reportMeta", {
              date: formatDateTime(report.finishedAt, locale),
              count: report.budgetUsed.agentCalls,
              seconds: Math.round(report.budgetUsed.durationMs / 1000),
            })}</Text>
            {report.noActionReason ? <Text style={[styles.body, { color: uiTheme.colors.text }]}>{report.noActionReason}</Text> : null}
            {report.exclusions.map((item) => <Text key={`exclusion-${item}`} style={[styles.warning, { color: uiTheme.colors.warning }]}>{t("project.rsi.excluded", { item })}</Text>)}
            {report.unresolvedQuestions.map((item) => <Text key={`question-${item}`} style={[styles.warning, { color: uiTheme.colors.warning }]}>{t("project.rsi.openQuestion", { item })}</Text>)}
            {report.unavailable.map((item) => <Text key={item} style={[styles.warning, { color: uiTheme.colors.warning }]}>{item}</Text>)}
            {report.dimensions.map(({ dimension, summary }) => (
              <Text key={dimension} style={[styles.meta, { color: uiTheme.colors.muted }]}>{t("project.rsi.dimensionSummary", {
                dimension: t(`project.dimension.${dimension}`),
                summary,
              })}</Text>
            ))}
          </View>
        ))}
      </Section>

      <Section title={t("project.rsi.opportunitiesTitle")} theme={uiTheme} styles={styles}>
        <TextInput
          value={reason}
          onChangeText={setReason}
          placeholder={reasonLabel}
          accessibilityLabel={reasonLabel}
          style={[styles.input, { color: uiTheme.colors.text, borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}
        />
        {data.opportunities.length === 0 ? <Text style={[styles.emptyLine, { color: uiTheme.colors.muted }]}>{t("project.rsi.noOpportunities")}</Text> : null}
        {[...data.opportunities].sort((a, b) => b.score - a.score).map((opportunity) => (
          <View key={opportunity.id} style={[styles.item, { borderColor: uiTheme.colors.border }]}>
            <View style={styles.itemHead}>
              <Text style={[styles.itemTitle, { color: uiTheme.colors.text }]}>{opportunity.title}</Text>
              <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{formatOpportunityStatus(opportunity.status, t)}</Text>
            </View>
            <Text style={[styles.body, { color: uiTheme.colors.text }]}>{opportunity.summary}</Text>
            <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{t("project.rsi.opportunityMeta", {
              dimension: t(`project.dimension.${opportunity.dimension}`),
              risk: t(`project.risk.${opportunity.risk}`),
              score: opportunity.score.toFixed(2),
              confidence: opportunity.confidence.toFixed(2),
            })}</Text>
            <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{t("project.rsi.paths", { paths: opportunity.paths.join(", ") || "—" })}</Text>
            {opportunity.evidence.map(({ ref, summary }, index) => (
              <Text key={`${ref}-${index}`} style={[styles.meta, { color: uiTheme.colors.muted }]}>{t("project.rsi.opportunityEvidence", { ref, summary })}</Text>
            ))}
            {canDecideOpportunity(opportunity.status) ? (
              <View style={styles.actions}>
                <Pressable accessibilityRole="button" accessibilityHint={blockedReason ?? undefined} style={[styles.primaryButton, { backgroundColor: uiTheme.colors.accent, opacity: canStartWork ? 1 : 0.5 }]} disabled={!canStartWork} onPress={() => decide.mutate({ opportunityId: opportunity.id, decision: "approve" })}>
                  <Text style={[styles.primaryButtonText, { color: uiTheme.colors.onAccent }]}>{t("project.rsi.approve")}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" style={[styles.ghostButton, { borderColor: uiTheme.colors.border }]} onPress={() => decide.mutate({ opportunityId: opportunity.id, decision: "defer" })}>
                  <Text style={[styles.ghostButtonText, { color: uiTheme.colors.text }]}>{t("project.rsi.defer")}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" style={[styles.ghostButton, { borderColor: uiTheme.colors.border }]} onPress={() => decide.mutate({ opportunityId: opportunity.id, decision: "reject" })}>
                  <Text style={[styles.ghostButtonText, { color: uiTheme.colors.text }]}>{t("project.rsi.reject")}</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ))}
      </Section>

      <Section title={t("project.rsi.memoryTitle")} theme={uiTheme} styles={styles}>
        {[...data.projectMemories.map((memory) => ({ ...memory, displayScope: "project" })), ...data.globalMemories.map((memory) => ({ ...memory, displayScope: "global" }))].map((memory) => (
          <View key={`${memory.displayScope}:${memory.id}`} style={[styles.item, { borderColor: uiTheme.colors.border }]}>
            <View style={styles.itemHead}>
              <Text style={[styles.itemTitle, { color: uiTheme.colors.text }]}>{memory.rule}</Text>
              <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{formatMemoryScope(memory.displayScope, t)}</Text>
            </View>
            <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{memory.reason}</Text>
            <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{t("project.rsi.memoryMeta", {
              confidence: memory.confidence.toFixed(2),
              uses: memory.usageCount,
              seen: new Set(memory.seenDates).size,
              status: formatRsiStatus(memory.status, t),
            })}</Text>
            <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{t("project.rsi.memoryEvidence", { refs: memory.evidenceRefs.join(", ") || "—" })}</Text>
            <Pressable accessibilityRole="button" style={[styles.ghostButton, { borderColor: uiTheme.colors.border, alignSelf: "flex-start" }]} onPress={() => confirmPurge(memory.id, memory.scope)}>
              <Text style={[styles.ghostButtonText, { color: uiTheme.colors.text }]}>{t("project.rsi.delete")}</Text>
            </Pressable>
          </View>
        ))}
      </Section>

      <Section title={t("project.rsi.skillsTitle")} theme={uiTheme} styles={styles}>
        {data.skillProposals.length === 0 ? <Text style={[styles.emptyLine, { color: uiTheme.colors.muted }]}>{t("project.rsi.noOpportunities")}</Text> : null}
        {data.skillProposals.map((proposal) => (
          <View key={proposal.id} style={[styles.item, { borderColor: uiTheme.colors.border }]}>
            <View style={styles.itemHead}>
              <Text style={[styles.itemTitle, { color: uiTheme.colors.text }]}>{proposal.title}</Text>
              <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{formatRsiStatus(proposal.status, t)}</Text>
            </View>
            <Text style={[styles.body, { color: uiTheme.colors.text }]}>{proposal.rationale}</Text>
            {proposal.status === "awaiting-approval" ? (
              <View style={styles.actions}>
                <Pressable accessibilityRole="button" style={[styles.primaryButton, { backgroundColor: uiTheme.colors.accent }]} onPress={() => skill.mutate({ skillId: proposal.id, decision: "approve" })}>
                  <Text style={[styles.primaryButtonText, { color: uiTheme.colors.onAccent }]}>{t("project.rsi.approve")}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" style={[styles.ghostButton, { borderColor: uiTheme.colors.border }]} onPress={() => skill.mutate({ skillId: proposal.id, decision: "reject" })}>
                  <Text style={[styles.ghostButtonText, { color: uiTheme.colors.text }]}>{t("project.rsi.reject")}</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ))}
      </Section>

      <Section title={t("project.rsi.policiesTitle")} theme={uiTheme} styles={styles}>
        {data.policySuggestions.length === 0 ? <Text style={[styles.emptyLine, { color: uiTheme.colors.muted }]}>{t("project.rsi.noOpportunities")}</Text> : null}
        {data.policySuggestions.map((suggestion) => (
          <View key={suggestion.id} style={[styles.item, { borderColor: uiTheme.colors.border }]}>
            <View style={styles.itemHead}>
              <Text style={[styles.itemTitle, { color: uiTheme.colors.text }]}>{suggestion.expectedImpact}</Text>
              <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{formatRsiStatus(suggestion.status, t)}</Text>
            </View>
            <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{t("project.rsi.suggestionMeta", {
              status: formatRsiStatus(suggestion.status, t),
              risk: t(`project.risk.${suggestion.risk}`),
            })}</Text>
            {suggestion.status === "proposed" ? (
              <View style={styles.actions}>
                <Pressable accessibilityRole="button" style={[styles.primaryButton, { backgroundColor: uiTheme.colors.accent }]} onPress={() => policy.mutate({ suggestionId: suggestion.id, decision: "approve" })}>
                  <Text style={[styles.primaryButtonText, { color: uiTheme.colors.onAccent }]}>{t("project.rsi.approve")}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" style={[styles.ghostButton, { borderColor: uiTheme.colors.border }]} onPress={() => policy.mutate({ suggestionId: suggestion.id, decision: "reject" })}>
                  <Text style={[styles.ghostButtonText, { color: uiTheme.colors.text }]}>{t("project.rsi.reject")}</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ))}
      </Section>

      <Section title={t("project.rsi.maintenanceTitle")} theme={uiTheme} styles={styles}>
        {data.maintenanceRuns.length === 0 ? <Text style={[styles.emptyLine, { color: uiTheme.colors.muted }]}>{t("project.rsi.noOpportunities")}</Text> : null}
        {data.maintenanceRuns.map((run) => (
          <View key={run.id} style={[styles.item, { borderColor: uiTheme.colors.border }]}>
            <Text style={[styles.itemTitle, { color: uiTheme.colors.text }]}>{t("project.rsi.maintenanceHeading", {
              kind: t(`project.maintenanceKind.${run.kind}`),
              period: formatMaintenancePeriod(run.dateKey, locale, t),
            })}</Text>
            <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{t("project.rsi.maintenanceSummary", { status: formatRsiStatus(run.status, t), summary: run.summary })}</Text>
            <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{t("project.rsi.maintenanceCounts", {
              cleanup: run.cleanupCandidates.length,
              skills: run.skillProposalIds.length,
              upgrades: run.ruleUpgradeGoalIds.length,
              suggestions: run.policySuggestionIds.length,
            })}</Text>
          </View>
        ))}
      </Section>

      <Section title={t("project.rsi.auditTitle")} theme={uiTheme} styles={styles}>
        {[...data.events].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 12).map((event) => (
          <View key={event.id} style={[styles.item, { borderColor: uiTheme.colors.border }]}>
            <View style={styles.itemHead}>
              <Icon name="ShieldCheck" size={14} color={uiTheme.colors.accent} />
              <Text style={[styles.itemTitle, { color: uiTheme.colors.text }]}>{event.action}</Text>
            </View>
            <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{t("project.rsi.auditMeta", {
              date: formatDateTime(event.at, locale),
              actor: t(`auditActor.${event.actor}`),
              result: event.result,
            })}</Text>
          </View>
        ))}
      </Section>
    </ScrollView>
  );
}

function Section({ title, theme, styles, children }: SectionProps) {
  return (
    <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
      <View style={styles.panelHead}>
        <Text style={[styles.panelTitle, { color: theme.colors.text }]}>{title}</Text>
      </View>
      <View style={styles.panelBody}>{children}</View>
    </View>
  );
}

type SectionProps = {
  title: string;
  theme: GoalAgentTheme;
  styles: ReturnType<typeof createStyles>;
  children: React.ReactNode;
};

function Metric({ label, value, theme, styles }: MetricProps) {
  return (
    <View style={styles.metric}>
      <Text style={[styles.meta, { color: theme.colors.muted }]}>{label}</Text>
      <Text style={[styles.metricValue, { color: theme.colors.text }]}>{value}</Text>
    </View>
  );
}

type MetricProps = {
  label: string;
  value: string;
  theme: GoalAgentTheme;
  styles: ReturnType<typeof createStyles>;
};

function createStyles(theme: GoalAgentTheme) {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: theme.colors.background },
    content: { padding: 24, gap: 20, paddingBottom: 40 },
    centered: { flex: 1, alignItems: "center", justifyContent: "center" },
    pickerRow: { gap: 8 },
    pageHead: { flexDirection: "row", alignItems: "flex-start", gap: 16, flexWrap: "wrap" },
    pageCopy: { flex: 1, gap: 8, minWidth: 0 },
    title: { fontSize: 28, fontWeight: "600", lineHeight: 34 },
    subtitle: { fontSize: 13, lineHeight: 21, maxWidth: 506 },
    statusStrip: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16, flexDirection: "row", flexWrap: "wrap", gap: 16 },
    metric: { flexGrow: 1, flexBasis: 120, gap: 2 },
    metricValue: { fontSize: 20, fontWeight: "600" },
    panel: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, overflow: "hidden" },
    panelHead: { padding: 16, paddingBottom: 12, flexDirection: "row", alignItems: "center", gap: 8 },
    panelBody: { paddingHorizontal: 16, paddingBottom: 16, gap: 10 },
    panelTitle: { fontSize: 16, fontWeight: "600" },
    item: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 12, gap: 6 },
    itemHead: { flexDirection: "row", alignItems: "center", gap: 8 },
    itemTitle: { fontSize: 14, fontWeight: "600", flexShrink: 1 },
    body: { fontSize: 13, lineHeight: 20 },
    meta: { fontSize: 12, lineHeight: 18 },
    warning: { fontSize: 12, lineHeight: 18 },
    emptyLine: { fontSize: 12, lineHeight: 18, paddingVertical: 8 },
    actions: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
    input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, fontSize: 13, minHeight: 44 },
    primaryButton: { minHeight: 44, borderRadius: 10, paddingHorizontal: 16, alignItems: "center", justifyContent: "center" },
    primaryButtonText: { fontSize: 13, fontWeight: "600" },
    ghostButton: { minHeight: 44, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, alignItems: "center", justifyContent: "center" },
    ghostButtonText: { fontSize: 13, fontWeight: "600" },
    gateNote: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 11, padding: 15, flexDirection: "row", gap: 12, alignItems: "flex-start" },
    gateNoteCopy: { fontSize: 12, lineHeight: 20, flex: 1 },
    dot: { width: 7, height: 7, borderRadius: 4, marginTop: 5 },
    error: { fontSize: 13, lineHeight: 20 },
  });
}
