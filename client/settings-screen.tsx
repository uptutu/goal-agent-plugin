import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsInput, SettingsSection, SettingsSelect, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";

import { settingsReadRpc, settingsSaveRpc } from "../shared/settings-rpc";
import { createGoalAgentTheme } from "./theme";

export function SettingsScreen({ theme, embedded = false }: Pick<PluginScreenProps, "theme" | "layout"> & { embedded?: boolean }) {
  const read = useRpc(settingsReadRpc);
  const save = useRpc(settingsSaveRpc);
  const client = useQueryClient();
  const toast = useToast();
  const uiTheme = createGoalAgentTheme(theme);
  const query = useQuery({ queryKey: ["goal-agent", "settings"], queryFn: () => read({}) });
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (query.data) setDraft(Object.fromEntries(Object.entries(query.data.values).map(([key, value]) => [key, String(value)])));
  }, [query.data]);

  if (query.isPending) return <Text style={{ color: uiTheme.colors.muted, padding: 24 }}>Loading settings…</Text>;
  if (query.isError) return <Text style={{ color: uiTheme.colors.danger, padding: 24 }}>Could not load settings: {String(query.error)}</Text>;

  const set = (key: string) => (value: string) => setDraft((current) => ({ ...current, [key]: value }));
  const submit = async () => {
    try {
      const result = await save({
        revision: query.data!.revision,
        values: {
          stateDir: draft.stateDir ?? "",
          projectId: draft.projectId ?? "project_1",
          repoPath: draft.repoPath ?? "",
          defaultBranch: draft.defaultBranch ?? "main",
          provider: draft.provider ?? "",
          verificationProfile: draft.verificationProfile ?? "default",
          automationMode: (draft.automationMode as "observe" | "propose" | "auto-low-risk") ?? "auto-low-risk",
          nightlyTime: draft.nightlyTime ?? "03:00",
          timezone: draft.timezone ?? "UTC",
          vetoWindowMinutes: Number(draft.vetoWindowMinutes ?? 60),
          mergeMethod: (draft.mergeMethod as "squash" | "merge" | "rebase") ?? "squash",
          rsiCooldownMinutes: Number(draft.rsiCooldownMinutes ?? 60),
          paused: draft.paused === "true",
        },
      });
      setDraft(Object.fromEntries(Object.entries(result.values).map(([key, value]) => [key, String(value)])));
      setMessage("Saved operational settings. stateDir changes require the plugin settings CLI and a reload.");
      toast.show("Settings saved.", { variant: "success" });
      await client.invalidateQueries({ queryKey: ["goal-agent"] });
    } catch (error) {
      setMessage(String(error));
      toast.error(String(error));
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

  const content = (
    <View style={{ gap: 16 }}>
      <View style={{ gap: 6 }}>
        <Text style={{ color: uiTheme.colors.text, fontSize: 24, fontWeight: "600" }}>Project settings</Text>
        <Text style={{ color: uiTheme.colors.muted, fontSize: 13, lineHeight: 19 }}>Control automation boundaries, RSI cadence, and nightly learning. The plugin is trusted, non-sandboxed code.</Text>
      </View>

      <SettingsSection title="Project">
        {input("repoPath", "Repository path")}
        {input("defaultBranch", "Default branch")}
        {input("provider", "Provider / model")}
        {input("verificationProfile", "Verification profile")}
      </SettingsSection>

      <SettingsSection title="Automation">
        <SettingsSelect
          label="Automation mode"
          hint="High-risk actions always require a person."
          value={(draft.automationMode as "observe" | "propose" | "auto-low-risk") ?? "auto-low-risk"}
          options={[
            { label: "Observe", value: "observe" },
            { label: "Propose", value: "propose" },
            { label: "Auto low risk", value: "auto-low-risk" },
          ]}
          onValueChange={(value) => set("automationMode")(value)}
        />
        {input("vetoWindowMinutes", "Veto window (minutes)")}
        <SettingsSelect
          label="Merge method"
          value={(draft.mergeMethod as "squash" | "merge" | "rebase") ?? "squash"}
          options={[
            { label: "Squash", value: "squash" },
            { label: "Merge", value: "merge" },
            { label: "Rebase", value: "rebase" },
          ]}
          onValueChange={(value) => set("mergeMethod")(value)}
        />
      </SettingsSection>

      <SettingsSection title="RSI and nightly learning">
        {input("rsiCooldownMinutes", "RSI cooldown (minutes)")}
        {input("nightlyTime", "Nightly time (HH:mm)")}
        {input("timezone", "IANA timezone")}
      </SettingsSection>

      <SettingsSection title="Runtime">
        {input("stateDir", "State directory", "Changes require the plugin settings CLI and a reload.")}
        <SettingsSwitch label="Project paused" value={draft.paused === "true"} onValueChange={(value) => set("paused")(String(value))} />
      </SettingsSection>

      <SettingsAction label="Operational settings" actionLabel="Save settings" onPress={submit} />
      {message ? <Text style={{ color: uiTheme.colors.muted, fontSize: 12, lineHeight: 18 }}>{message}</Text> : null}
    </View>
  );

  if (embedded) return content;
  return <ScrollView style={{ flex: 1, backgroundColor: uiTheme.colors.background }} contentContainerStyle={{ padding: 16, gap: 16, paddingBottom: 40 }}>{content}</ScrollView>;
}
