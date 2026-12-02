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

export function StageSpine({ status, theme }: { status: string; theme: GoalAgentTheme }) {
  const { t } = useMessages();
  const current = getGoalStatusMeta(status).stage;
  return (
    <View style={styles.spine} accessibilityLabel={t("stage.position", { current: current + 1, total: goalStages.length })}>
      {goalStages.map((stage, index) => {
        const done = index < current;
        const active = index === current;
        const color = done || active ? theme.colors.accent : theme.colors.muted;
        return (
          <View key={stage} style={styles.spineStep}>
            <View
              style={[
                styles.spineNode,
                { borderColor: done || active ? theme.colors.accent : theme.colors.border, backgroundColor: theme.colors.surface },
              ]}
            >
              {done ? <Icon name="Check" size={16} color={color} /> : <Text style={[styles.spineNumber, { color }]}>{index + 1}</Text>}
            </View>
            <Text style={[styles.spineLabel, { color: done || active ? theme.colors.text : theme.colors.muted }]}>{t(`stage.${stage}`)}</Text>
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
  spine: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between" },
  spineStep: { alignItems: "center", gap: 6, flex: 1 },
  spineNode: { width: 24, height: 24, borderRadius: 12, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  spineNumber: { fontSize: 12, fontWeight: "500" },
  spineLabel: { fontSize: 12, textAlign: "center" },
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
