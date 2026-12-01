import { useQuery } from "@tanstack/react-query";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import type { GoalRow, GoalSnapshot, ProposalRow } from "../shared/snapshot";
import { goalSnapshotRpc } from "../shared/snapshot";

type Theme = PluginScreenProps["theme"];
type Styles = ReturnType<typeof useStyles>;

function statusTone(theme: Theme, status: string): string {
  switch (status) {
    case "done":
      return theme.colors.statusSuccess;
    case "approved":
      return theme.colors.accent;
    case "pending-approval":
      return theme.colors.statusWarning;
    case "rejected":
    case "failed":
      return theme.colors.statusDanger;
    default:
      return theme.colors.foregroundMuted;
  }
}

export function GoalAgentScreen({ theme }: PluginScreenProps) {
  const snapshot = useRpc(goalSnapshotRpc);
  const query = useQuery({
    queryKey: ["goal-agent", "snapshot"],
    queryFn: () => snapshot({}),
    refetchInterval: 15_000,
  });
  const [openGoal, setOpenGoal] = useState<string | null>(null);
  const toggleGoal = useCallback(
    (id: string) => setOpenGoal((current) => (current === id ? null : id)),
    [],
  );
  const styles = useStyles(theme);

  if (query.isPending) {
    return (
      <View style={styles.centered}>
        <Loading />
      </View>
    );
  }

  if (query.isError) {
    return (
      <View style={styles.error}>
        <Text style={styles.errorText}>
          Could not read goal state: {String((query.error as Error).message)}
        </Text>
      </View>
    );
  }

  const data = query.data;
  const pendingGoals = data.goals.filter((goal) => goal.status === "pending-approval");
  const pendingProposals = data.proposals.filter((p) => p.status === "pending-approval");

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <LoopHeader data={data} styles={styles} />
      <Section
        styles={styles}
        title="Awaiting approval"
        count={pendingGoals.length + pendingProposals.length}
        hint="Approval is a person's decision. The loop cannot do it for you."
      >
        {pendingGoals.length === 0 && pendingProposals.length === 0 ? (
          <Text style={styles.muted}>Nothing waiting.</Text>
        ) : null}
        {pendingProposals.map((proposal) => (
          <ProposalCard key={proposal.id} proposal={proposal} theme={theme} styles={styles} />
        ))}
        {pendingGoals.map((goal) => (
          <GoalCard
            key={goal.id}
            goal={goal}
            run={data.runs.find((entry) => entry.goalId === goal.id)}
            open={openGoal === goal.id}
            onToggle={toggleGoal}
            theme={theme}
            styles={styles}
          />
        ))}
      </Section>

      <Section styles={styles} title="Goals" count={data.goals.length}>
        {data.goals
          .filter((goal) => goal.status !== "pending-approval")
          .map((goal) => (
            <GoalCard
              key={goal.id}
              goal={goal}
              run={data.runs.find((entry) => entry.goalId === goal.id)}
              open={openGoal === goal.id}
              onToggle={toggleGoal}
              theme={theme}
              styles={styles}
            />
          ))}
      </Section>
    </ScrollView>
  );
}

function LoopHeader({ data, styles }: { data: GoalSnapshot; styles: Styles }) {
  const loop = data.loop;
  const dotStyle = loop.running ? styles.dotRunning : styles.dotStopped;
  return (
    <View style={styles.loop}>
      <View style={styles.loopStatus}>
        <View style={dotStyle} />
        <Text style={styles.loopTitle}>
          {loop.running ? `Loop running (pid ${loop.pid})` : "Loop stopped"}
        </Text>
      </View>
      <Text style={styles.caption}>
        last tick {relative(loop.lastTickAt)} · last intake {relative(loop.lastIntakeAt)} · last RSI{" "}
        {relative(loop.lastRsiAt)}
      </Text>
      <Text style={styles.caption}>
        {loop.builds} builds · {loop.merges} merges · {loop.proposals} RSI passes
      </Text>
      <Text style={styles.faint}>{data.home}</Text>
    </View>
  );
}

function Section({
  title,
  count,
  hint,
  styles,
  children,
}: {
  title: string;
  count: number;
  hint?: string;
  styles: Styles;
  children: React.ReactNode;
}) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>
        {title} · {count}
      </Text>
      {hint ? <Text style={styles.hint}>{hint}</Text> : null}
      {children}
    </View>
  );
}

