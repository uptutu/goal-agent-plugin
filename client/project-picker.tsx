import { useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";

import type { ProjectSummary } from "../shared/project";
import type { en } from "./locales/console";
import { useMessages, type Translate } from "./messages";
import { SetupCard } from "./setup-card";
import type { GoalAgentTheme } from "./theme";
import type { ProjectSelection } from "./use-project-selection";

const STATUS_TONE: Record<ProjectSummary["status"], "success" | "warning" | "danger" | "muted"> = {
  active: "success",
  archived: "muted",
  missing: "danger",
  inaccessible: "warning",
};

// The server sends these canned messages alongside free-form reasons.
const REASON_KEYS = new Map<string, `projects.reasons.${keyof typeof en.projects.reasons}`>([
  ["Project is archived", "projects.reasons.archived"],
  ["Project not found in Paseo", "projects.reasons.missing"],
  ["Project directory is not accessible", "projects.reasons.inaccessible"],
  ["Paseo project list unavailable; projects shown read-only from persisted state", "projects.reasons.listOutage"],
  ["Paseo unreachable; project shown read-only from persisted state", "projects.reasons.resolveOutage"],
]);

export type ProjectPickerVariant = "sidebar" | "topbar" | "rail";

/**
 * Project picker for the console shell.
 *
 * The list is one row per Paseo **Project**, never per session: a Project with five sessions is
 * one row, and a Project with no live session is still a row. Non-active Projects stay selectable,
 * because reading their history is always allowed — only *new work* is gated.
 *
 * Three variants mirror the prototype's placements: `sidebar` is the project switch inside the
 * 240px rail, `rail` is the 44px glyph inside the collapsed 68px icon rail, and `topbar` is the
 * compact trigger used by the standalone settings and RSI entries.
 */
export function ProjectPicker({ selection, theme, variant = "topbar" }: { selection: ProjectSelection; theme: GoalAgentTheme; variant?: ProjectPickerVariant }) {
  const { t } = useMessages();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const uiTheme = theme;

  const projects = selection.projects;
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return projects;
    return projects.filter((project) =>
      `${project.title} ${project.directory} ${project.branch} ${project.projectId}`
        .toLowerCase()
        .includes(needle),
    );
  }, [projects, query]);

  const selected = selection.project;
  const triggerLabel = selection.selectedScope
    ? selected?.title ?? selection.selectedScope
    : t("projects.select");
  const triggerNote = selection.selectedScope
    ? selected ? t(`projects.status.${selected.status}`) : t("projects.selectedLoading")
    : t("projects.noneSelected");

  const close = () => { setOpen(false); setQuery(""); };
  const pick = (scope: string) => {
    selection.selectProject(scope);
    close();
  };

  const sidebar = variant === "sidebar";
  const rail = variant === "rail";

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("projects.scopeLabel", { title: triggerLabel })}
        onPress={() => setOpen(true)}
        style={[
          sidebar ? styles.sidebarTrigger : rail ? styles.railTrigger : styles.topbarTrigger,
          { borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.control },
        ]}
      >
        <Icon name="FolderGit2" size={rail ? 18 : sidebar ? 16 : 14} color={uiTheme.colors.accent} />
        {rail ? null : (
          <View style={styles.triggerCopy}>
            <Text numberOfLines={1} style={[styles.triggerLabel, { color: uiTheme.colors.text }]}>{triggerLabel}</Text>
            {sidebar ? null : <Text numberOfLines={1} style={[styles.triggerNote, { color: uiTheme.colors.muted }]}>{triggerNote}</Text>}
          </View>
        )}
        {rail ? null : <Icon name="ChevronDown" size={14} color={uiTheme.colors.muted} />}
      </Pressable>

      <Modal open={open} onOpenChange={(next) => (next ? setOpen(true) : close())} title={t("projects.select")} icon={<Icon name="FolderGit2" size={18} color={uiTheme.colors.accent} />}>
        <Modal.Content>
          <View style={styles.pickerBody}>
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder={t("projects.search")}
              placeholderTextColor={uiTheme.colors.muted}
              accessibilityLabel={t("projects.search")}
              style={[styles.search, { color: uiTheme.colors.text, borderColor: uiTheme.colors.border, backgroundColor: uiTheme.colors.surface }]}
            />

            {selection.listPending && projects.length === 0 ? (
              <Text style={[styles.hint, { color: uiTheme.colors.muted }]}>{t("projects.loading")}</Text>
            ) : null}
            {selection.listError ? (
              <View style={[styles.stateCard, { borderColor: uiTheme.colors.danger }]}>
                <SetupCard theme={uiTheme} />
                <Text style={[styles.stateTitle, { color: uiTheme.colors.text }]}>{t("projects.loadError")}</Text>
                <Text style={[styles.rowMeta, { color: uiTheme.colors.muted }]}>{selection.listError}</Text>
                <Pressable accessibilityRole="button" onPress={selection.reloadProjects} style={[styles.secondaryButton, { borderColor: uiTheme.colors.border }]}>
                  <Text style={[styles.buttonText, { color: uiTheme.colors.text }]}>{t("shell.retry")}</Text>
                </Pressable>
              </View>
            ) : null}
            {selection.selectError ? (
              <Text style={[styles.warning, { color: uiTheme.colors.warning }]}>{selection.selectError}</Text>
            ) : null}
            {!selection.listPending && !selection.listError && projects.length === 0 ? (
              <View style={[styles.stateCard, { borderColor: uiTheme.colors.border }]}>
                <Text style={[styles.stateTitle, { color: uiTheme.colors.text }]}>{t("projects.emptyTitle")}</Text>
                <Text style={[styles.rowMeta, { color: uiTheme.colors.muted }]}>{t("projects.emptyDetail")}</Text>
                <Pressable accessibilityRole="button" onPress={selection.reloadProjects} style={[styles.secondaryButton, { borderColor: uiTheme.colors.border }]}>
                  <Text style={[styles.buttonText, { color: uiTheme.colors.text }]}>{t("shell.retry")}</Text>
                </Pressable>
              </View>
            ) : null}

            {filtered.map((project) => (
              <ProjectRow key={project.scope} project={project} selectedScope={selection.selectedScope} onSelect={pick} theme={uiTheme} t={t} />
            ))}
            {query.trim() && filtered.length === 0 && projects.length > 0 ? (
              <Text style={[styles.hint, { color: uiTheme.colors.muted }]}>{t("projects.noMatch", { query: query.trim() })}</Text>
            ) : null}
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

