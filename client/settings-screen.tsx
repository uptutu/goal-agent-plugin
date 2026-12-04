import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, type PluginI18n, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, SettingsAction, SettingsInput, SettingsSection, SettingsSelect, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";

import { AgentLanguagePreferenceSchema } from "../shared/agent-language";
import { automaticProvider, ProjectDefaultsSchema, type ProjectDefaults } from "../shared/project";
import type { RsiPolicy } from "../shared/rsi-model";
import { projectSettingsReadRpc, projectSettingsSaveRpc, settingsReadRpc, settingsSaveRpc } from "../shared/settings-rpc";
import { goalSnapshotRpc } from "../shared/snapshot";
import { messages, useMessages } from "./messages";
import { ProjectPicker } from "./project-picker";
import { ProviderSelect } from "./provider-select";
import type { LayoutMode } from "./responsive";
import { createGoalAgentTheme, type GoalAgentTheme } from "./theme";
import { useProjectSelection } from "./use-project-selection";

type SettingsScreenProps = Pick<PluginScreenProps, "theme" | "layout"> & {
  i18n: PluginI18n;
  embedded?: boolean;
  /** Container layout mode; the settings grid folds at the prototype's 820px breakpoint. */
  mode?: LayoutMode;
  /** Console navigation back into the console (embedded mode only). */
  onOpenView?: (view: "evidence") => void;
};

type SaveFeedback = "saved" | { error: string } | null;

/**
 * Project settings.
 *
 * The prototype's settings page is a two-column grid: the form on the left, the trust boundary
 * and the mode-upgrade hint on the right. The unit the plugin manages is a Paseo **Project**, so
 * the form edits the selected Project's policy. The host runtime stays in its own clearly
 * separated section below, because it applies to the plugin itself and to every Project.
 *
 * The binding (project root, project id, base branch) is read-only text: the client must never be
 * able to repoint the baseline of a confirmed goal. Every editable value goes through the
 * Project settings RPC, which merges a patch over the stored configuration on the server.
 *
 * The standalone entry point inherits the console's Project selection: the selection lives in a
 * module-level store, so both entries read and write the same scope.
 */