function GoalCard({
  goal,
  run,
  open,
  onToggle,
  theme,
  styles,
}: {
  goal: GoalRow;
  run?: {
    gates: Array<{ label: string; passed: boolean }>;
    rounds: Array<{ round: number; passed: boolean }>;
  };
  open: boolean;
  onToggle: (goalId: string) => void;
  theme: Theme;
  styles: Styles;
}) {
  const tone = statusTone(theme, goal.status);
  const toneStyles = useMemo(
    () => ({
      dot: [styles.dot, { backgroundColor: tone }],
      status: [styles.status, { color: tone }],
    }),
    [styles, tone],
  );
  const handleToggle = useCallback(() => onToggle(goal.id), [onToggle, goal.id]);
  return (
    <Pressable onPress={handleToggle} style={styles.card}>
      <View style={styles.row}>
        <View style={toneStyles.dot} />
        <Text style={toneStyles.status}>{goal.status}</Text>
        <Text style={styles.meta}>{goal.id}</Text>
        <View style={styles.spacer} />
        <Text style={styles.meta}>{goal.owner ?? "unowned"}</Text>
      </View>
      <Text style={styles.title}>{goal.title}</Text>

      {run ? (
        <View style={styles.metrics}>
          <Text style={styles.meta}>
            gates {run.gates.filter((gate) => gate.passed).length}/{run.gates.length}
          </Text>
          <Text style={styles.meta}>
            rounds {run.rounds.filter((round) => round.passed).length}/{run.rounds.length}
          </Text>
        </View>
      ) : null}

      {open ? (
        <View style={styles.detail}>
          {goal.acceptance.map((criterion) => (
            <View key={criterion.id} style={styles.detailRow}>
              <Text style={styles.detailText}>
                {criterion.id} · {criterion.criterion}
              </Text>
              <Text style={styles.meta}>
                {criterion.kind === "objective_gate"
                  ? `gate: ${criterion.command ?? "?"}`
                  : "LLM review"}
              </Text>
            </View>
          ))}
          <Text style={styles.meta}>allow: {goal.allowPaths.join(", ") || "—"}</Text>
          {goal.mergedSha ? (
            <Text style={styles.meta}>merged {goal.mergedSha.slice(0, 10)}</Text>
          ) : null}
        </View>
      ) : null}
    </Pressable>
  );
}

function ProposalCard({
  proposal,
  theme,
  styles,
}: {
  proposal: ProposalRow;
  theme: Theme;
  styles: Styles;
}) {
  return (
    <View style={styles.proposal}>
      <View style={styles.row}>
        <Icon name="Lightbulb" size={13} color={theme.colors.statusWarning} />
        <Text style={styles.proposalLabel}>RSI proposal</Text>
        <View style={styles.spacer} />
        <Text style={styles.meta}>{proposal.evidenceKind}</Text>
      </View>
      <Text style={styles.title}>{proposal.title}</Text>
      <Text style={styles.meta}>risk: {proposal.risk}</Text>
      {proposal.evidence.slice(0, 2).map((line) => (
        <Text key={line} style={styles.meta}>
          · {line.length > 120 ? `${line.slice(0, 120)}…` : line}
        </Text>
      ))}
    </View>
  );
}

function relative(iso: string | null): string {
  if (!iso) return "never";
  const delta = Date.now() - Date.parse(iso);
  if (Number.isNaN(delta)) return "unknown";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function useStyles(theme: Theme) {
  return useMemo(() => {
    const { colors } = theme;
    return StyleSheet.create({
      screen: { flex: 1, backgroundColor: colors.surface0 },
      content: { padding: 16, gap: 20 },
      centered: { flex: 1, alignItems: "center", justifyContent: "center" },
      error: { padding: 16 },
      errorText: { color: colors.statusDanger, fontSize: 13 },

      loop: { gap: 6 },
      loopStatus: { flexDirection: "row", alignItems: "center", gap: 8 },
      dot: { width: 6, height: 6, borderRadius: 3 },
      dotRunning: {
        width: 6,
        height: 6,
        borderRadius: 3,
        backgroundColor: colors.statusSuccess,
      },
      dotStopped: {
        width: 6,
        height: 6,
        borderRadius: 3,
        backgroundColor: colors.statusDanger,
      },
      loopTitle: { color: colors.foreground, fontSize: 16, fontWeight: "600" },
      caption: { color: colors.foregroundMuted, fontSize: 12 },
      faint: { color: colors.foregroundMuted, fontSize: 11, opacity: 0.7 },

      section: { gap: 10 },
      sectionTitle: {
        color: colors.foregroundMuted,
        fontSize: 13,
        fontWeight: "600",
        textTransform: "uppercase",
      },
      hint: { color: colors.foregroundMuted, fontSize: 12 },

      card: {
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 10,
        padding: 12,
        gap: 8,
      },
      proposal: {
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 10,
        padding: 12,
        gap: 6,
      },
      proposalLabel: {
        color: colors.statusWarning,
        fontSize: 11,
        fontWeight: "600",
      },

      row: { flexDirection: "row", alignItems: "center", gap: 8 },
      metrics: { flexDirection: "row", gap: 10, flexWrap: "wrap" },
      spacer: { flex: 1 },

      status: { fontSize: 11, fontWeight: "600" },
      meta: { color: colors.foregroundMuted, fontSize: 11 },
      muted: { color: colors.foregroundMuted, fontSize: 13 },
      title: { color: colors.foreground, fontSize: 14 },

      detail: { gap: 8, marginTop: 4 },
      detailRow: { gap: 2 },
      detailText: { color: colors.foreground, fontSize: 12 },
    });
  }, [theme]);
}
