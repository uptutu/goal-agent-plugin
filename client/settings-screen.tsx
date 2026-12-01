import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { settingsReadRpc, settingsSaveRpc } from "../shared/settings-rpc";
import { useScreenStyles } from "./goal-composer";

export function SettingsScreen({ theme }: PluginScreenProps) {
  const read = useRpc(settingsReadRpc);
  const save = useRpc(settingsSaveRpc);
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["goal-agent", "settings"], queryFn: () => read({}) });
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const styles = useScreenStyles(theme);
  useEffect(() => { if (query.data) setDraft(Object.fromEntries(Object.entries(query.data.values).map(([key, value]) => [key, String(value)]))); }, [query.data]);
  if (query.isPending) return <Text>Loading settings…</Text>;
  if (query.isError) return <Text>Could not load settings: {String(query.error)}</Text>;
  const set = (key: string) => (value: string) => setDraft((current) => ({ ...current, [key]: value }));
  const submit = async () => {
    try {
      const result = await save({ revision: query.data!.revision, values: {
        stateDir: draft.stateDir ?? "", projectId: draft.projectId ?? "project_1", repoPath: draft.repoPath ?? "", defaultBranch: draft.defaultBranch ?? "main", provider: draft.provider ?? "",
        verificationProfile: draft.verificationProfile ?? "default", automationMode: (draft.automationMode as "observe" | "propose" | "auto-low-risk") ?? "auto-low-risk",
        nightlyTime: draft.nightlyTime ?? "03:00", timezone: draft.timezone ?? "UTC", vetoWindowMinutes: Number(draft.vetoWindowMinutes ?? 60),
        mergeMethod: (draft.mergeMethod as "squash" | "merge" | "rebase") ?? "squash", rsiCooldownMinutes: Number(draft.rsiCooldownMinutes ?? 60), paused: draft.paused === "true",
      } });
      setDraft(Object.fromEntries(Object.entries(result.values).map(([key, value]) => [key, String(value)])));
      setMessage("Saved operational settings. stateDir changes require the plugin settings CLI and a reload.");
      await client.invalidateQueries({ queryKey: ["goal-agent"] });
    } catch (error) { setMessage(String(error)); }
  };
  return <ScrollView style={styles.screen} contentContainerStyle={styles.content}><Text style={styles.title}>Settings</Text>
    <Text style={styles.muted}>The plugin is trusted, non-sandboxed code. Only confirmed specs and trusted repository commands are executed.</Text>
    {([["stateDir", "State directory"], ["repoPath", "Repository path"], ["provider", "Provider/model"], ["nightlyTime", "Nightly time (HH:mm)"], ["timezone", "IANA timezone"], ["vetoWindowMinutes", "Veto window (minutes)"], ["rsiCooldownMinutes", "RSI cooldown (minutes)"], ["defaultBranch", "Default branch"], ["automationMode", "Mode: observe / propose / auto-low-risk"], ["mergeMethod", "Merge: squash / merge / rebase"], ["paused", "Paused: true / false"]] as const).map(([key, label]) => <View key={key}><Text style={styles.section}>{label}</Text><TextInput style={styles.input} value={draft[key] ?? ""} onChangeText={set(key)} /></View>)}
    <Pressable onPress={submit}><Text style={styles.title}>Save</Text></Pressable>{message ? <Text>{message}</Text> : null}
  </ScrollView>;
}
