import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { projectWorkflowInitializeRpc, projectWorkflowRpc } from "../shared/project-workflow-rpc";
import { useMessages } from "./messages";
import type { GoalAgentTheme } from "./theme";

export function ProjectWorkflowCard({ scope, theme, onInitialized }: { scope: string; theme: GoalAgentTheme; onInitialized: () => void }) {
  const { t } = useMessages();
  const client = useQueryClient();
  const toast = useToast();
  const read = useRpc(projectWorkflowRpc);
  const initialize = useRpc(projectWorkflowInitializeRpc);
  const query = useQuery({
    queryKey: ["goal-agent", "project-workflow", scope],
    queryFn: () => read({ workspaceId: scope }),
    staleTime: 15_000,
  });
  const mutation = useMutation({
    mutationFn: () => initialize({ workspaceId: scope }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["goal-agent", "project-workflow", scope] });
      await client.invalidateQueries({ queryKey: ["goal-agent"] });
      toast.show(t("project.workflow.started"), { variant: "success" });
      onInitialized();
    },
    onError: (error) => toast.error(String(error)),
  });
  const workflow = query.data?.workflow;
  if (query.isError) {
    return (
      <View nativeID="goal-agent-project-workflow" accessibilityLiveRegion="polite" style={[styles.card, { borderColor: theme.colors.warning, backgroundColor: theme.colors.surface }]}>
        <Icon name="Info" size={18} color={theme.colors.warning} />
        <View style={styles.copy}>
          <Text style={[styles.title, { color: theme.colors.text }]}>{t("project.workflow.title")}</Text>
          <Text style={[styles.detail, { color: theme.colors.danger }]}>{t("project.workflow.checkFailed", { error: String(query.error) })}</Text>
          <Pressable accessibilityRole="button" onPress={() => void query.refetch()} style={[styles.button, { borderColor: theme.colors.border }]}>
            <Text style={[styles.buttonText, { color: theme.colors.text }]}>{t("project.workflow.retry")}</Text>
          </Pressable>
        </View>
      </View>
    );
  }
  if (!workflow || workflow.status === "ready") return null;
  const unavailable = workflow.status === "unavailable" || workflow.pendingBranchReview === true;
  return (
    <View nativeID="goal-agent-project-workflow" accessibilityLiveRegion="polite" style={[styles.card, { borderColor: theme.colors.warning, backgroundColor: theme.colors.surface }]}>
      <Icon name="Info" size={18} color={theme.colors.warning} />
      <View style={styles.copy}>
        <Text style={[styles.title, { color: theme.colors.text }]}>{t("project.workflow.title")}</Text>
        <Text style={[styles.detail, { color: theme.colors.muted }]}>{t(workflow.pendingBranchReview ? "project.workflow.pendingReview" : `project.workflow.${workflow.status}`)}</Text>
        <Text style={[styles.detail, { color: theme.colors.muted }]}>{t("project.workflow.files", { files: workflow.files.map((file) => `${file.path}: ${file.exists ? file.readable ? t("project.workflow.present") : t("project.workflow.unreadable") : t("project.workflow.missingFile")}`).join(" · ") })}</Text>
        <Text style={[styles.detail, { color: theme.colors.muted }]}>{t("project.workflow.branches", { branches: (workflow.branches ?? []).map(branch => `${branch.name}: ${branch.sha ? t("project.workflow.present") : t("project.workflow.missingFile")}`).join(" · ") })}</Text>
        <Text style={[styles.detail, { color: theme.colors.muted }]}>{t("project.workflow.preserve")}</Text>
        <Pressable
          accessibilityRole="button"
          disabled={unavailable || mutation.isPending}
          onPress={() => mutation.mutate()}
          style={[styles.button, { backgroundColor: theme.colors.accent, opacity: unavailable || mutation.isPending ? 0.5 : 1 }]}
        >
          <Text style={[styles.buttonText, { color: theme.colors.onAccent }]}>{t(mutation.isPending ? "project.workflow.starting" : "project.workflow.initialize")}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, gap: 10, flexDirection: "row" },
  copy: { flex: 1, gap: 6 },
  title: { fontSize: 14, fontWeight: "600" },
  detail: { fontSize: 12, lineHeight: 18 },
  button: { minHeight: 36, borderRadius: 8, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", alignSelf: "flex-start" },
  buttonText: { fontSize: 12, fontWeight: "600" },
});
