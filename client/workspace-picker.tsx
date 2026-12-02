import { useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";

import type { WorkspaceSummary } from "../shared/workspace";
import type { en } from "./locales/workspaces";
import { useMessages, type Translate } from "./messages";
import type { GoalAgentTheme } from "./theme";
import { createGoalAgentTheme } from "./theme";
import type { WorkspaceSelection } from "./use-workspace-selection";

const STATUS_TONE: Record<WorkspaceSummary["status"], "success" | "warning" | "danger" | "muted"> = {
  active: "success",
  archived: "muted",
  missing: "danger",
  inaccessible: "warning",
};

// The existing RPC sends these canned messages alongside free-form reasons.
const REASON_KEYS = new Map<string, `workspaces.picker.reasons.${keyof typeof en.picker.reasons}`>([
  ["Workspace is archived", "workspaces.picker.reasons.archived"],
  ["Workspace not found in Paseo", "workspaces.picker.reasons.missing"],
  ["Workspace directory is not accessible", "workspaces.picker.reasons.inaccessible"],
  ["Paseo Workspace list unavailable; Workspaces shown read-only from persisted state", "workspaces.picker.reasons.listOutage"],
  ["Paseo unreachable; Workspace shown read-only from persisted state", "workspaces.picker.reasons.resolveOutage"],
]);

/**
 * Workspace picker for the screen top bars: search, project name, branch, status, and the
 * unavailable reason. Non-active Workspaces stay selectable, because reading their history is
 * always allowed — only *new work* is gated. Phase 4 removed the "All workspaces" row: there is no
 * unscoped snapshot to return to, so every row is a real Workspace.
 */
export function WorkspacePicker({ selection, theme }: { selection: WorkspaceSelection; theme: PluginScreenProps["theme"] }) {
  const { t } = useMessages();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const uiTheme = useMemo(() => createGoalAgentTheme(theme), [theme]);

  const workspaces = selection.workspaces;
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return workspaces;
    return workspaces.filter((workspace) =>
      `${workspace.title} ${workspace.projectDisplayName} ${workspace.directory} ${workspace.branch} ${workspace.workspaceId}`
        .toLowerCase()
        .includes(needle),
    );
  }, [workspaces, query]);

  const selected = selection.workspace;
  const triggerLabel = selection.selectedWorkspaceId
    ? selected?.title ?? selection.selectedWorkspaceId
    : t("workspaces.picker.select");
  const triggerNote = selection.selectedWorkspaceId
    ? selected ? t(`workspaces.status.${selected.status}`) : t("workspaces.picker.selectedLoading")
    : t("workspaces.picker.noneSelected");

  const close = () => { setOpen(false); setQuery(""); };
  const pick = (workspaceId: string) => {
    selection.selectWorkspace(workspaceId);
    close();
  };

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("workspaces.picker.scopeLabel", { title: triggerLabel })}
        onPress={() => setOpen(true)}
        style={[styles.trigger, { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control }]}
      >
        <Icon name="FolderGit2" size={14} color={uiTheme.colors.muted} />
        <View style={styles.triggerCopy}>
          <Text numberOfLines={1} style={[styles.triggerLabel, { color: uiTheme.colors.text }]}>{triggerLabel}</Text>
          <Text numberOfLines={1} style={[styles.triggerNote, { color: uiTheme.colors.muted }]}>{triggerNote}</Text>
        </View>
        <Icon name="ChevronDown" size={14} color={uiTheme.colors.muted} />
      </Pressable>

      <Modal open={open} onOpenChange={(next) => (next ? setOpen(true) : close())} title={t("workspaces.picker.select")} icon={<Icon name="FolderGit2" size={18} color={uiTheme.colors.accent} />}>
        <Modal.Content>
          <View style={styles.pickerBody}>
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder={t("workspaces.picker.search")}
              placeholderTextColor={uiTheme.colors.muted}
              accessibilityLabel={t("workspaces.picker.search")}
              style={[styles.search, { color: uiTheme.colors.text, borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.surface }]}
            />

            {selection.listPending && workspaces.length === 0 ? (
              <Text style={[styles.hint, { color: uiTheme.colors.muted }]}>{t("workspaces.picker.loading")}</Text>
            ) : null}
            {selection.listError ? (
              <View style={[styles.stateCard, { borderColor: uiTheme.colors.danger }]}>
                <Text style={[styles.stateTitle, { color: uiTheme.colors.text }]}>{t("workspaces.picker.loadError")}</Text>
                <Text style={[styles.rowMeta, { color: uiTheme.colors.muted }]}>{selection.listError}</Text>
                <Pressable accessibilityRole="button" onPress={selection.reloadWorkspaces} style={[styles.secondaryButton, { borderColor: uiTheme.colors.border }]}>
                  <Text style={[styles.buttonText, { color: uiTheme.colors.text }]}>{t("workspaces.retry")}</Text>
                </Pressable>
              </View>
            ) : null}
            {selection.selectError ? (
              <Text style={[styles.warning, { color: uiTheme.colors.warning }]}>{selection.selectError}</Text>
            ) : null}
            {!selection.listPending && !selection.listError && workspaces.length === 0 ? (
              <View style={[styles.stateCard, { borderColor: uiTheme.colors.border }]}>
                <Text style={[styles.stateTitle, { color: uiTheme.colors.text }]}>{t("workspaces.picker.emptyTitle")}</Text>
                <Text style={[styles.rowMeta, { color: uiTheme.colors.muted }]}>{t("workspaces.picker.emptyDetail")}</Text>
                <Pressable accessibilityRole="button" onPress={selection.reloadWorkspaces} style={[styles.secondaryButton, { borderColor: uiTheme.colors.border }]}>
                  <Text style={[styles.buttonText, { color: uiTheme.colors.text }]}>{t("workspaces.retry")}</Text>
                </Pressable>
              </View>
            ) : null}

            {filtered.map((workspace) => (
              <WorkspaceRow key={workspace.workspaceId} workspace={workspace} selectedWorkspaceId={selection.selectedWorkspaceId} onSelect={pick} theme={uiTheme} t={t} />
            ))}
            {query.trim() && filtered.length === 0 && workspaces.length > 0 ? (
              <Text style={[styles.hint, { color: uiTheme.colors.muted }]}>{t("workspaces.picker.noMatch", { query: query.trim() })}</Text>
            ) : null}
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

