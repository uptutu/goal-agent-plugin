import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginI18n, PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { mapLegacyProjectRpc, migrationStatusRpc } from "../shared/migration-rpc";
import type { ProjectSummary } from "../shared/project";
import { goalSnapshotRpc } from "../shared/snapshot";
import { GoalComposer } from "./goal-composer";
import { EvidenceView, ExecutionView, GoalsView, LearningView } from "./goal-views";
import { legacyMappingBanner, mappingTargets } from "./migration-view";
import { useMessages } from "./messages";
import { OverviewView } from "./overview-view";
import { usesBottomBar, usesIconRail, useContainerLayout } from "./responsive";
import { freshestProject } from "./rsi-view";
import { SettingsScreen } from "./settings-screen";
import { SetupCard } from "./setup-card";
import { createGoalAgentTheme, type GoalAgentTheme } from "./theme";
import { ProjectPicker } from "./project-picker";
import { useProjectSelection } from "./use-project-selection";
import { clarificationPollInterval } from "./clarification-state";
import { ProjectWorkflowCard } from "./project-workflow-card";
import { visibleGoals } from "./goal-list";
import { goalAttemptEvidence } from "./goal-attempt-evidence";
import { selectCurrentGoal } from "./goal-view";

type ViewId = "overview" | "goals" | "execution" | "evidence" | "learning" | "settings";

const navigation: Array<{ id: ViewId; icon: string }> = [
  { id: "overview", icon: "LayoutDashboard" },
  { id: "goals", icon: "Target" },
  { id: "execution", icon: "SquareTerminal" },
  { id: "evidence", icon: "ShieldCheck" },
  { id: "learning", icon: "MoonStar" },
  { id: "settings", icon: "Settings" },
];

/**
 * The console shell.
 *
 * The shell reproduces the UIUX prototype's frame: a 240px sidebar with the brand, the project
 * switch, six navigation entries, and the automation-mode card; a 66px topbar with the
 * breadcrumb and the primary "create goal" action; and a padded content column.
 *
 * The frame is container-driven, not window-driven. The host owns the panel width, and a panel
 * can be narrow inside a wide window and wide inside a narrow one, so the layout follows the
 * measured container width through the prototype's own three breakpoints:
 *
 - at most 1080 the 240px sidebar collapses into a 68px icon rail;
 - at most 820 the two-column page grids fold into one column;
 - at most 620 the sidebar is replaced by a six-item bottom bar.
 *
 * The prototype's theme toggle and notification buttons are deliberately not rendered: the host
 * owns theme and notifications, so a plugin-side copy of those controls would be a fake.
 */
