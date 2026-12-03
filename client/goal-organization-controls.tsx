import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";

import { canOrganizeGoal } from "../shared/goal-organization";
import type { GoalRow } from "../shared/snapshot";
import { goalActionRpc } from "../shared/rpc";
import { useMessages } from "./messages";
import type { GoalAgentTheme } from "./theme";

export function GoalOrganizationControls({ goal, theme, onChanged, compact = false }: {
  goal: GoalRow;
  theme: GoalAgentTheme;
  onChanged: () => void;
  compact?: boolean;
}) {
  const { t } = useMessages();
  const actionRpc = useRpc(goalActionRpc);
  const client = useQueryClient();
  const toast = useToast();
  const mutation = useMutation({
    mutationFn: (action: "archive" | "trash" | "restore") => {
      if (!goal.workspaceId) return Promise.reject(new Error(t("goals.noProjectOwner")));
      if (!canOrganizeGoal(goal, action)) return Promise.reject(new Error(t("goals.actionUnavailable")));
      return actionRpc({ workspaceId: goal.workspaceId, goalId: goal.id, action });
    },
    onSuccess: (_result, action) => {
      onChanged();
      void client.invalidateQueries({ queryKey: ["goal-agent"] });
      toast.show(t(action === "archive" ? "goals.archived" : action === "trash" ? "goals.trashed" : "goals.restored"), { variant: "success" });
    },
    onError: (error) => toast.error(String(error)),
  });

  const actions = (["archive", "trash", "restore"] as const).filter((action) => canOrganizeGoal(goal, action));
  if (actions.length === 0) return null;
  return (
    <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
      {actions.map((action) => (
        <Pressable
          key={action}
          accessibilityRole="button"
          accessibilityLabel={t(action === "archive" ? "goals.archiveGoal" : action === "trash" ? "goals.trashGoal" : "goals.restoreGoal")}
          disabled={mutation.isPending}
          onPress={() => mutation.mutate(action)}
          style={{ minHeight: compact ? 36 : 44, borderWidth: 1, borderColor: action === "trash" ? theme.colors.danger : theme.colors.border, borderRadius: 9, paddingHorizontal: 10, justifyContent: "center", opacity: mutation.isPending ? 0.5 : 1 }}
        >
          <Text style={{ color: action === "trash" ? theme.colors.danger : theme.colors.text, fontSize: 12, fontWeight: "600" }}>
            {t(action === "archive" ? "goals.archive" : action === "trash" ? "goals.trash" : "goals.restore")}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}