function ProjectRow({ project, selectedScope, onSelect, theme, t }: {
  project: ProjectSummary;
  selectedScope: string | null;
  onSelect: (scope: string) => void;
  theme: GoalAgentTheme;
  t: Translate;
}) {
  const tone = STATUS_TONE[project.status];
  const color = theme.colors[tone === "muted" ? "muted" : tone];
  const selected = selectedScope === project.scope;
  const status = t(`projects.status.${project.status}`);
  const reason = project.unavailableReason;
  const reasonKey = reason ? REASON_KEYS.get(reason) : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("projects.rowLabel", { title: project.title, status })}
      accessibilityState={{ selected }}
      onPress={() => onSelect(project.scope)}
      style={[styles.row, { borderColor: theme.colors.border, backgroundColor: selected ? theme.colors.control : "transparent" }]}
    >
      <View style={styles.rowHeading}>
        <Text numberOfLines={1} style={[styles.rowTitle, { color: theme.colors.text }]}>{project.title}</Text>
        <Text style={[styles.status, { color }]}>{status}</Text>
        {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
      </View>
      <Text numberOfLines={1} style={[styles.rowMeta, { color: theme.colors.muted }]}>
        {project.branch || t("projects.noBranch")} · {t("projects.sessionCount", { count: project.activeWorkspaces })}
      </Text>
      <Text numberOfLines={1} style={[styles.rowMeta, { color: theme.colors.muted }]}>{project.directory || t("projects.noDirectory")}</Text>
      {project.paused ? <Text style={[styles.rowMeta, { color: theme.colors.warning }]}>{t("projects.paused")}</Text> : null}
      {reason ? (
        <Text style={[styles.warning, { color: theme.colors.warning }]}>{t("projects.unavailable", { reason: reasonKey ? t(reasonKey) : reason })}</Text>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  sidebarTrigger: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 8, minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8, width: "100%" },
  railTrigger: { width: 44, height: 44, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  topbarTrigger: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 6, minHeight: 44, flexDirection: "row", alignItems: "center", gap: 6, maxWidth: 220, flexShrink: 1 },
  triggerCopy: { flexShrink: 1, gap: 1, flex: 1 },
  triggerLabel: { fontSize: 13, fontWeight: "600" },
  triggerNote: { fontSize: 11 },
  pickerBody: { gap: 8 },
  search: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, padding: 10, fontSize: 13, minHeight: 44 },
  row: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 10, gap: 4 },
  rowHeading: { flexDirection: "row", alignItems: "center", gap: 8 },
  rowTitle: { fontSize: 13, fontWeight: "600", flexShrink: 1 },
  status: { fontSize: 11, fontWeight: "600" },
  rowMeta: { fontSize: 11 },
  warning: { fontSize: 11, lineHeight: 16 },
  hint: { fontSize: 12 },
  stateCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, gap: 6 },
  stateTitle: { fontSize: 13, fontWeight: "600" },
  secondaryButton: { minHeight: 44, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", alignSelf: "flex-start" },
  buttonText: { fontSize: 12, fontWeight: "600" },
});