export function GoalAgentScreen({ theme, layout, i18n }: PluginScreenProps & { i18n: PluginI18n }) {
  const { t } = useMessages();
  const snapshot = useRpc(goalSnapshotRpc);
  const client = useQueryClient();
  const selection = useProjectSelection();
  const scope = selection.selectedScope;
  const { mode, onLayout, containerStyle } = useContainerLayout();
  const query = useQuery({
    queryKey: ["goal-agent", "snapshot", scope],
    queryFn: () => snapshot({ workspaceId: scope! }),
    refetchInterval: (currentQuery) => clarificationPollInterval(currentQuery.state.data?.goals ?? []),
    // Every snapshot is Project-scoped, so there is nothing to read before a Project is selected.
    // Selection-gated too: never paint a scoped read before the Project binding (and its
    // `configured` overlay) has completed, so the first paint cannot flash `configured: false`.
    enabled: Boolean(scope) && !selection.selectPending,
  });
  const [view, setView] = useState<ViewId>("overview");
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null);
  // A Project switch must not carry the previous scope into this screen: clear the Goal
  // selection immediately, and remount the composer/settings below so their drafts reset.
  useEffect(() => { setSelectedGoalId(null); }, [scope]);
  const scopeKey = scope ?? "none";
  const uiTheme = useMemo(() => createGoalAgentTheme(theme), [theme]);
  const styles = useMemo(() => createStyles(uiTheme, mode), [uiTheme, mode]);
  const refresh = () => { void query.refetch(); void client.invalidateQueries({ queryKey: ["goal-agent"] }); };
  const openGoal = (goalId: string) => { setSelectedGoalId(goalId); setView("goals"); };

  const data = query.data;
  const projectTitle = selection.project?.title ?? scope ?? t("projects.noneSelected");

  const navCounts = useMemo(() => {
    if (!data) return { goals: 0, evidence: 0 };
    const selectedGoal = data.goals.find((goal) => goal.id === selectedGoalId) ?? selectCurrentGoal(data.goals);
    const currentEvidence = selectedGoal
      ? goalAttemptEvidence(selectedGoal.id, data.executions, data.evidence).current?.evidence ?? []
      : [];
    return {
      goals: visibleGoals(data.goals).length,
      evidence: currentEvidence.filter((item) => item.required && item.status !== "passed").length,
    };
  }, [data, selectedGoalId]);

  const showSidebar = !usesBottomBar(mode);
  const railMode = usesIconRail(mode);

  return (
    <View nativeID="goal-agent-root" style={[styles.root, containerStyle]} onLayout={onLayout}>
      {showSidebar ? (
        railMode
          ? <IconRail view={view} onSelect={setView} selection={selection} theme={uiTheme} styles={styles} />
          : <Sidebar view={view} onSelect={setView} selection={selection} theme={uiTheme} styles={styles} counts={navCounts} />
      ) : null}
      <View style={styles.main}>
        <View nativeID="goal-agent-topbar" style={[styles.topbar, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.background }]}>
          {mode === "mobile" ? null : (
            <View style={styles.breadcrumb}>
              <Text numberOfLines={1} style={[styles.breadcrumbProject, { color: uiTheme.colors.muted }]}>{projectTitle}</Text>
              <Text style={[styles.breadcrumbSlash, { color: uiTheme.colors.muted }]}>/</Text>
              <Text style={[styles.breadcrumbCurrent, { color: uiTheme.colors.text }]}>{t(`nav.${view}`)}</Text>
            </View>
          )}
          <View style={styles.spacer} />
          {mode === "mobile" ? <ProjectPicker selection={selection} theme={uiTheme} variant="topbar" /> : null}
          {scope ? (
            <GoalComposer
              key={`composer-${scopeKey}`}
              scope={scope}
              project={freshestProject(data?.project ?? null, selection.project)}
              onGoalChanged={refresh}
              theme={uiTheme}
              compact={mode === "mobile"}
            />
          ) : null}
        </View>
        <ScrollView nativeID="goal-agent-content" style={styles.content} contentContainerStyle={styles.contentInner}>
          <LegacyMappingBanner projects={selection.projects} theme={uiTheme} onMapped={refresh} />
          {scope ? <ProjectWorkflowCard scope={scope} theme={uiTheme} onInitialized={() => { refresh(); setView("goals"); }} /> : null}
          {!scope && view === "settings" ? (
            <SettingsScreen
              key="settings-host"
              theme={theme}
              layout={layout}
              i18n={i18n}
              embedded
              mode={mode}
              onOpenView={(next) => setView(next)}
            />
          ) : !scope ? (
            <NoProjectSelected theme={uiTheme} styles={styles} />
          ) : query.isPending ? (
            <View style={styles.centered}><Loading /></View>
          ) : query.isError && !data ? (
            <View style={styles.error}>
              <Text style={styles.errorText}>{t("shell.readError")}</Text>
              <Text style={styles.meta}>{String(query.error)}</Text>
              <Pressable accessibilityRole="button" onPress={refresh} style={styles.secondaryButton}>
                <Text style={styles.buttonText}>{t("shell.retry")}</Text>
              </Pressable>
            </View>
          ) : !data ? null : (
            <>
              {query.isError ? (
                <View accessibilityLiveRegion="polite" style={[styles.refreshWarning, { borderColor: uiTheme.colors.warning }]}>
                  <Text style={[styles.meta, { color: uiTheme.colors.text }]}>{t("shell.refreshFailed")}</Text>
                  <Text style={[styles.meta, { color: uiTheme.colors.muted }]}>{t("shell.showingLastSnapshot")}</Text>
                  <Pressable accessibilityRole="button" onPress={refresh} style={styles.secondaryButton}>
                    <Text style={styles.buttonText}>{t("shell.retry")}</Text>
                  </Pressable>
                </View>
              ) : null}
              {view === "overview" ? (
                <OverviewView
                  data={data}
                  theme={uiTheme}
                  mode={mode}
                  automationMode={selection.config?.automationMode ?? null}
                  vetoWindowMinutes={selection.config?.vetoWindowMinutes ?? null}
                  rsiCooldownMinutes={selection.config?.rsiCooldownMinutes ?? null}
                  onOpenGoal={openGoal}
                  onSelectGoal={setSelectedGoalId}
                  onOpenView={setView}
                />
              ) : view === "goals" ? (
                <GoalsView data={data} theme={uiTheme} mode={mode} selectedGoalId={selectedGoalId} onSelectGoal={setSelectedGoalId} onChanged={refresh} />
              ) : view === "execution" ? (
                <ExecutionView data={data} theme={uiTheme} mode={mode} selectedGoalId={selectedGoalId} onSelectGoal={setSelectedGoalId} onChanged={refresh} onOpenGoal={openGoal} onOpenView={setView} />
              ) : view === "evidence" ? (
                <EvidenceView data={data} theme={uiTheme} mode={mode} selectedGoalId={selectedGoalId} onSelectGoal={setSelectedGoalId} onChanged={refresh} onOpenView={setView} />
              ) : view === "learning" ? (
                <LearningView data={data} theme={uiTheme} mode={mode} selectedGoalId={selectedGoalId} onSelectGoal={setSelectedGoalId} onChanged={refresh} onOpenView={setView} />
              ) : view === "settings" ? (
                <SettingsScreen
                  key={`settings-${scopeKey}`}
                  theme={theme}
                  layout={layout}
                  i18n={i18n}
                  embedded
                  mode={mode}
                  onOpenView={(next) => setView(next)}
                />
              ) : null}
            </>
          )}
        </ScrollView>
        {usesBottomBar(mode) ? (
          <View style={[styles.bottomNav, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.surface }]}>
            {navigation.map((item) => (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                accessibilityLabel={t(`nav.${item.id}`)}
                accessibilityState={{ selected: view === item.id }}
                onPress={() => setView(item.id)}
                style={styles.bottomItem}
              >
                <Icon name={item.icon} size={18} color={view === item.id ? uiTheme.colors.accent : uiTheme.colors.muted} />
                <Text numberOfLines={1} style={[styles.bottomLabel, { color: view === item.id ? uiTheme.colors.accent : uiTheme.colors.muted }]}>
                  {t(item.id === "learning" ? "nav.compactLearning" : `nav.${item.id}`)}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}

/**
 * The 240px sidebar: brand, project switch, navigation, and the automation-mode card.
 *
 * The project switch is the prototype's project-switch button, so the Project boundary is
 * visible where the prototype puts it instead of in a separate dropdown.
 */
function Sidebar({ view, onSelect, selection, theme, styles, counts }: {
  view: ViewId;
  onSelect: (view: ViewId) => void;
  selection: ReturnType<typeof useProjectSelection>;
  theme: GoalAgentTheme;
  styles: ReturnType<typeof createStyles>;
  counts: { goals: number; evidence: number };
}) {
  const { t } = useMessages();
  const mode = selection.config?.automationMode;
  return (
    <View nativeID="goal-agent-sidebar" style={[styles.sidebar, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
      <View style={styles.brand}>
        <View style={[styles.brandMark, { backgroundColor: theme.colors.accent }]}>
          <Text style={[styles.brandMarkText, { color: theme.colors.onAccent }]}>G</Text>
        </View>
        <View style={styles.brandCopy}>
          <Text numberOfLines={1} style={[styles.brandName, { color: theme.colors.text }]}>{t("shell.brand")}</Text>
          <Text numberOfLines={1} style={styles.meta}>{t("shell.tagline")}</Text>
        </View>
      </View>
      <ProjectPicker selection={selection} theme={theme} variant="sidebar" />
      <View style={styles.nav}>
        {navigation.map((item) => (
          <Pressable
            key={item.id}
            accessibilityRole="button"
            accessibilityLabel={t(`nav.${item.id}`)}
            accessibilityState={{ selected: view === item.id }}
            onPress={() => onSelect(item.id)}
            style={[styles.navItem, { backgroundColor: view === item.id ? theme.colors.control : "transparent" }]}
          >
            <Icon name={item.icon} size={18} color={view === item.id ? theme.colors.accent : theme.colors.muted} />
            <Text numberOfLines={1} style={[styles.navLabel, { color: view === item.id ? theme.colors.accent : theme.colors.muted }]}>{t(`nav.${item.id}`)}</Text>
            {item.id === "goals" && counts.goals > 0 ? <Text style={[styles.navCount, { color: theme.colors.muted }]}>{counts.goals}</Text> : null}
            {item.id === "evidence" && counts.evidence > 0 ? <Text style={[styles.navCount, { color: theme.colors.muted }]}>{counts.evidence}</Text> : null}
          </Pressable>
        ))}
      </View>
      <View style={styles.sidebarFoot}>
        <View style={[styles.modeCard, { borderColor: theme.colors.border }]}>
          <View style={styles.modeLine}>
            <View style={styles.modeNameRow}>
              <View style={[styles.liveDot, { backgroundColor: theme.colors.success }]} />
              <Text numberOfLines={1} style={[styles.modeName, { color: theme.colors.text }]}>{mode ?? t("overview.automationModeUnknown")}</Text>
            </View>
            <Text style={[styles.modeBadge, { color: theme.colors.success }]}>{t("status.passed")}</Text>
          </View>
          <Text style={styles.modeHelp}>{t("shell.hostThemeDetail")}</Text>
        </View>
      </View>
    </View>
  );
}

/**
 * The 68px icon rail shown at 1080 and below.
 *
 * The prototype collapses the sidebar into an icon rail: the brand copy, project meta, nav
 * labels, nav counts, the mode card, and the user copy are hidden. Only the brand mark, the
 * project glyph, the navigation icons, and the avatar remain.
 */
function IconRail({ view, onSelect, selection, theme, styles }: {
  view: ViewId;
  onSelect: (view: ViewId) => void;
  selection: ReturnType<typeof useProjectSelection>;
  theme: GoalAgentTheme;
  styles: ReturnType<typeof createStyles>;
}) {
  const { t } = useMessages();
  return (
    <View nativeID="goal-agent-sidebar" style={[styles.rail, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
      <View style={[styles.brandMark, { backgroundColor: theme.colors.accent }]}>
        <Text style={[styles.brandMarkText, { color: theme.colors.onAccent }]}>G</Text>
      </View>
      <View style={styles.railProject}>
        <ProjectPicker selection={selection} theme={theme} variant="rail" />
      </View>
      <View style={styles.nav}>
        {navigation.map((item) => (
          <Pressable
            key={item.id}
            accessibilityRole="button"
            accessibilityLabel={t(`nav.${item.id}`)}
            accessibilityState={{ selected: view === item.id }}
            onPress={() => onSelect(item.id)}
            style={[styles.railItem, { backgroundColor: view === item.id ? theme.colors.control : "transparent" }]}
          >
            <Icon name={item.icon} size={18} color={view === item.id ? theme.colors.accent : theme.colors.muted} />
          </Pressable>
        ))}
      </View>
      <View style={styles.railFoot}>
        <View style={[styles.avatar, { borderColor: theme.colors.border, backgroundColor: theme.colors.control }]}>
          <Text style={[styles.avatarText, { color: theme.colors.muted }]}>P</Text>
        </View>
      </View>
    </View>
  );
}

/**
 * The empty state shown before a Project is selected.
 *
 * The Legacy mapping banner stays reachable from here: an operator must be able to map legacy
 * records onto a Project even when no Project is selected yet. The standalone Host settings entry
 * is a separate host screen and stays reachable regardless.
 */
function NoProjectSelected({ theme, styles }: { theme: GoalAgentTheme; styles: ReturnType<typeof createStyles> }) {
  const { t } = useMessages();
  return (
    <View style={styles.emptyColumn}>
      <SetupCard theme={theme} />
      <View style={[styles.emptyCard, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        <Icon name="FolderGit2" size={20} color={theme.colors.muted} />
        <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>{t("shell.selectProject")}</Text>
        <Text style={[styles.emptyDetail, { color: theme.colors.muted }]}>{t("shell.selectProjectDetail")}</Text>
      </View>
    </View>
  );
}

/**
 * Legacy mapping banner.
 *
 * The migration never guesses an ambiguous owner, so every legacy project it left unmapped is
 * surfaced here with an explicit Project picker: there is deliberately no "map automatically"
 * action. The journal revision the operator saw is sent with the decision, so a concurrent
 * migration run invalidates it instead of silently re-owning records.
 *
 * The picker lists every Project, not a shortlist: the migration status RPC does not expose the
 * journal's ambiguous candidates, so the copy must not imply it does. Rendering rules and copy
 * live in `client/migration-view.ts` so they are unit-testable; both server-enforced restrictions
 * (bound-only, one legacy project per Project) are surfaced per row.
 */
function LegacyMappingBanner({ projects, theme, onMapped }: { projects: ProjectSummary[]; theme: GoalAgentTheme; onMapped: () => void }) {
  const { t } = useMessages();
  const statusRpc = useRpc(migrationStatusRpc);
  const mapRpc = useRpc(mapLegacyProjectRpc);
  const client = useQueryClient();
  const toast = useToast();
  const [openFor, setOpenFor] = useState<string | null>(null);

  const status = useQuery({ queryKey: ["goal-agent", "migration", "status"], queryFn: () => statusRpc({}), refetchInterval: 60_000 });
  const map = useMutation({
    mutationFn: (input: { legacyProjectId: string; scope: string; revision: string }) => mapRpc(input),
    onSuccess: (result, input) => {
      setOpenFor(null);
      toast.show(t("migration.mapped", { legacy: input.legacyProjectId, project: input.scope }));
      client.setQueryData(["goal-agent", "migration", "status"], result);
      void client.invalidateQueries({ queryKey: ["goal-agent", "migration", "status"] });
      onMapped();
    },
    onError: (error) => toast.error(String(error)),
  });

  const banner = legacyMappingBanner(status.data, t);
  if (!banner) return null;
  const targets = mappingTargets(projects, banner.owners, t);
  const projectByScope = new Map(projects.map((project) => [project.scope, project]));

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
                {t("migration.unownedMeta", { kind: t(`migration.unownedKind.${record.kind}`), status: record.status, id: record.id })}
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
            accessibilityLabel={t("migration.mapProjectToProject", { project: legacyProjectId })}
            onPress={() => setOpenFor(legacyProjectId)}
            style={[bannerStyles.secondaryButton, { borderColor: theme.colors.border }]}
          >
            <Text style={[bannerStyles.buttonText, { color: theme.colors.text }]}>{t("migration.mapToProject")}</Text>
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
            {targets.length === 0 ? <Text style={[bannerStyles.meta, { color: theme.colors.muted }]}>{t("migration.noProjects")}</Text> : null}
            {targets.map((target) => (
              <Pressable
                key={target.scope}
                accessibilityRole="button"
                accessibilityLabel={t("migration.mapTo", { project: target.title })}
                accessibilityState={{ disabled: !target.selectable || map.isPending }}
                accessibilityHint={target.reason ?? undefined}
                disabled={!target.selectable || map.isPending}
                onPress={() => openFor && map.mutate({ legacyProjectId: openFor, scope: target.scope, revision: banner.revision })}
                style={[bannerStyles.bannerOption, { borderColor: theme.colors.border, opacity: target.selectable && !map.isPending ? 1 : 0.5 }]}
              >
                <Text numberOfLines={1} style={[bannerStyles.bannerProject, { color: theme.colors.text }]}>{target.title}</Text>
                <Text numberOfLines={1} style={[bannerStyles.meta, { color: theme.colors.muted }]}>
                  {projectByScope.get(target.scope)?.branch || t("migration.unknownProject")} · {projectByScope.get(target.scope)?.directory || t("migration.noDirectory")}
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

function createStyles(theme: ReturnType<typeof createGoalAgentTheme>, mode: "wide" | "tablet" | "compact" | "mobile") {
  const mobile = mode === "mobile";
  return StyleSheet.create({
    root: { flex: 1, flexDirection: mobile ? "column" : "row", backgroundColor: theme.colors.background },
    // Sidebar: 240px, 16px padding, 24px gaps (prototype `.sidebar`).
    sidebar: { width: 240, borderRightWidth: StyleSheet.hairlineWidth, padding: 16, gap: 24 },
    brand: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 8, paddingVertical: 4 },
    brandMark: { width: 30, height: 30, borderRadius: 9, alignItems: "center", justifyContent: "center" },
    brandMarkText: { fontSize: 16, fontWeight: "600" },
    brandCopy: { flex: 1, gap: 2, minWidth: 0 },
    brandName: { fontSize: 15, fontWeight: "600" },
    nav: { gap: 4 },
    navItem: { minHeight: 36, borderRadius: 10, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", gap: 8 },
    navLabel: { fontSize: 14, fontWeight: "500", flexShrink: 1 },
    navCount: { marginLeft: "auto", fontSize: 12, fontWeight: "600" },
    sidebarFoot: { marginTop: "auto" },
    modeCard: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 16, paddingHorizontal: 8, gap: 8 },
    modeLine: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
    modeNameRow: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 },
    modeName: { fontSize: 12, fontWeight: "600" },
    modeBadge: { fontSize: 12, fontWeight: "600" },
    modeHelp: { color: theme.colors.muted, fontSize: 12, lineHeight: 18 },
    liveDot: { width: 7, height: 7, borderRadius: 4 },
    // Icon rail: 68px, centered, labels hidden (prototype 1080px container query).
    rail: { width: 68, borderRightWidth: StyleSheet.hairlineWidth, paddingVertical: 20, paddingHorizontal: 10, alignItems: "center", gap: 20 },
    railProject: { alignItems: "center" },
    railItem: { width: 44, height: 44, borderRadius: 10, alignItems: "center", justifyContent: "center" },
    railFoot: { marginTop: "auto" },
    avatar: { width: 28, height: 28, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
    avatarText: { fontSize: 12 },
    // Topbar: 66px, 24px horizontal padding (58px / 15px at 620).
    main: { flex: 1, minWidth: 0 },
    topbar: {
      minHeight: mobile ? 58 : 66,
      borderBottomWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: mobile ? 15 : 24,
      flexDirection: "row",
      alignItems: "center",
      gap: mobile ? 8 : 16,
    },
    breadcrumb: { flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0, flexShrink: 1 },
    breadcrumbProject: { fontSize: 12, flexShrink: 1 },
    breadcrumbSlash: { fontSize: 12 },
    breadcrumbCurrent: { fontSize: 12, fontWeight: "600" },
    spacer: { flex: 1 },
    // Content: 26px / 24px / 34px padding, 24px gaps (20px / 15px / 26px at 620).
    content: { flex: 1, backgroundColor: theme.colors.background },
    contentInner: {
      paddingTop: mobile ? 20 : 26,
      paddingHorizontal: mobile ? 15 : 24,
      paddingBottom: mobile ? 26 : 34,
      gap: 24,
    },
    bottomNav: {
      borderTopWidth: StyleSheet.hairlineWidth,
      flexDirection: "row",
      paddingHorizontal: 4,
      paddingBottom: 4,
      minHeight: 66,
    },
    bottomItem: { flex: 1, minHeight: 58, alignItems: "center", justifyContent: "center", gap: 3 },
    bottomLabel: { fontSize: 9, textAlign: "center" },
    centered: { flex: 1, alignItems: "center", justifyContent: "center", minHeight: 160 },
    error: { flex: 1, padding: 24, gap: 12, justifyContent: "center" },
    refreshWarning: { marginBottom: 16, borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, gap: 6 },
    errorText: { color: theme.colors.text, fontSize: 18, fontWeight: "600" },
    meta: { color: theme.colors.muted, fontSize: 12, lineHeight: 18 },
    secondaryButton: {
      minHeight: 44,
      borderRadius: 10,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface,
      paddingHorizontal: 16,
      alignItems: "center",
      justifyContent: "center",
      alignSelf: "flex-start",
    },
    buttonText: { color: theme.colors.text, fontSize: 13, fontWeight: "600" },
    emptyCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 24, alignItems: "center", gap: 10 },
    emptyColumn: { gap: 12 },
    emptyTitle: { fontSize: 15, fontWeight: "600", textAlign: "center" },
    emptyDetail: { fontSize: 12, lineHeight: 18, textAlign: "center", maxWidth: 520 },
  });
}

const bannerStyles = StyleSheet.create({
  banner: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 16, gap: 10 },
  bannerHeading: { flexDirection: "row", alignItems: "center", gap: 8 },
  bannerTitle: { fontSize: 14, fontWeight: "600", flexShrink: 1 },
  bannerBody: { gap: 8 },
  bannerRow: { flexDirection: "row", alignItems: "center", gap: 8, justifyContent: "space-between" },
  bannerProject: { fontSize: 13, fontWeight: "600", flexShrink: 1 },
  meta: { fontSize: 12, lineHeight: 18 },
  secondaryButton: { minHeight: 44, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, alignItems: "center", justifyContent: "center" },
  buttonText: { fontSize: 13, fontWeight: "600" },
  bannerOption: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 12, gap: 4 },
});
