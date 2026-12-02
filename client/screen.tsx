import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginI18n, PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { mapLegacyProjectRpc, migrationStatusRpc } from "../shared/migration-rpc";
import { legacyMappingBanner, mappingTargets } from "./migration-view";
import { useMessages } from "./messages";
import type { WorkspaceSummary } from "../shared/workspace";
import { goalSnapshotRpc } from "../shared/snapshot";
import { GoalComposer } from "./goal-composer";
import { EvidenceView, ExecutionView, GoalsView, LearningView } from "./goal-views";
import { OverviewView } from "./overview-view";
import { SettingsScreen } from "./settings-screen";
import { freshestWorkspace } from "./rsi-view";
import { createGoalAgentTheme, type GoalAgentTheme } from "./theme";
import { useWorkspaceSelection } from "./use-workspace-selection";
import { WorkspacePicker } from "./workspace-picker";

type ViewId = "overview" | "goals" | "execution" | "evidence" | "learning" | "settings";

const navigation: Array<{ id: ViewId; icon: string }> = [
  { id: "overview", icon: "LayoutDashboard" },
  { id: "goals", icon: "Target" },
  { id: "execution", icon: "SquareTerminal" },
  { id: "evidence", icon: "ShieldCheck" },
  { id: "learning", icon: "MoonStar" },
  { id: "settings", icon: "Settings" },
];

