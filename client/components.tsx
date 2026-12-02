import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";

import type { GoalAgentTheme } from "./theme";
import { getGoalStatusMeta, goalStages, type GoalStatusTone } from "./goal-view";
import { useMessages } from "./messages";

const toneIcon: Record<GoalStatusTone, string> = {
  neutral: "Circle",
  accent: "CircleDashed",
  success: "CircleCheck",
  warning: "CircleAlert",
  danger: "CircleX",
};

export function StatusBadge({ status, label, theme }: { status: string; label?: string; theme: GoalAgentTheme }) {
  const { t } = useMessages();
  const meta = getGoalStatusMeta(status, t);
  const color = theme.colors[meta.tone === "neutral" ? "muted" : meta.tone];
  return (
    <View style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.control }]}>
      <Icon name={toneIcon[meta.tone]} size={16} color={color} />
      <Text style={[styles.badgeText, { color: theme.colors.text }]}>{label ?? meta.label}</Text>
    </View>
  );
}

/**
 * The six-stage progress spine.
 *
 * The prototype draws it as six equal columns joined by a connector line, with a 25px node per
 * stage: filled for a finished stage, ringed for the current one, and muted for the rest. React
 * Native has no CSS grid or pseudo-elements, so the connector is a real absolutely-positioned
 * view behind the nodes, and the progress segment is a second view whose width matches the
 * prototype's `left: 8.33%` / `width: 41.6%` geometry for the stages already passed.
 */
export function StageSpine({ status, theme, compact = false }: { status: string; theme: GoalAgentTheme; compact?: boolean }) {
  const { t } = useMessages();
  const current = getGoalStatusMeta(status).stage;
  const progress = Math.max(0, Math.min(1, current / goalStages.length));
  return (
    <View style={styles.spine} accessibilityLabel={t("stage.position", { current: current + 1, total: goalStages.length })}>
      <View style={[styles.spineConnector, { backgroundColor: theme.colors.border }]} />
      {progress > 0 ? (
        <View
          style={[
            styles.spineConnector,
            styles.spineProgress,
            { backgroundColor: theme.colors.accent, width: `${progress * 100}%` },
          ]}
        />
      ) : null}
      {goalStages.map((stage, index) => {
        const done = index < current;
        const active = index === current;
        const color = done || active ? theme.colors.accent : theme.colors.muted;
        return (
          <View key={stage} style={styles.spineStep} pointerEvents="none">
            <View
              style={[
                styles.spineNode,
                compact ? styles.spineNodeCompact : null,
                active
                  ? { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface }
                  : done
                    ? { borderColor: theme.colors.accent, backgroundColor: theme.colors.accent }
                    : { borderColor: theme.colors.border, backgroundColor: theme.colors.surface },
              ]}
            >
              {done ? <Icon name="Check" size={16} color={theme.colors.onAccent} /> : <Text style={[styles.spineNumber, { color }]}>{index + 1}</Text>}
            </View>
            <Text numberOfLines={1} style={[styles.spineLabel, compact ? styles.spineLabelCompact : null, { color: done || active ? theme.colors.text : theme.colors.muted }]}>{t(`stage.${stage}`)}</Text>
          </View>
        );
      })}
    </View>
  );
}

export function SectionHeader({ title, detail, action, theme }: { title: string; detail?: string; action?: { label: string; onPress: () => void }; theme: GoalAgentTheme }) {
  return (
    <View style={styles.sectionHeader}>
      <View style={styles.sectionCopy}>
        <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>{title}</Text>
        {detail ? <Text style={[styles.sectionDetail, { color: theme.colors.muted }]}>{detail}</Text> : null}
      </View>
      {action ? (
        <Pressable accessibilityRole="button" onPress={action.onPress} style={styles.sectionAction}>
          <Text style={[styles.linkText, { color: theme.colors.accent }]}>{action.label}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function EmptyState({ title, detail, theme }: { title: string; detail?: string; theme: GoalAgentTheme }) {
  return (
    <View style={[styles.empty, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
      <Icon name="Inbox" size={18} color={theme.colors.muted} />
      <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>{title}</Text>
      {detail ? <Text style={[styles.emptyDetail, { color: theme.colors.muted }]}>{detail}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 4,
    alignSelf: "flex-start",
  },
  badgeText: { fontSize: 12, fontWeight: "500" },
  spine: { flexDirection: "row", alignItems: "flex-start", position: "relative" },
  spineStep: { alignItems: "center", gap: 8, flex: 1 },
  spineNode: { width: 25, height: 25, borderRadius: 13, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  spineNodeCompact: { width: 22, height: 22, borderRadius: 11 },
  // The connector spans the middle of the first and last node (prototype `left: 8.33%`).
  spineConnector: { position: "absolute", left: "8.33%", right: "8.33%", top: 12, height: 1 },
  spineProgress: { left: "8.33%", right: undefined, top: 12 },
  spineNumber: { fontSize: 12, fontWeight: "500" },
  spineLabel: { fontSize: 12, textAlign: "center" },
  spineLabelCompact: { fontSize: 9 },
  sectionHeader: { flexDirection: "row", alignItems: "center", gap: 12, marginBottom: 12 },
  sectionCopy: { flex: 1, gap: 3 },
  sectionTitle: { fontSize: 16, fontWeight: "600" },
  sectionDetail: { fontSize: 12 },
  sectionAction: { minHeight: 44, justifyContent: "center", paddingHorizontal: 4 },
  linkText: { fontSize: 12, fontWeight: "600" },
  empty: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 20, alignItems: "center", gap: 7 },
  emptyTitle: { fontSize: 14, fontWeight: "600", textAlign: "center" },
  emptyDetail: { fontSize: 12, lineHeight: 18, textAlign: "center" },
});
