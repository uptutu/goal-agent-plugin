import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, type PluginI18n, type PluginScreenProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsInput, SettingsSection, SettingsSelect, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";

import { settingsReadRpc, settingsSaveRpc, workspaceSettingsReadRpc, workspaceSettingsSaveRpc } from "../shared/settings-rpc";
import { RsiPolicySchema, type RsiPolicy } from "../shared/rsi-model";
import { WorkspaceDefaultsSchema, WorkspaceSettingsSchema, type WorkspaceConfig, type WorkspaceDefaults } from "../shared/workspace";
import { messages, useMessages } from "./messages";
import { createGoalAgentTheme } from "./theme";

type SettingsScreenProps = Pick<PluginScreenProps, "theme" | "layout"> & {
  i18n: PluginI18n;
  embedded?: boolean;
  /** Selected Workspace scope; null renders only the Host section. */
  workspaceId?: string | null;
  /** Persisted binding for the read-only identity fields; null while selection is in flight. */
  workspaceConfig?: WorkspaceConfig | null;
};

type SaveFeedback = "saved" | { error: string } | null;

export function SettingsScreen({ theme, i18n, embedded = false, workspaceId = null, workspaceConfig = null }: SettingsScreenProps) {
  const { t } = useMessages();
  const read = useRpc(settingsReadRpc);
  const save = useRpc(settingsSaveRpc);
  const wsRead = useRpc(workspaceSettingsReadRpc);
  const wsSave = useRpc(workspaceSettingsSaveRpc);
  const client = useQueryClient();
  const toast = useToast();
  const uiTheme = createGoalAgentTheme(theme);
  const query = useQuery({ queryKey: ["goal-agent", "settings"], queryFn: () => read({}) });
  // Host draft: runtime scalars stay string-typed; `workspaceDefaults` is the canonical Host
  // policy object (with string-typed number fields) so the form edits it directly instead of the
  // deprecated top-level single-project fields.
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [defaultsDraft, setDefaultsDraft] = useState<WorkspaceDefaults | null>(null);
  const [defaultsNumbers, setDefaultsNumbers] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<SaveFeedback>(null);

  useEffect(() => {
    if (!query.data) return;
    const { workspaceDefaults, ...scalars } = query.data.values;
    setDraft(Object.fromEntries(Object.entries(scalars).map(([key, value]) => [key, String(value)])));
    const defaults = WorkspaceDefaultsSchema.parse(workspaceDefaults ?? {});
    setDefaultsDraft(defaults);
    setDefaultsNumbers({
      vetoWindowMinutes: String(defaults.vetoWindowMinutes),
      rsiCooldownMinutes: String(defaults.rsiCooldownMinutes),
    });
  }, [query.data]);

  // Workspace settings draft: scalars stay string-typed like the Host draft; the nested RSI
  // policy is kept as a typed object (plus string-typed number fields) so it never flattens to
  // "[object Object]" or silently resets to defaults on save.
  const wsQuery = useQuery({
    queryKey: ["goal-agent", "workspace-settings", workspaceId],
    queryFn: () => wsRead({ workspaceId: workspaceId! }),
    enabled: Boolean(workspaceId),
  });
  const [wsDraft, setWsDraft] = useState<Record<string, string>>({});
  const [policyDraft, setPolicyDraft] = useState<RsiPolicy | null>(null);
  const [policyNumbers, setPolicyNumbers] = useState<Record<string, string>>({});
  const [wsMessage, setWsMessage] = useState<SaveFeedback>(null);

  useEffect(() => {
    if (!wsQuery.data) return;
    const { rsiPolicy, ...scalars } = wsQuery.data.values;
    setWsDraft(Object.fromEntries(Object.entries(scalars).map(([key, value]) => [key, String(value)])));
    setPolicyDraft(rsiPolicy);
    setPolicyNumbers({
      maxAutoImplementationsPerCycle: String(rsiPolicy.maxAutoImplementationsPerCycle),
      maxAgentCallsPerScan: String(rsiPolicy.maxAgentCallsPerScan),
      maxScanDurationMs: String(rsiPolicy.maxScanDurationMs),
    });
  }, [wsQuery.data]);

  if (query.isPending) return <Text style={{ color: uiTheme.colors.muted, padding: 24 }}>{t("workspaces.settings.loading")}</Text>;
  if (query.isError) return <Text style={{ color: uiTheme.colors.danger, padding: 24 }}>{t("workspaces.settings.loadError", { error: String(query.error) })}</Text>;

  const set = (key: string) => (value: string) => setDraft((current) => ({ ...current, [key]: value }));
  const wsSet = (key: string) => (value: string) => setWsDraft((current) => ({ ...current, [key]: value }));
  // Save notifications use the language at completion because the request can outlast a language change.
  const submit = async () => {
    try {
      // The Host form writes Host runtime values and the canonical `workspaceDefaults` only. It
      // never writes the deprecated top-level policy fields, and it has no pause control: pause is
      // Workspace-scoped and lives in the Workspace section below.
      const result = await save({
        revision: query.data!.revision,
        values: {
          stateDir: draft.stateDir ?? "",
          defaultBranch: draft.defaultBranch ?? "main",
          workspaceDefaults: WorkspaceDefaultsSchema.parse({
            ...(defaultsDraft ?? {}),
            vetoWindowMinutes: Number(defaultsNumbers.vetoWindowMinutes ?? 60),
            rsiCooldownMinutes: Number(defaultsNumbers.rsiCooldownMinutes ?? 60),
          }),
          globalMemoryDir: draft.globalMemoryDir ?? "",
          globalMemoryMode: (draft.globalMemoryMode as "off" | "read-only" | "propose") ?? "read-only",
        },
      });
      const { workspaceDefaults, ...scalars } = result.values;
      setDraft(Object.fromEntries(Object.entries(scalars).map(([key, value]) => [key, String(value)])));
      setDefaultsDraft(WorkspaceDefaultsSchema.parse(workspaceDefaults ?? {}));
      setMessage("saved");
      toast.show(i18n.t(messages, "workspaces.settings.hostSavedToast"), { variant: "success" });
      await client.invalidateQueries({ queryKey: ["goal-agent"] });
    } catch (error) {
      const detail = String(error);
      setMessage({ error: detail });
      toast.error(detail);
    }
  };

  const submitWorkspace = async () => {
    if (!workspaceId || !wsQuery.data) return;
    try {
      const result = await wsSave({
        workspaceId,
        revision: wsQuery.data.revision,
        values: WorkspaceSettingsSchema.parse({
          provider: wsDraft.provider ?? "codex/gpt-5.4",
          verificationProfile: wsDraft.verificationProfile ?? "default",
          automationMode: wsDraft.automationMode ?? "auto-low-risk",
          nightlyTime: wsDraft.nightlyTime ?? "03:00",
          timezone: wsDraft.timezone ?? "UTC",
          vetoWindowMinutes: Number(wsDraft.vetoWindowMinutes ?? 60),
          mergeMethod: wsDraft.mergeMethod ?? "squash",
          rsiCooldownMinutes: Number(wsDraft.rsiCooldownMinutes ?? 60),
          rsiPolicy: {
            ...(policyDraft ?? RsiPolicySchema.parse({})),
            maxAutoImplementationsPerCycle: Number(policyNumbers.maxAutoImplementationsPerCycle ?? 1),
            maxAgentCallsPerScan: Number(policyNumbers.maxAgentCallsPerScan ?? 7),
            maxScanDurationMs: Number(policyNumbers.maxScanDurationMs ?? 600000),
          },
          paused: wsDraft.paused === "true",
        }),
      });
      const { rsiPolicy, ...scalars } = result.values;
      setWsDraft(Object.fromEntries(Object.entries(scalars).map(([key, value]) => [key, String(value)])));
      setPolicyDraft(rsiPolicy);
      setWsMessage("saved");
      toast.show(i18n.t(messages, "workspaces.settings.workspaceSaved"), { variant: "success" });
      await client.invalidateQueries({ queryKey: ["goal-agent"] });
    } catch (error) {
      const detail = String(error);
      setWsMessage({ error: detail });
      toast.error(detail);
    }
  };

  const input = (key: string, label: string, hint?: string) => (
    <SettingsInput
      key={`${key}-${query.data!.revision}`}
      label={label}
      hint={hint}
      initialValue={draft[key] ?? ""}
      onChangeText={set(key)}
    />
  );

  const hostRevision = query.data!.revision;
  const setDefault = <K extends keyof WorkspaceDefaults>(key: K, value: WorkspaceDefaults[K]) =>
    setDefaultsDraft((current) => current ? { ...current, [key]: value } : current);
  const defaultInput = (key: "provider" | "verificationProfile" | "nightlyTime" | "timezone", label: string, hint?: string) => (
    <SettingsInput
      key={`default-${key}-${hostRevision}`}
      label={label}
      hint={hint}
      initialValue={defaultsDraft?.[key] ?? ""}
      onChangeText={(value) => setDefault(key, value)}
    />
  );
  const defaultNumber = (key: "vetoWindowMinutes" | "rsiCooldownMinutes", label: string, hint?: string) => (
    <SettingsInput
      key={`default-${key}-${hostRevision}`}
      label={label}
      hint={hint}
      initialValue={defaultsNumbers[key] ?? ""}
      onChangeText={(value) => setDefaultsNumbers((current) => ({ ...current, [key]: value }))}
    />
  );

  const wsRevision = wsQuery.data?.revision ?? "none";
  const wsInput = (key: string, label: string, hint?: string) => (
    <SettingsInput
      key={`${key}-${wsRevision}`}
      label={label}
      hint={hint}
      initialValue={wsDraft[key] ?? ""}
      onChangeText={wsSet(key)}
    />
  );

  const policyInput = (key: string, label: string, hint?: string) => (
    <SettingsInput
      key={`${key}-${wsRevision}`}
      label={label}
      hint={hint}
      initialValue={policyNumbers[key] ?? ""}
      onChangeText={(value) => setPolicyNumbers((current) => ({ ...current, [key]: value }))}
    />
  );

  const policyLines = (key: "allowedOpportunityTypes" | "allowedPaths", label: string, hint?: string) => (
    <SettingsInput
      key={`${key}-${wsRevision}`}
      label={label}
      hint={hint}
      initialValue={(policyDraft?.[key] ?? []).join("\n")}
      onChangeText={(value) => setPolicyDraft((current) => current ? { ...current, [key]: value.split("\n").map((line) => line.trim()).filter(Boolean) } as RsiPolicy : current)}
    />
  );

  const automationOptions = [
    { label: t("workspaces.settings.observe"), value: "observe" },
    { label: t("workspaces.settings.propose"), value: "propose" },
    { label: t("workspaces.settings.autoLowRisk"), value: "auto-low-risk" },
  ] as const;
  const mergeOptions = [
    { label: t("workspaces.settings.squash"), value: "squash" },
    { label: t("workspaces.settings.merge"), value: "merge" },
    { label: t("workspaces.settings.rebase"), value: "rebase" },
  ] as const;

  const content = (
    <View style={{ gap: 16 }}>
      <View style={{ gap: 6 }}>
        <Text style={{ color: uiTheme.colors.text, fontSize: 24, fontWeight: "600" }}>{t("workspaces.settings.hostTitle")}</Text>
        <Text style={{ color: uiTheme.colors.muted, fontSize: 13, lineHeight: 19 }}>{t("workspaces.settings.hostIntro")}</Text>
      </View>

      <SettingsSection title={t("workspaces.settings.runtime")}>
        <SettingsInput
          label={t("workspaces.settings.stateDirectory")}
          hint={t("workspaces.settings.stateDirectoryHint")}
          initialValue={draft.stateDir ?? ""}
          onChangeText={() => undefined}
          disabled
        />
        {input("defaultBranch", t("workspaces.settings.defaultBranch"), t("workspaces.settings.defaultBranchHint"))}
        {input("globalMemoryDir", t("workspaces.settings.globalMemoryDirectory"))}
        <SettingsSelect
          label={t("workspaces.settings.globalMemoryMode")}
          value={(draft.globalMemoryMode as "off" | "read-only" | "propose") ?? "read-only"}
          options={[
            { label: t("workspaces.settings.off"), value: "off" },
            { label: t("workspaces.settings.readOnly"), value: "read-only" },
            { label: t("workspaces.settings.propose"), value: "propose" },
          ]}
          onValueChange={(value) => set("globalMemoryMode")(value)}
        />
      </SettingsSection>

      <SettingsSection title={t("workspaces.settings.workspaceDefaults")}>
        {defaultInput("provider", t("workspaces.settings.provider"))}
        {defaultInput("verificationProfile", t("workspaces.settings.verificationProfile"))}
        <SettingsSelect
          label={t("workspaces.settings.automationMode")}
          hint={t("workspaces.settings.automationModeHint")}
          value={defaultsDraft?.automationMode ?? "auto-low-risk"}
          options={automationOptions}
          onValueChange={(value) => setDefault("automationMode", value as WorkspaceDefaults["automationMode"])}
        />
        {defaultNumber("vetoWindowMinutes", t("workspaces.settings.vetoWindow"))}
        <SettingsSelect
          label={t("workspaces.settings.mergeMethod")}
          value={defaultsDraft?.mergeMethod ?? "squash"}
          options={mergeOptions}
          onValueChange={(value) => setDefault("mergeMethod", value as WorkspaceDefaults["mergeMethod"])}
        />
        {defaultNumber("rsiCooldownMinutes", t("workspaces.settings.rsiCooldown"))}
        {defaultInput("nightlyTime", t("workspaces.settings.nightlyTime"))}
        {defaultInput("timezone", t("workspaces.settings.timezone"))}
      </SettingsSection>

      <SettingsAction label={t("workspaces.settings.hostTitle")} actionLabel={t("workspaces.settings.saveHost")} onPress={submit} />
      {message ? <Text style={{ color: uiTheme.colors.muted, fontSize: 12, lineHeight: 18 }}>{message === "saved" ? t("workspaces.settings.hostSavedDetail") : message.error}</Text> : null}

      <View style={{ gap: 6, marginTop: 8 }}>
        <Text style={{ color: uiTheme.colors.text, fontSize: 24, fontWeight: "600" }}>{t("workspaces.settings.workspaceTitle")}</Text>
        <Text style={{ color: uiTheme.colors.muted, fontSize: 13, lineHeight: 19 }}>{t("workspaces.settings.workspaceIntro")}</Text>
      </View>
      {!workspaceId ? (
        <Text style={{ color: uiTheme.colors.muted, fontSize: 13, lineHeight: 19 }}>{t("workspaces.settings.selectWorkspace")}</Text>
      ) : wsQuery.isPending ? (
        <Text style={{ color: uiTheme.colors.muted, fontSize: 13 }}>{t("workspaces.settings.workspaceLoading")}</Text>
      ) : wsQuery.isError ? (
        <Text style={{ color: uiTheme.colors.danger, fontSize: 13 }}>{t("workspaces.settings.workspaceLoadError", { error: String(wsQuery.error) })}</Text>
      ) : (
        <>
          <SettingsSection title={t("workspaces.settings.binding")}>
            <SettingsInput label={t("workspaces.settings.repositoryPath")} hint={t("workspaces.settings.repositoryPathHint")} initialValue={workspaceConfig?.repoPath ?? "—"} onChangeText={() => undefined} disabled />
            <SettingsInput label={t("workspaces.settings.project")} hint={t("workspaces.settings.projectHint")} initialValue={workspaceConfig?.paseoProjectId ?? "—"} onChangeText={() => undefined} disabled />
            <SettingsInput label={t("workspaces.settings.baseBranch")} hint={t("workspaces.settings.baseBranchHint")} initialValue={workspaceConfig?.baseBranch ?? "—"} onChangeText={() => undefined} disabled />
          </SettingsSection>

          <SettingsSection title={t("workspaces.settings.automation")}>
            {wsInput("provider", t("workspaces.settings.provider"))}
            {wsInput("verificationProfile", t("workspaces.settings.verificationProfile"))}
            <SettingsSelect
              label={t("workspaces.settings.automationMode")}
              hint={t("workspaces.settings.automationModeHint")}
              value={(wsDraft.automationMode as "observe" | "propose" | "auto-low-risk") ?? "auto-low-risk"}
              options={automationOptions}
              onValueChange={(value) => wsSet("automationMode")(value)}
            />
            {wsInput("vetoWindowMinutes", t("workspaces.settings.vetoWindow"))}
            <SettingsSelect
              label={t("workspaces.settings.mergeMethod")}
              value={(wsDraft.mergeMethod as "squash" | "merge" | "rebase") ?? "squash"}
              options={mergeOptions}
              onValueChange={(value) => wsSet("mergeMethod")(value)}
            />
          </SettingsSection>

          <SettingsSection title={t("workspaces.settings.rsiLearning")}>
            {wsInput("rsiCooldownMinutes", t("workspaces.settings.rsiCooldown"))}
            {wsInput("nightlyTime", t("workspaces.settings.nightlyTime"))}
            {wsInput("timezone", t("workspaces.settings.timezone"))}
          </SettingsSection>

          <SettingsSection title={t("workspaces.settings.rsiPolicy")}>
            <SettingsSwitch label={t("workspaces.settings.autoImplementation")} value={Boolean(policyDraft?.enabled)} onValueChange={(value) => setPolicyDraft((current) => current ? { ...current, enabled: value } : current)} />
            <SettingsSelect
              label={t("workspaces.settings.maxRisk")}
              value={(policyDraft?.maxRisk as "low" | "medium" | "high") ?? "low"}
              options={[
                { label: t("workspaces.risk.low"), value: "low" },
                { label: t("workspaces.risk.medium"), value: "medium" },
                { label: t("workspaces.risk.high"), value: "high" },
              ]}
              onValueChange={(value) => setPolicyDraft((current) => current ? { ...current, maxRisk: value as RsiPolicy["maxRisk"] } : current)}
            />
            <SettingsSwitch label={t("workspaces.settings.allowLogicFixes")} value={Boolean(policyDraft?.allowLogicFixes)} onValueChange={(value) => setPolicyDraft((current) => current ? { ...current, allowLogicFixes: value } : current)} />
            <SettingsSwitch label={t("workspaces.settings.requireRegression")} value={Boolean(policyDraft?.requireRegressionTestForLogicFix)} onValueChange={(value) => setPolicyDraft((current) => current ? { ...current, requireRegressionTestForLogicFix: value } : current)} />
            {policyInput("maxAutoImplementationsPerCycle", t("workspaces.settings.maxImplementations"))}
            {policyInput("maxAgentCallsPerScan", t("workspaces.settings.maxAgentCalls"))}
            {policyInput("maxScanDurationMs", t("workspaces.settings.maxScanDuration"))}
            {policyLines("allowedOpportunityTypes", t("workspaces.settings.allowedTypes"), t("workspaces.settings.onePerLine"))}
            {policyLines("allowedPaths", t("workspaces.settings.allowedPaths"), t("workspaces.settings.onePerLine"))}
          </SettingsSection>

          <SettingsSection title={t("workspaces.settings.runtime")}>
            <SettingsSwitch label={t("workspaces.settings.paused")} hint={t("workspaces.settings.pausedHint")} value={wsDraft.paused === "true"} onValueChange={(value) => wsSet("paused")(String(value))} />
          </SettingsSection>

          <SettingsAction label={t("workspaces.settings.workspaceTitle")} actionLabel={t("workspaces.settings.saveWorkspace")} onPress={submitWorkspace} />
          {wsMessage ? <Text style={{ color: uiTheme.colors.muted, fontSize: 12, lineHeight: 18 }}>{wsMessage === "saved" ? t("workspaces.settings.workspaceSaved") : wsMessage.error}</Text> : null}
        </>
      )}
    </View>
  );

  if (embedded) return content;
  return <ScrollView style={{ flex: 1, backgroundColor: uiTheme.colors.background }} contentContainerStyle={{ padding: 16, gap: 16, paddingBottom: 40 }}>{content}</ScrollView>;
}