export function GoalAgentScreen({ theme, layout, i18n }: PluginScreenProps & { i18n: PluginI18n }) {
  const { t } = useMessages();
  const snapshot = useRpc(goalSnapshotRpc);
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
  const [view, setView] = useState<ViewId>("overview");
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null);
  // A Workspace switch must not carry the previous scope into this screen: clear the Goal
  // selection immediately, and remount the composer/settings below so their drafts reset.
  useEffect(() => { setSelectedGoalId(null); }, [workspaceId]);
  const scopeKey = workspaceId ?? "none";
  const uiTheme = useMemo(() => createGoalAgentTheme(theme), [theme]);
  const styles = useMemo(() => createStyles(uiTheme, layout.compact), [uiTheme, layout.compact]);
  const refresh = () => { void query.refetch(); void client.invalidateQueries({ queryKey: ["goal-agent"] }); };
  const openGoal = (goalId: string) => { setSelectedGoalId(goalId); setView("goals"); };

  // Phase 4: a Workspace is the project boundary, so without one there is nothing to read. The
  // picker and the Legacy mapping banner stay reachable — an operator must be able to map legacy
  // records and pick a Workspace from this state.
  if (!workspaceId) {
    return (
      <View style={styles.root}>
        <View style={styles.main}>
          <View style={[styles.topbar, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.background }]}>
            <View style={styles.breadcrumb}><Text style={styles.breadcrumbCurrent}>{t("shell.brand")}</Text></View>
            <WorkspacePicker selection={workspaceSelection} theme={theme} />
            <View style={styles.spacer} />
          </View>
          <ScrollView style={styles.content} contentContainerStyle={styles.contentInner}>
            <LegacyMappingBanner workspaces={workspaceSelection.workspaces} theme={uiTheme} onMapped={refresh} />
            <View style={styles.error}>
              <Text style={styles.errorText}>{t("shell.selectWorkspace")}</Text>
              <Text style={styles.meta}>{t("shell.selectWorkspaceDetail")}</Text>
            </View>
          </ScrollView>
        </View>
      </View>
    );
  }

  if (query.isPending) return <View style={{ flex: 1, justifyContent: "center" }}><Loading /></View>;
  if (query.isError) return <View style={styles.error}><Text style={styles.errorText}>{t("shell.readError")}</Text><Text style={styles.meta}>{String(query.error)}</Text><Pressable accessibilityRole="button" onPress={refresh} style={styles.secondaryButton}><Text style={styles.buttonText}>{t("shell.retry")}</Text></Pressable></View>;

  const data = query.data;
  const shared = { data, theme: uiTheme, compact: layout.compact, selectedGoalId, onSelectGoal: setSelectedGoalId, onChanged: refresh };
  const scopeTitle = workspaceSelection.workspace?.title ?? workspaceId;
  const scopeNote = workspaceSelection.workspace?.projectDisplayName || workspaceSelection.workspace?.paseoProjectId || t("shell.loading");

  return (
    <View style={styles.root}>
      {!layout.compact ? (
        <View style={[styles.sidebar, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.surface }]}>
          <View style={styles.brand}><View style={[styles.brandMark, { backgroundColor: uiTheme.colors.accent }]}><Text style={[styles.brandMarkText, { color: uiTheme.colors.onAccent }]}>G</Text></View><View style={styles.brandCopy}><Text style={styles.brandName}>{t("shell.brand")}</Text><Text style={styles.meta}>{t("shell.tagline")}</Text></View></View>
          <View style={[styles.project, { backgroundColor: uiTheme.colors.control, borderColor: uiTheme.colors.border }]}><Icon name="FolderGit2" size={16} color={uiTheme.colors.muted} /><View style={styles.projectCopy}><Text style={styles.projectName}>{scopeTitle}</Text><Text style={styles.meta}>{scopeNote}</Text></View></View>
          <View style={styles.nav}>{navigation.map((item) => <Pressable key={item.id} accessibilityRole="button" accessibilityState={{ selected: view === item.id }} onPress={() => setView(item.id)} style={[styles.navItem, { backgroundColor: view === item.id ? uiTheme.colors.control : "transparent" }]}><Icon name={item.icon} size={16} color={view === item.id ? uiTheme.colors.accent : uiTheme.colors.muted} /><Text style={[styles.navLabel, { color: view === item.id ? uiTheme.colors.text : uiTheme.colors.muted }]}>{t(`nav.${item.id}`)}</Text></Pressable>)}</View>
          <View style={styles.sidebarFoot}><View style={styles.modeRow}><View style={[styles.liveDot, { backgroundColor: uiTheme.colors.success }]} /><Text style={styles.meta}>{t("shell.hostTheme")}</Text></View><Text style={styles.meta}>{t("shell.hostThemeDetail")}</Text></View>
        </View>
      ) : null}
      <View style={styles.main}>
        <View style={[styles.topbar, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.background }]}>
          <View style={styles.breadcrumb}><Text style={styles.meta}>{scopeTitle}</Text><Text style={styles.meta}>/</Text><Text style={styles.breadcrumbCurrent}>{t(`nav.${view}`)}</Text></View>
          <WorkspacePicker selection={workspaceSelection} theme={theme} />
          <View style={styles.spacer} />
          <GoalComposer key={`composer-${scopeKey}`} workspaceId={workspaceId} workspace={freshestWorkspace(data.workspace, workspaceSelection.workspace)} onGoalChanged={refresh} theme={uiTheme} />
        </View>
        <ScrollView style={styles.content} contentContainerStyle={styles.contentInner}>
          <LegacyMappingBanner workspaces={workspaceSelection.workspaces} theme={uiTheme} onMapped={refresh} />
          {view === "overview" ? <OverviewView data={data} theme={uiTheme} compact={layout.compact} onOpenGoal={openGoal} /> : null}
          {view === "goals" ? <GoalsView {...shared} /> : null}
          {view === "execution" ? <ExecutionView {...shared} onOpenGoal={openGoal} /> : null}
          {view === "evidence" ? <EvidenceView {...shared} /> : null}
          {view === "learning" ? <LearningView {...shared} /> : null}
          {view === "settings" ? <SettingsScreen key={`settings-${scopeKey}`} theme={theme} layout={layout} i18n={i18n} embedded workspaceId={workspaceId} workspaceConfig={workspaceSelection.config} /> : null}
        </ScrollView>
        {layout.compact ? <View style={[styles.bottomNav, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.surface }]}>{navigation.map((item) => <Pressable key={item.id} accessibilityRole="button" accessibilityState={{ selected: view === item.id }} onPress={() => setView(item.id)} style={styles.bottomItem}><Icon name={item.icon} size={16} color={view === item.id ? uiTheme.colors.accent : uiTheme.colors.muted} /><Text numberOfLines={1} style={[styles.bottomLabel, { color: view === item.id ? uiTheme.colors.text : uiTheme.colors.muted }]}>{t(item.id === "learning" ? "nav.compactLearning" : `nav.${item.id}`)}</Text></Pressable>)}</View> : null}
      </View>
    </View>
  );
}

/**
 * Legacy mapping banner. The migration never guesses an ambiguous owner, so every legacy project it
 * left unmapped is surfaced here with an explicit Workspace picker — there is deliberately no
 * "map automatically" action. The journal `revision` the operator saw is sent with the decision, so
 * a concurrent migration run invalidates it instead of silently re-owning records.
 *
 * The picker lists *every* Workspace, not a shortlist: `migrationStatusRpc` does not expose the
 * journal's ambiguous candidates, so the copy must not imply it does. Rendering rules and copy live
 * in `client/migration-view.ts` so they are unit-testable; both server-enforced restrictions
 * (bound-only, one legacy project per Workspace) are surfaced per row.
 */