function WorkspaceRow({ workspace, selectedWorkspaceId, onSelect, theme, t }: {
  workspace: WorkspaceSummary;
  selectedWorkspaceId: string | null;
  onSelect: (workspaceId: string) => void;
  theme: GoalAgentTheme;
  t: Translate;
}) {
  const tone = STATUS_TONE[workspace.status];
  const color = theme.colors[tone === "muted" ? "muted" : tone];
  const selected = selectedWorkspaceId === workspace.workspaceId;
  const status = t(`workspaces.status.${workspace.status}`);
  const reason = workspace.unavailableReason;
  const reasonKey = reason ? REASON_KEYS.get(reason) : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("workspaces.picker.rowLabel", { title: workspace.title, status })}
      accessibilityState={{ selected }}
      onPress={() => onSelect(workspace.workspaceId)}
      style={[styles.row, { borderColor: theme.colors.border, backgroundColor: selected ? theme.colors.control : "transparent" }]}
    >
      <View style={styles.rowHeading}>
        <Text numberOfLines={1} style={[styles.rowTitle, { color: theme.colors.text }]}>{workspace.title}</Text>
        <Text style={[styles.status, { color }]}>{status}</Text>
        {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
      </View>
      <Text numberOfLines={1} style={[styles.rowMeta, { color: theme.colors.muted }]}>
        {workspace.projectDisplayName || workspace.paseoProjectId || t("workspaces.picker.unknownProject")} · {workspace.branch || t("workspaces.picker.noBranch")}
      </Text>
      <Text numberOfLines={1} style={[styles.rowMeta, { color: theme.colors.muted }]}>{workspace.directory || t("workspaces.picker.noDirectory")}</Text>
      {workspace.paused ? <Text style={[styles.rowMeta, { color: theme.colors.warning }]}>{t("workspaces.picker.paused")}</Text> : null}
      {reason ? (
        <Text style={[styles.warning, { color: theme.colors.warning }]}>{t("workspaces.picker.unavailable", { reason: reasonKey ? t(reasonKey) : reason })}</Text>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  trigger: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 6, flexDirection: "row", alignItems: "center", gap: 6, maxWidth: 220, flexShrink: 1 },
  triggerCopy: { flexShrink: 1, gap: 1 },
  triggerLabel: { fontSize: 12, fontWeight: "600" },
  triggerNote: { fontSize: 11 },
  pickerBody: { gap: 8 },
  search: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, padding: 10, fontSize: 13 },
  row: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 10, gap: 4 },
  rowHeading: { flexDirection: "row", alignItems: "center", gap: 8 },
  rowTitle: { fontSize: 13, fontWeight: "600", flexShrink: 1 },
  status: { fontSize: 11, fontWeight: "600" },
  rowMeta: { fontSize: 11 },
  warning: { fontSize: 11, lineHeight: 16 },
  hint: { fontSize: 12 },
  stateCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, gap: 6 },
  stateTitle: { fontSize: 13, fontWeight: "600" },
  secondaryButton: { minHeight: 36, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", alignSelf: "flex-start" },
  buttonText: { fontSize: 12, fontWeight: "600" },
});
