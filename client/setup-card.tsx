import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import { stateSettings } from "../shared/settings";
import { setupSuggestRpc } from "../shared/setup-rpc";
import { useMessages } from "./messages";
import { setupState } from "./setup-state";
import type { GoalAgentTheme } from "./theme";

/**
 * The first-run form.
 *
 * The plugin needs a state directory before it can serve Projects, and the state directory is
 * native-authoritative. The form writes the native document directly, so the operator never has to
 * leave the console, and the daemon boots with the new value on the next call — no reload.
 */
export function SetupCard({ theme }: { theme: GoalAgentTheme }) {
  const { t } = useMessages();
  const toast = useToast();
  const client = useQueryClient();
  const settings = useSettings(stateSettings);
  const suggest = useRpc(setupSuggestRpc);
  const [path, setPath] = useState<string | null>(null);
  const configured = useRef(false);

  const suggestion = useQuery({
    queryKey: ["goal-agent", "setup", "suggest"],
    queryFn: () => suggest({}),
    staleTime: Infinity,
  });

  const state = setupState(
    settings.status === "ready"
      ? { status: settings.status, values: settings.values as Record<string, unknown> }
      : { status: settings.status },
  );

  // The daemon boots the plugin with the new state directory on the next call, so the Project list
  // is refetched once the native document reports the value.
  useEffect(() => {
    if (!state.stateDir) {
      configured.current = false;
      return;
    }
    if (configured.current) return;
    configured.current = true;
    void client.invalidateQueries({ queryKey: ["goal-agent"] });
  }, [state.stateDir, client]);

  // Nothing to ask for once the plugin has a state directory.
  if (!state.needsStateDir) return null;

  const value = path ?? suggestion.data?.stateDir ?? "";
  // A relative path would resolve against the daemon's working directory, which is not where the
  // operator meant it to go; a `..` segment would walk out of the directory they typed.
  const next = value.trim();
  const invalid = next.length > 0 && (!next.startsWith("/") || next.split("/").includes(".."));

  const save = async () => {
    if (!next || invalid || settings.status !== "ready") return;
    // The SDK promises save never throws; the guard keeps a broken host from leaving an unhandled
    // rejection behind anyway.
    try {
      const saved = await settings.save({ ...settings.values, stateDir: next }, settings.revision);
      if (!saved) {
        toast.error(t("setup.saveError", { error: settings.saveError ?? "" }));
        return;
      }
      toast.show(t("setup.saved"), { variant: "success" });
    } catch (error) {
      toast.error(t("setup.saveError", { error: String(error) }));
    }
  };

  return (
    <View style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
      <Text style={[styles.title, { color: theme.colors.text }]}>{t("setup.title")}</Text>
      <Text style={[styles.detail, { color: theme.colors.muted }]}>{t("setup.detail")}</Text>
      <TextInput
        value={value}
        onChangeText={setPath}
        placeholder={t("setup.pathPlaceholder")}
        placeholderTextColor={theme.colors.muted}
        accessibilityLabel={t("setup.pathLabel")}
        autoCapitalize="none"
        autoCorrect={false}
        style={[styles.input, { color: theme.colors.text, borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
      />
      {suggestion.data?.stateDir ? (
        <Text style={[styles.hint, { color: theme.colors.muted }]}>{t("setup.suggestion", { path: suggestion.data.stateDir })}</Text>
      ) : null}
      {invalid ? <Text style={[styles.warning, { color: theme.colors.warning }]}>{t("setup.pathInvalid")}</Text> : null}
      <Pressable accessibilityRole="button" onPress={save} style={[styles.button, { backgroundColor: theme.colors.accent }]}>
        <Text style={[styles.buttonText, { color: theme.colors.onAccent }]}>{t("setup.save")}</Text>
      </Pressable>
      <Text style={[styles.hint, { color: theme.colors.muted }]}>{t("setup.elsewhere")}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, gap: 8 },
  title: { fontSize: 14, fontWeight: "600" },
  detail: { fontSize: 12, lineHeight: 18 },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, padding: 10, fontSize: 13 },
  hint: { fontSize: 11, lineHeight: 16 },
  warning: { fontSize: 11, lineHeight: 16 },
  button: { minHeight: 36, borderRadius: 8, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", alignSelf: "flex-start" },
  buttonText: { fontSize: 12, fontWeight: "600" },
});