export function SettingsScreen({ theme, i18n, embedded = false, mode = "wide", onOpenView }: SettingsScreenProps) {
  const { t } = useMessages();
  const uiTheme = useMemo(() => createGoalAgentTheme(theme), [theme]);
  const styles = useMemo(() => createStyles(uiTheme, mode), [uiTheme, mode]);
  const selection = useProjectSelection();
  const scope = selection.selectedScope;
  const hostRead = useRpc(settingsReadRpc);
  const hostSave = useRpc(settingsSaveRpc);
  const projectRead = useRpc(projectSettingsReadRpc);
  const projectSave = useRpc(projectSettingsSaveRpc);
  const snapshotRpc = useRpc(goalSnapshotRpc);
  const client = useQueryClient();
  const toast = useToast();

  const hostQuery = useQuery({ queryKey: ["goal-agent", "settings"], queryFn: () => hostRead({}) });
  const projectQuery = useQuery({
    queryKey: ["goal-agent", "project-settings", scope],
    queryFn: () => projectRead({ workspaceId: scope! }),
    enabled: Boolean(scope),
  });
  // The mode-upgrade hint quotes the project's real counters, so it reads the same snapshot the
  // console does instead of showing example numbers.
  const metricsQuery = useQuery({
    queryKey: ["goal-agent", "snapshot", scope],
    queryFn: () => snapshotRpc({ workspaceId: scope! }),
    enabled: Boolean(scope),
    staleTime: 30_000,
  });

  // Host draft: runtime scalars stay string-typed; `workspaceDefaults` is the canonical Host
  // policy object so the form edits it directly.
  const [hostScalars, setHostScalars] = useState<Record<string, string>>({});
  const [hostDefaults, setHostDefaults] = useState<ProjectDefaults | null>(null);
  const [hostNumbers, setHostNumbers] = useState<Record<string, string>>({});
  const [hostFeedback, setHostFeedback] = useState<SaveFeedback>(null);

  // Project draft: scalars stay string-typed; the nested RSI policy is kept as a typed object so
  // it never flattens to "[object Object]" or silently resets to defaults on save.
  const [projectScalars, setProjectScalars] = useState<Record<string, string>>({});
  const [projectPolicy, setProjectPolicy] = useState<RsiPolicy | null>(null);
  const [projectNumbers, setProjectNumbers] = useState<Record<string, string>>({});
  const [projectFeedback, setProjectFeedback] = useState<SaveFeedback>(null);

  useEffect(() => {
    if (!hostQuery.data) return;
    const { workspaceDefaults, ...scalars } = hostQuery.data.values;
    setHostScalars(Object.fromEntries(Object.entries(scalars).map(([key, value]) => [key, String(value)])));
    const defaults = ProjectDefaultsSchema.parse(workspaceDefaults ?? {});
    setHostDefaults(defaults);
    setHostNumbers({
      vetoWindowMinutes: String(defaults.vetoWindowMinutes),
      rsiCooldownMinutes: String(defaults.rsiCooldownMinutes),
    });
  }, [hostQuery.data]);

  useEffect(() => {
    if (!projectQuery.data) return;
    const { rsiPolicy, ...scalars } = projectQuery.data.values;
    setProjectScalars(Object.fromEntries(Object.entries(scalars).map(([key, value]) => [key, String(value)])));
    setProjectPolicy(rsiPolicy);
    setProjectNumbers({
      vetoWindowMinutes: String(scalars.vetoWindowMinutes),
      rsiCooldownMinutes: String(scalars.rsiCooldownMinutes),
      maxAutoImplementationsPerCycle: String(rsiPolicy.maxAutoImplementationsPerCycle),
      maxAgentCallsPerScan: String(rsiPolicy.maxAgentCallsPerScan),
      maxScanDurationMs: String(rsiPolicy.maxScanDurationMs),
    });
  }, [projectQuery.data]);

  const set = (key: string) => (value: string) => setHostScalars((current) => ({ ...current, [key]: value }));
  const projectSet = (key: string) => (value: string) => setProjectScalars((current) => ({ ...current, [key]: value }));
  const setHostDefault = <K extends keyof ProjectDefaults>(key: K, value: ProjectDefaults[K]) =>
    setHostDefaults((current) => current ? { ...current, [key]: value } : current);

  // Save notifications use the language at completion because the request can outlast a language change.
  const saveHost = async () => {
    if (!hostQuery.data) return;
    try {
      const result = await hostSave({
        revision: hostQuery.data.revision,
        values: {
          stateDir: hostScalars.stateDir ?? "",
          defaultBranch: hostScalars.defaultBranch ?? "main",
          workspaceDefaults: ProjectDefaultsSchema.parse({
            ...(hostDefaults ?? {}),
            vetoWindowMinutes: Number(hostNumbers.vetoWindowMinutes ?? 60),
            rsiCooldownMinutes: Number(hostNumbers.rsiCooldownMinutes ?? 60),
          }),
          globalMemoryDir: hostScalars.globalMemoryDir ?? "",
          globalMemoryMode: (hostScalars.globalMemoryMode as "off" | "read-only" | "propose") ?? "read-only",
          agentLanguage: AgentLanguagePreferenceSchema.parse(hostScalars.agentLanguage ?? "auto"),
        },
      });
      const { workspaceDefaults, ...scalars } = result.values;
      setHostScalars(Object.fromEntries(Object.entries(scalars).map(([key, value]) => [key, String(value)])));
      setHostDefaults(ProjectDefaultsSchema.parse(workspaceDefaults ?? {}));
      setHostFeedback("saved");
      toast.show(i18n.t(messages, "project.settings.hostSavedToast"), { variant: "success" });
      await client.invalidateQueries({ queryKey: ["goal-agent"] });
    } catch (error) {
      const detail = String(error);
      setHostFeedback({ error: detail });
      toast.error(detail);
    }
  };

  const saveProject = async () => {
    if (!scope || !projectQuery.data) return;
    try {
      const result = await projectSave({
        workspaceId: scope,
        revision: projectQuery.data.revision,
        values: {
          provider: projectScalars.provider ?? automaticProvider,
          verificationProfile: projectScalars.verificationProfile ?? "default",
          automationMode: (projectScalars.automationMode as ProjectDefaults["automationMode"]) ?? "auto-low-risk",
          nightlyTime: projectScalars.nightlyTime ?? "03:00",
          timezone: projectScalars.timezone ?? "UTC",
          vetoWindowMinutes: Number(projectNumbers.vetoWindowMinutes ?? 60),
          mergeMethod: (projectScalars.mergeMethod as ProjectDefaults["mergeMethod"]) ?? "squash",
          rsiCooldownMinutes: Number(projectNumbers.rsiCooldownMinutes ?? 60),
          rsiPolicy: {
            enabled: Boolean(projectPolicy?.enabled),
            maxRisk: projectPolicy?.maxRisk ?? "low",
            allowLogicFixes: Boolean(projectPolicy?.allowLogicFixes),
            requireRegressionTestForLogicFix: Boolean(projectPolicy?.requireRegressionTestForLogicFix),
            maxAutoImplementationsPerCycle: Number(projectNumbers.maxAutoImplementationsPerCycle ?? 1),
            maxAgentCallsPerScan: Number(projectNumbers.maxAgentCallsPerScan ?? 7),
            maxScanDurationMs: Number(projectNumbers.maxScanDurationMs ?? 600000),
            allowedOpportunityTypes: projectPolicy?.allowedOpportunityTypes ?? [],
            allowedPaths: projectPolicy?.allowedPaths ?? [],
          },
          paused: projectScalars.paused === "true",
        },
      });
      const { rsiPolicy, ...scalars } = result.values;
      setProjectScalars(Object.fromEntries(Object.entries(scalars).map(([key, value]) => [key, String(value)])));
      setProjectPolicy(rsiPolicy);
      setProjectFeedback("saved");
      toast.show(i18n.t(messages, "project.settings.projectSaved"), { variant: "success" });
      await client.invalidateQueries({ queryKey: ["goal-agent"] });
    } catch (error) {
      const detail = String(error);
      setProjectFeedback({ error: detail });
      toast.error(detail);
    }
  };

  const resetProjectDraft = () => {
    setProjectFeedback(null);
    void projectQuery.refetch();
  };

  const hostRevision = hostQuery.data?.revision ?? "none";
  const hostInput = (key: string, label: string, hint?: string) => (
    <SettingsInput
      key={`${key}-${hostRevision}`}
      label={label}
      hint={hint}
      initialValue={hostScalars[key] ?? ""}
      onChangeText={set(key)}
    />
  );
  const hostDefaultInput = (key: "provider" | "verificationProfile" | "nightlyTime" | "timezone", label: string, hint?: string) => (
    <SettingsInput
      key={`default-${key}-${hostRevision}`}
      label={label}
      hint={hint}
      initialValue={hostDefaults?.[key] ?? ""}
      onChangeText={(value) => setHostDefault(key, value)}
    />
  );
  const hostDefaultNumber = (key: "vetoWindowMinutes" | "rsiCooldownMinutes", label: string, hint?: string) => (
    <SettingsInput
      key={`default-${key}-${hostRevision}`}
      label={label}
      hint={hint}
      initialValue={hostNumbers[key] ?? ""}
      onChangeText={(value) => setHostNumbers((current) => ({ ...current, [key]: value }))}
    />
  );

  const automationOptions = [
    { label: t("project.settings.observe"), value: "observe" },
    { label: t("project.settings.propose"), value: "propose" },
    { label: t("project.settings.autoLowRisk"), value: "auto-low-risk" },
  ] as const;
  const mergeOptions = [
    { label: t("project.settings.squash"), value: "squash" },
    { label: t("project.settings.merge"), value: "merge" },
    { label: t("project.settings.rebase"), value: "rebase" },
  ] as const;

  const project = selection.project;
  const projectConfig = selection.config;
  const repoPath = projectConfig?.repoPath ?? project?.directory ?? "—";
  const baseBranch = projectConfig?.baseBranch ?? project?.branch ?? "—";
  const projectId = projectConfig?.projectId ?? project?.projectId ?? "—";
  const metrics = metricsQuery.data?.metrics;
  const singleColumn = mode === "compact" || mode === "mobile";

  const projectForm = !scope ? (
    <Text style={[styles.emptyLine, { color: uiTheme.colors.muted }]}>{t("pages.settings.selectProject")}</Text>
  ) : projectQuery.isPending ? (
    <Text style={[styles.emptyLine, { color: uiTheme.colors.muted }]}>{t("pages.settings.projectLoading")}</Text>
  ) : projectQuery.isError ? (
    <Text style={[styles.emptyLine, { color: uiTheme.colors.danger }]}>{t("pages.settings.projectLoadError", { error: String(projectQuery.error) })}</Text>
  ) : (
    <>
      <View style={styles.formSection}>
        <Text style={[styles.sectionTitle, { color: uiTheme.colors.text }]}>{t("pages.settings.project")}</Text>
        <Text style={[styles.sectionCopy, { color: uiTheme.colors.muted }]}>{t("pages.settings.projectSectionDetail")}</Text>
        <View style={styles.fieldGrid}>
          <View style={[styles.field, styles.fieldFull]}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.repositoryPath")}</Text>
            <Text numberOfLines={2} style={[styles.readOnly, { color: uiTheme.colors.text }]}>{repoPath}</Text>
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.projectId")}</Text>
            <Text numberOfLines={2} style={[styles.readOnly, { color: uiTheme.colors.text }]}>{projectId}</Text>
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.baseBranch")}</Text>
            <Text numberOfLines={2} style={[styles.readOnly, { color: uiTheme.colors.text }]}>{baseBranch}</Text>
          </View>
          <View style={styles.field}>
            <ProviderSelect label={t("project.settings.provider")} value={projectScalars.provider ?? automaticProvider} cwd={repoPath === "—" ? undefined : repoPath} onValueChange={projectSet("provider")} inherit />
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.verificationProfile")}</Text>
            <TextInput
              value={projectScalars.verificationProfile ?? ""}
              onChangeText={projectSet("verificationProfile")}
              accessibilityLabel={t("project.settings.verificationProfile")}
              style={[styles.input, { color: uiTheme.colors.text, borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}
            />
          </View>
        </View>
      </View>

      <View style={styles.formSection}>
        <Text style={[styles.sectionTitle, { color: uiTheme.colors.text }]}>{t("pages.settings.automation")}</Text>
        <Text style={[styles.sectionCopy, { color: uiTheme.colors.muted }]}>{t("project.settings.automationModeHint")}</Text>
        <Segmented
          options={automationOptions.map((option) => ({ label: option.label, value: option.value }))}
          value={(projectScalars.automationMode as string) ?? "auto-low-risk"}
          onChange={(value) => projectSet("automationMode")(value)}
          theme={uiTheme}
          styles={styles}
        />
        <View style={styles.fieldGrid}>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.vetoWindow")}</Text>
            <TextInput
              value={projectNumbers.vetoWindowMinutes ?? ""}
              onChangeText={(value) => setProjectNumbers((current) => ({ ...current, vetoWindowMinutes: value }))}
              accessibilityLabel={t("project.settings.vetoWindow")}
              keyboardType="number-pad"
              style={[styles.input, { color: uiTheme.colors.text, borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}
            />
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.mergeMethod")}</Text>
            <Segmented
              options={mergeOptions.map((option) => ({ label: option.label, value: option.value }))}
              value={(projectScalars.mergeMethod as string) ?? "squash"}
              onChange={(value) => projectSet("mergeMethod")(value)}
              theme={uiTheme}
              styles={styles}
            />
          </View>
        </View>
      </View>

      <View style={styles.formSection}>
        <Text style={[styles.sectionTitle, { color: uiTheme.colors.text }]}>{t("pages.settings.rsiLearning")}</Text>
        <View style={styles.fieldGrid}>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.rsiCooldown")}</Text>
            <TextInput
              value={projectNumbers.rsiCooldownMinutes ?? ""}
              onChangeText={(value) => setProjectNumbers((current) => ({ ...current, rsiCooldownMinutes: value }))}
              accessibilityLabel={t("project.settings.rsiCooldown")}
              keyboardType="number-pad"
              style={[styles.input, { color: uiTheme.colors.text, borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}
            />
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.timezone")}</Text>
            <TextInput
              value={projectScalars.timezone ?? ""}
              onChangeText={projectSet("timezone")}
              accessibilityLabel={t("project.settings.timezone")}
              autoCapitalize="none"
              style={[styles.input, { color: uiTheme.colors.text, borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}
            />
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.nightlyTime")}</Text>
            <TextInput
              value={projectScalars.nightlyTime ?? ""}
              onChangeText={projectSet("nightlyTime")}
              accessibilityLabel={t("project.settings.nightlyTime")}
              autoCapitalize="none"
              style={[styles.input, { color: uiTheme.colors.text, borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}
            />
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.paused")}</Text>
            <View style={[styles.switchRow, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}>
              <Text style={[styles.switchText, { color: uiTheme.colors.text }]}>{projectScalars.paused === "true" ? t("status.paused") : t("status.running")}</Text>
              <Switch
                value={projectScalars.paused === "true"}
                onValueChange={(value) => projectSet("paused")(String(value))}
                accessibilityLabel={t("project.settings.paused")}
                trackColor={{ true: uiTheme.colors.warning, false: uiTheme.colors.border }}
                thumbColor={uiTheme.colors.surface}
              />
            </View>
          </View>
        </View>
      </View>

      <View style={styles.formSection}>
        <Text style={[styles.sectionTitle, { color: uiTheme.colors.text }]}>{t("project.settings.rsiPolicy")}</Text>
        <View style={styles.fieldGrid}>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.autoImplementation")}</Text>
            <View style={[styles.switchRow, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}>
              <Text style={[styles.switchText, { color: uiTheme.colors.text }]}>{projectPolicy?.enabled ? t("status.running") : t("status.passed")}</Text>
              <Switch
                value={Boolean(projectPolicy?.enabled)}
                onValueChange={(value) => setProjectPolicy((current) => current ? { ...current, enabled: value } : current)}
                accessibilityLabel={t("project.settings.autoImplementation")}
                trackColor={{ true: uiTheme.colors.accent, false: uiTheme.colors.border }}
                thumbColor={uiTheme.colors.surface}
              />
            </View>
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.maxRisk")}</Text>
            <Segmented
              options={[
                { label: t("project.risk.low"), value: "low" },
                { label: t("project.risk.medium"), value: "medium" },
                { label: t("project.risk.high"), value: "high" },
              ]}
              value={projectPolicy?.maxRisk ?? "low"}
              onChange={(value) => setProjectPolicy((current) => current ? { ...current, maxRisk: value as RsiPolicy["maxRisk"] } : current)}
              theme={uiTheme}
              styles={styles}
            />
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.allowLogicFixes")}</Text>
            <View style={[styles.switchRow, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}>
              <Text style={[styles.switchText, { color: uiTheme.colors.text }]}>{projectPolicy?.allowLogicFixes ? t("status.running") : t("status.passed")}</Text>
              <Switch
                value={Boolean(projectPolicy?.allowLogicFixes)}
                onValueChange={(value) => setProjectPolicy((current) => current ? { ...current, allowLogicFixes: value } : current)}
                accessibilityLabel={t("project.settings.allowLogicFixes")}
                trackColor={{ true: uiTheme.colors.accent, false: uiTheme.colors.border }}
                thumbColor={uiTheme.colors.surface}
              />
            </View>
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.requireRegression")}</Text>
            <View style={[styles.switchRow, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}>
              <Text style={[styles.switchText, { color: uiTheme.colors.text }]}>{projectPolicy?.requireRegressionTestForLogicFix ? t("status.running") : t("status.passed")}</Text>
              <Switch
                value={Boolean(projectPolicy?.requireRegressionTestForLogicFix)}
                onValueChange={(value) => setProjectPolicy((current) => current ? { ...current, requireRegressionTestForLogicFix: value } : current)}
                accessibilityLabel={t("project.settings.requireRegression")}
                trackColor={{ true: uiTheme.colors.accent, false: uiTheme.colors.border }}
                thumbColor={uiTheme.colors.surface}
              />
            </View>
          </View>
        </View>
        <View style={styles.fieldGrid}>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.maxImplementations")}</Text>
            <TextInput
              value={projectNumbers.maxAutoImplementationsPerCycle ?? ""}
              onChangeText={(value) => setProjectNumbers((current) => ({ ...current, maxAutoImplementationsPerCycle: value }))}
              accessibilityLabel={t("project.settings.maxImplementations")}
              keyboardType="number-pad"
              style={[styles.input, { color: uiTheme.colors.text, borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}
            />
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.maxAgentCalls")}</Text>
            <TextInput
              value={projectNumbers.maxAgentCallsPerScan ?? ""}
              onChangeText={(value) => setProjectNumbers((current) => ({ ...current, maxAgentCallsPerScan: value }))}
              accessibilityLabel={t("project.settings.maxAgentCalls")}
              keyboardType="number-pad"
              style={[styles.input, { color: uiTheme.colors.text, borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}
            />
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.maxScanDuration")}</Text>
            <TextInput
              value={projectNumbers.maxScanDurationMs ?? ""}
              onChangeText={(value) => setProjectNumbers((current) => ({ ...current, maxScanDurationMs: value }))}
              accessibilityLabel={t("project.settings.maxScanDuration")}
              keyboardType="number-pad"
              style={[styles.input, { color: uiTheme.colors.text, borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}
            />
          </View>
          <View style={[styles.field, styles.fieldFull]}>
            <Text style={[styles.label, { color: uiTheme.colors.muted }]}>{t("project.settings.allowedPaths")}</Text>
            <TextInput
              value={(projectPolicy?.allowedPaths ?? []).join("\n")}
              onChangeText={(value) => setProjectPolicy((current) => current ? { ...current, allowedPaths: value.split("\n").map((line) => line.trim()).filter(Boolean) } : current)}
              multiline
              accessibilityLabel={t("project.settings.allowedPaths")}
              style={[styles.input, styles.inputMultiline, { color: uiTheme.colors.text, borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}
            />
          </View>
        </View>
      </View>

      <View style={styles.settingsActions}>
        <Pressable accessibilityRole="button" onPress={resetProjectDraft} style={[styles.ghostButton, { borderColor: uiTheme.colors.border }]}>
          <Text style={[styles.ghostButtonText, { color: uiTheme.colors.text }]}>{t("pages.settings.cancel")}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={saveProject} style={[styles.primaryButton, { backgroundColor: uiTheme.colors.accent }]}>
          <Text style={[styles.primaryButtonText, { color: uiTheme.colors.onAccent }]}>{t("pages.settings.saveProject")}</Text>
        </Pressable>
      </View>
      {projectFeedback ? (
        <Text style={[styles.feedback, { color: typeof projectFeedback === "string" ? uiTheme.colors.success : uiTheme.colors.danger }]}>
          {typeof projectFeedback === "string" ? t("project.settings.projectSaved") : projectFeedback.error}
        </Text>
      ) : null}
    </>
  );

  const content = (
    <View style={styles.page}>
      {!embedded ? (
        <View style={styles.pickerRow}>
          <ProjectPicker selection={selection} theme={uiTheme} variant="topbar" />
        </View>
      ) : null}
      <View style={styles.pageHead}>
        <View style={styles.pageCopy}>
          <Text style={[styles.title, { color: uiTheme.colors.text }]}>{t("pages.settings.title")}</Text>
          <Text style={[styles.subtitle, { color: uiTheme.colors.muted }]}>{t("pages.settings.description")}</Text>
        </View>
        <View style={styles.headActions}>
          <Text style={[styles.badge, { color: uiTheme.colors.success }]}>{t("pages.settings.trustedPlugin")}</Text>
        </View>
      </View>

      <View nativeID="goal-agent-settings-grid" style={[styles.settingsGrid, { flexDirection: singleColumn ? "column" : "row" }]}>
        <View nativeID="goal-agent-settings-form-column" style={[styles.stack, singleColumn ? styles.fullWidth : styles.formColumn]}>
          <View style={[styles.panel, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.surface }]}>
            {projectForm}
          </View>
        </View>
        <View nativeID="goal-agent-settings-trust-column" style={[styles.stack, singleColumn ? styles.fullWidth : styles.trustColumn]}>
          <View style={[styles.panel, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.surface }]}>
            <View style={styles.panelHead}>
              <Text style={[styles.panelTitle, { color: uiTheme.colors.text }]}>{t("pages.settings.trustBoundary")}</Text>
            </View>
            <View style={styles.panelBody}>
              <View style={styles.safetyList}>
                {(["confirmedOnly", "noPermissionAnswers", "noCredentials", "humanEscalation"] as const).map((key) => (
                  <View key={key} style={styles.safetyItem}>
                    <Icon name="Check" size={14} color={uiTheme.colors.success} />
                    <Text style={[styles.safetyCopy, { color: uiTheme.colors.text }]}>{t(`pages.settings.trust.${key}`)}</Text>
                  </View>
                ))}
              </View>
            </View>
          </View>
          <View style={[styles.panel, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.surface }]}>
            <View style={styles.panelHead}>
              <Text style={[styles.panelTitle, { color: uiTheme.colors.text }]}>{t("pages.settings.escalationHint")}</Text>
            </View>
            <View style={styles.panelBody}>
              <Text style={[styles.sectionCopy, { color: uiTheme.colors.muted }]}>
                {metrics
                  ? t("pages.settings.modeHintLine", {
                    merges: metrics.merges,
                    failed: metrics.failedRuns,
                    notRun: metrics.notRunChecks,
                  })
                  : t("pages.settings.selectProject")}
              </Text>
              {onOpenView ? (
                <Pressable accessibilityRole="button" onPress={() => onOpenView("evidence")} style={[styles.ghostButton, { borderColor: uiTheme.colors.border }]}>
                  <Text style={[styles.ghostButtonText, { color: uiTheme.colors.text }]}>{t("pages.settings.viewEvidence")}</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </View>
      </View>

      <View style={[styles.hostPanel, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.background }]}>
        <View style={styles.formSection}>
          <Text style={[styles.sectionTitle, { color: uiTheme.colors.text }]}>{t("pages.settings.hostSection")}</Text>
          <Text style={[styles.sectionCopy, { color: uiTheme.colors.muted }]}>{t("pages.settings.hostSectionDetail")}</Text>
          {hostQuery.isPending ? (
            <Text style={[styles.emptyLine, { color: uiTheme.colors.muted }]}>{t("project.settings.loading")}</Text>
          ) : hostQuery.isError ? (
            <Text style={[styles.emptyLine, { color: uiTheme.colors.danger }]}>{t("project.settings.loadError", { error: String(hostQuery.error) })}</Text>
          ) : (
            <>
              <SettingsSection title={t("project.settings.runtime")}>
                <SettingsSelect
                  label={t("project.settings.agentLanguage")}
                  hint={t("project.settings.agentLanguageHint")}
                  value={hostScalars.agentLanguage ?? "auto"}
                  options={[
                    { label: t("project.settings.agentLanguageAuto"), value: "auto" },
                    { label: "English", value: "en" },
                    { label: "简体中文", value: "zh-CN" },
                    { label: "繁體中文", value: "zh-TW" },
                  ]}
                  onValueChange={set("agentLanguage")}
                />
                <SettingsInput
                  label={t("project.settings.stateDirectory")}
                  hint={t("project.settings.stateDirectoryHint")}
                  initialValue={hostScalars.stateDir ?? ""}
                  onChangeText={() => undefined}
                  disabled
                />
                {hostInput("defaultBranch", t("project.settings.defaultBranch"), t("project.settings.defaultBranchHint"))}
                {hostInput("globalMemoryDir", t("project.settings.globalMemoryDirectory"))}
                <SettingsSelect
                  label={t("project.settings.globalMemoryMode")}
                  value={(hostScalars.globalMemoryMode as "off" | "read-only" | "propose") ?? "read-only"}
                  options={[
                    { label: t("project.settings.off"), value: "off" },
                    { label: t("project.settings.readOnly"), value: "read-only" },
                    { label: t("project.settings.propose"), value: "propose" },
                  ]}
                  onValueChange={(value) => set("globalMemoryMode")(value)}
                />
              </SettingsSection>

              <SettingsSection title={t("project.settings.projectDefaults")}>
                <ProviderSelect label={t("project.settings.provider")} value={hostDefaults?.provider ?? automaticProvider} onValueChange={(value) => setHostDefault("provider", value)} inherit />
                {hostDefaultInput("verificationProfile", t("project.settings.verificationProfile"))}
                <SettingsSelect
                  label={t("project.settings.automationMode")}
                  hint={t("project.settings.automationModeHint")}
                  value={hostDefaults?.automationMode ?? "auto-low-risk"}
                  options={automationOptions}
                  onValueChange={(value) => setHostDefault("automationMode", value as ProjectDefaults["automationMode"])}
                />
                {hostDefaultNumber("vetoWindowMinutes", t("project.settings.vetoWindow"))}
                <SettingsSelect
                  label={t("project.settings.mergeMethod")}
                  value={hostDefaults?.mergeMethod ?? "squash"}
                  options={mergeOptions}
                  onValueChange={(value) => setHostDefault("mergeMethod", value as ProjectDefaults["mergeMethod"])}
                />
                {hostDefaultNumber("rsiCooldownMinutes", t("project.settings.rsiCooldown"))}
                {hostDefaultInput("nightlyTime", t("project.settings.nightlyTime"))}
                {hostDefaultInput("timezone", t("project.settings.timezone"))}
              </SettingsSection>

              <SettingsAction label={t("pages.settings.hostSection")} actionLabel={t("project.settings.saveHost")} onPress={saveHost} />
              {hostFeedback ? (
                <Text style={[styles.feedback, { color: typeof hostFeedback === "string" ? uiTheme.colors.success : uiTheme.colors.danger }]}>
                  {typeof hostFeedback === "string" ? t("project.settings.hostSavedDetail") : hostFeedback.error}
                </Text>
              ) : null}
            </>
          )}
        </View>
      </View>
    </View>
  );

  if (embedded) return content;
  return (
    <ScrollView style={[styles.scroll, { backgroundColor: uiTheme.colors.background }]} contentContainerStyle={styles.scrollInner}>
      {content}
    </ScrollView>
  );
}

/**
 * The prototype's segmented control.
 *
 * React Native has no native `<select>` in the host whitelist, so every small enum in the Project
 * form is a segmented control: the same affordance as the prototype's automation-mode segments,
 * applied to the merge method as well.
 */
function Segmented({ options, value, onChange, theme, styles }: {
  options: ReadonlyArray<{ label: string; value: string }>;
  value: string;
  onChange: (value: string) => void;
  theme: GoalAgentTheme;
  styles: ReturnType<typeof createStyles>;
}) {
  return (
    <View style={[styles.segmented, { borderColor: theme.colors.border, backgroundColor: theme.colors.control }]}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(option.value)}
            style={[styles.segment, { backgroundColor: active ? theme.colors.accent : "transparent" }]}
          >
            <Text numberOfLines={1} style={[styles.segmentText, { color: active ? theme.colors.onAccent : theme.colors.muted }]}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function createStyles(theme: GoalAgentTheme, mode: LayoutMode) {
  const mobile = mode === "mobile";
  return StyleSheet.create({
    scroll: { flex: 1 },
    scrollInner: { padding: mobile ? 15 : 24, paddingBottom: 40, gap: 24 },
    page: { gap: 24 },
    pickerRow: { gap: 8 },
    pageHead: { flexDirection: mobile ? "column" : "row", alignItems: "flex-start", gap: 16 },
    pageCopy: { flex: 1, gap: 8, minWidth: 0 },
    title: { color: theme.colors.text, fontSize: mobile ? 24 : 28, fontWeight: "600", lineHeight: 34 },
    subtitle: { color: theme.colors.muted, fontSize: 13, lineHeight: 21, maxWidth: 506 },
    headActions: { flexDirection: "row", gap: 8, alignItems: "center", flexWrap: "wrap" },
    badge: { fontSize: 12, fontWeight: "600" },
    stack: { gap: 20, minWidth: 0 },
    fullWidth: { width: "100%" },
    formColumn: { flex: 1.45 },
    trustColumn: { flex: 0.75 },
    settingsGrid: { gap: 20, alignItems: "flex-start" },
    panel: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, overflow: "hidden" },
    panelHead: { padding: 16, paddingBottom: 12, flexDirection: "row", alignItems: "center", gap: 8 },
    panelBody: { paddingHorizontal: 16, paddingBottom: 16, gap: 10 },
    panelTitle: { fontSize: 16, fontWeight: "600" },
    // The Host section is a deliberately separate region: it governs the plugin, not the Project.
    hostPanel: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 16 },
    formSection: { padding: 16, gap: 10, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border },
    sectionTitle: { fontSize: 15, fontWeight: "600" },
    sectionCopy: { fontSize: 12, lineHeight: 19 },
    fieldGrid: { flexDirection: "row", flexWrap: "wrap", gap: 12 },
    field: { flexGrow: 1, flexBasis: "46%", gap: 6, minWidth: 160 },
    fieldFull: { flexBasis: "100%" },
    label: { fontSize: 12 },
    input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, minHeight: 36 },
    inputMultiline: { minHeight: 72, textAlignVertical: "top" },
    readOnly: { fontSize: 13, lineHeight: 19 },
    segmented: { flexDirection: "row", borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, overflow: "hidden" },
    segment: { flex: 1, minHeight: 36, paddingHorizontal: 10, alignItems: "center", justifyContent: "center" },
    segmentText: { fontSize: 12, fontWeight: "600" },
    switchRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, paddingHorizontal: 10, minHeight: 36 },
    switchText: { fontSize: 12, fontWeight: "600" },
    switchTrack: { width: 40, height: 22, borderRadius: 11, padding: 2, justifyContent: "center" },
    switchKnob: { width: 18, height: 18, borderRadius: 9 },
    settingsActions: { flexDirection: "row", justifyContent: "flex-end", gap: 10, padding: 16, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border },
    ghostButton: { minHeight: 44, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, alignItems: "center", justifyContent: "center" },
    ghostButtonText: { fontSize: 13, fontWeight: "600" },
    primaryButton: { minHeight: 44, borderRadius: 10, paddingHorizontal: 16, alignItems: "center", justifyContent: "center" },
    primaryButtonText: { fontSize: 13, fontWeight: "600" },
    feedback: { fontSize: 12, lineHeight: 18, paddingHorizontal: 16, paddingBottom: 12 },
    emptyLine: { padding: 16, fontSize: 12, lineHeight: 18 },
    safetyList: { gap: 11 },
    safetyItem: { flexDirection: "row", gap: 8, alignItems: "flex-start" },
    safetyCopy: { flex: 1, fontSize: 12, lineHeight: 18, minWidth: 0 },
  });
}