function LegacyMappingBanner({ workspaces, theme, onMapped }: { workspaces: WorkspaceSummary[]; theme: GoalAgentTheme; onMapped: () => void }) {
  const { t } = useMessages();
  const statusRpc = useRpc(migrationStatusRpc);
  const mapRpc = useRpc(mapLegacyProjectRpc);
  const client = useQueryClient();
  const toast = useToast();
  const [openFor, setOpenFor] = useState<string | null>(null);

  const status = useQuery({ queryKey: ["goal-agent", "migration", "status"], queryFn: () => statusRpc({}), refetchInterval: 60_000 });
  const map = useMutation({
    mutationFn: (input: { legacyProjectId: string; workspaceId: string; revision: string }) => mapRpc(input),
    onSuccess: (result, input) => {
      setOpenFor(null);
      toast.show(t("migration.mapped", { project: input.legacyProjectId, workspace: input.workspaceId }));
      client.setQueryData(["goal-agent", "migration", "status"], result);
      void client.invalidateQueries({ queryKey: ["goal-agent", "migration", "status"] });
      onMapped();
    },
    onError: (error) => toast.error(String(error)),
  });

  const banner = legacyMappingBanner(status.data, t);
  if (!banner) return null;
  const targets = mappingTargets(workspaces, banner.mapped, t);
  const workspaceById = new Map(workspaces.map((workspace) => [workspace.workspaceId, workspace]));

  return (
    <View style={[bannerStyles.banner, { borderColor: theme.colors.warning, backgroundColor: theme.colors.surface }]}>
      <View style={bannerStyles.bannerHeading}>
        <Icon name="TriangleAlert" size={16} color={theme.colors.warning} />
        <Text style={[bannerStyles.bannerTitle, { color: theme.colors.text }]}>{banner.title}</Text>
      </View>
      <Text style={[bannerStyles.meta, { color: theme.colors.muted }]}>{banner.detail}</Text>
      {banner.unowned.length ? (
        <View style={bannerStyles.bannerBody}>
          <Text style={[bannerStyles.bannerProject, { color: theme.colors.text }]}>{banner.unownedTitle}</Text>
          <Text style={[bannerStyles.meta, { color: theme.colors.muted }]}>{banner.unownedDetail}</Text>
          {banner.unowned.map((record) => (
            <View key={`${record.kind}:${record.id}`} style={bannerStyles.bannerRow}>
              <Text numberOfLines={1} style={[bannerStyles.bannerProject, { color: theme.colors.text }]}>{record.title}</Text>
              <Text style={[bannerStyles.meta, { color: theme.colors.muted }]}>
                {t("migration.unownedMeta", { kind: t(record.kind === "proposal" ? "migration.unownedProposal" : "migration.unownedApproval"), status: record.status, id: record.id })}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {banner.unmapped.map((legacyProjectId) => (
        <View key={legacyProjectId} style={bannerStyles.bannerRow}>
          <Text numberOfLines={1} style={[bannerStyles.bannerProject, { color: theme.colors.text }]}>{legacyProjectId}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("migration.mapProjectToWorkspace", { project: legacyProjectId })}
            onPress={() => setOpenFor(legacyProjectId)}
            style={[bannerStyles.secondaryButton, { borderColor: theme.colors.border }]}
          >
            <Text style={[bannerStyles.buttonText, { color: theme.colors.text }]}>{t("migration.mapToWorkspace")}</Text>
          </Pressable>
        </View>
      ))}

      <Modal
        open={openFor !== null}
        onOpenChange={(next) => { if (!next) setOpenFor(null); }}
        title={openFor ? t("migration.mapProject", { project: openFor }) : t("migration.mapLegacyProject")}
        icon={<Icon name="FolderGit2" size={18} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <View style={bannerStyles.bannerBody}>
            <Text style={[bannerStyles.meta, { color: theme.colors.muted }]}>{banner.pickerDetail}</Text>
            {targets.length === 0 ? <Text style={[bannerStyles.meta, { color: theme.colors.muted }]}>{t("migration.noWorkspaces")}</Text> : null}
            {targets.map((target) => (
              <Pressable
                key={target.workspaceId}
                accessibilityRole="button"
                accessibilityLabel={t("migration.mapTo", { workspace: target.title })}
                accessibilityState={{ disabled: !target.selectable || map.isPending }}
                accessibilityHint={target.reason ?? undefined}
                disabled={!target.selectable || map.isPending}
                onPress={() => openFor && map.mutate({ legacyProjectId: openFor, workspaceId: target.workspaceId, revision: banner.revision })}
                style={[bannerStyles.bannerOption, { borderColor: theme.colors.border, opacity: target.selectable && !map.isPending ? 1 : 0.5 }]}
              >
                <Text numberOfLines={1} style={[bannerStyles.bannerProject, { color: theme.colors.text }]}>{target.title}</Text>
                <Text numberOfLines={1} style={[bannerStyles.meta, { color: theme.colors.muted }]}>
                  {workspaceById.get(target.workspaceId)?.projectDisplayName || workspaceById.get(target.workspaceId)?.paseoProjectId || t("migration.unknownProject")} · {workspaceById.get(target.workspaceId)?.directory || t("migration.noDirectory")}
                </Text>
                {target.reason ? <Text style={[bannerStyles.meta, { color: theme.colors.warning }]}>{target.reason}</Text> : null}
              </Pressable>
            ))}
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

function createStyles(theme: ReturnType<typeof createGoalAgentTheme>, compact: boolean) {
  return StyleSheet.create({
    root: { flex: 1, flexDirection: compact ? "column" : "row", backgroundColor: theme.colors.background },
    sidebar: { width: 240, borderRightWidth: StyleSheet.hairlineWidth, padding: 16, gap: 24 },
    brand: { flexDirection: "row", alignItems: "center", gap: 8 },
    brandMark: { width: 32, height: 32, borderRadius: 9, alignItems: "center", justifyContent: "center" },
    brandMarkText: { fontSize: 16, fontWeight: "600" },
    brandCopy: { flex: 1, gap: 2 }, brandName: { color: theme.colors.text, fontSize: 16, fontWeight: "600" },
    project: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, flexDirection: "row", alignItems: "center", gap: 8 }, projectCopy: { flex: 1, gap: 2 }, projectName: { color: theme.colors.text, fontSize: 13, fontWeight: "600" },
    nav: { gap: 4 }, navItem: { minHeight: 36, borderRadius: 8, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", gap: 8 }, navLabel: { fontSize: 14, fontWeight: "500" },
    sidebarFoot: { marginTop: "auto", gap: 8 }, modeRow: { flexDirection: "row", alignItems: "center", gap: 8 }, liveDot: { width: 7, height: 7, borderRadius: 4 },
    main: { flex: 1, minWidth: 0 }, topbar: { minHeight: 64, borderBottomWidth: StyleSheet.hairlineWidth, paddingHorizontal: compact ? 16 : 24, flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap", rowGap: 8 }, breadcrumb: { flexDirection: "row", gap: 8, alignItems: "center", minWidth: 0 }, breadcrumbCurrent: { color: theme.colors.text, fontSize: 13, fontWeight: "600" }, spacer: { flex: 1 },
    content: { flex: 1, backgroundColor: theme.colors.background }, contentInner: { paddingBottom: 40 },
    bottomNav: { borderTopWidth: StyleSheet.hairlineWidth, flexDirection: "row", paddingHorizontal: 4, paddingBottom: 4 }, bottomItem: { flex: 1, minHeight: 52, alignItems: "center", justifyContent: "center", gap: 3 }, bottomLabel: { fontSize: 12, textAlign: "center" },
    error: { flex: 1, padding: 24, gap: 12, justifyContent: "center" }, errorText: { color: theme.colors.text, fontSize: 18, fontWeight: "600" }, meta: { color: theme.colors.muted, fontSize: 12, lineHeight: 18 }, secondaryButton: { minHeight: 44, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, backgroundColor: theme.colors.surface, paddingHorizontal: 16, alignItems: "center", justifyContent: "center", alignSelf: "flex-start" }, buttonText: { color: theme.colors.text, fontSize: 13, fontWeight: "600" },
  });
}

/** Theme-independent layout for the legacy mapping banner; colors are applied inline per render. */
const bannerStyles = StyleSheet.create({
  banner: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 16, margin: 16, gap: 8 },
  bannerHeading: { flexDirection: "row", alignItems: "center", gap: 8 },
  bannerTitle: { fontSize: 14, fontWeight: "600", flexShrink: 1 },
  bannerRow: { flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap", rowGap: 8 },
  bannerProject: { fontSize: 13, fontWeight: "600", flexShrink: 1, flexGrow: 1 },
  bannerBody: { gap: 8 },
  bannerOption: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 10, gap: 4 },
  meta: { fontSize: 12, lineHeight: 18 },
  secondaryButton: { minHeight: 36, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, alignItems: "center", justifyContent: "center" },
  buttonText: { fontSize: 12, fontWeight: "600" },
});
