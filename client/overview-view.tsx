import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";

import type { GoalSnapshot } from "../shared/snapshot";
import { goalBucket } from "../shared/goal-organization";
import { SectionHeader, StageSpine, StatusBadge } from "./components";
import { executionStepLabel, formatEvidenceStatus, getGoalProgress, goalStatusLabel, isWaitingForPerson, selectCurrentGoal } from "./goal-view";
import { formatDateTime, useMessages } from "./messages";
import { formatRsiStatus } from "./rsi-view";
import type { GoalAgentTheme } from "./theme";
import { goalAttemptEvidence } from "./goal-attempt-evidence";

type ViewId = "overview" | "goals" | "execution" | "evidence" | "learning" | "settings";

/**
 * The cockpit page.
 *
 * The layout follows the UIUX prototype's overview view:
 *
 * - a four-cell status strip: current implementation, RSI, waiting for a person, automation mode;
 * - a two-column dashboard grid: the current-goal hero with its six-stage spine on the left, and
 *   the action queue, the RSI cooldown ring, and the recent lessons on the right;
 * - the goal list below the hero.
 *
 * The fourth status cell reports the Project's automation mode. It replaced the old "active goals"
 * count, and the count now lives on the goal list's section header instead.
 *
 * Nothing here is invented: the strip, the hero, the queue, and the lessons are all derived from
 * the scoped snapshot. Where the prototype shows a number the plugin has no real value for, the
 * cell shows an explicit empty state instead of a placeholder.
 */
export function OverviewView({ data, theme, mode, automationMode, vetoWindowMinutes, rsiCooldownMinutes, onOpenGoal, onSelectGoal, onOpenView }: {
  data: GoalSnapshot;
  theme: GoalAgentTheme;
  mode: "wide" | "tablet" | "compact" | "mobile";
  automationMode: string | null;
  vetoWindowMinutes: number | null;
  rsiCooldownMinutes: number | null;
  onOpenGoal: (goalId: string) => void;
  onSelectGoal: (goalId: string) => void;
  onOpenView: (view: ViewId) => void;
}) {
  const { t, locale } = useMessages();
  const styles = createStyles(theme, mode);
  const currentGoals = data.goals.filter((goal) => goalBucket(goal) === "current");
  const waiting = currentGoals.filter((goal) => isWaitingForPerson(goal.status));
  const currentGoal = selectCurrentGoal(currentGoals);
  const attemptEvidence = currentGoal ? goalAttemptEvidence(currentGoal.id, data.executions, data.evidence) : null;
  const currentRun = attemptEvidence?.current?.run;
  const failureEvidence = attemptEvidence?.current?.evidence.filter((item) => item.status !== "passed").slice(0, 3) ?? [];

  const goalStatus = currentGoal ? goalStatusLabel(currentGoal.status, t) : null;
  const rsiStatus = data.rsiState.lastStatus ?? "idle";
  const rsiLabel = formatRsiStatus(rsiStatus, t);
  const nextScan = data.rsiState.nextScanAt ? formatDateTime(data.rsiState.nextScanAt, locale) : null;
  const project = data.project;
  const singleColumn = mode === "compact" || mode === "mobile";

  return (
    <View style={styles.content}>
      <View style={styles.pageHead}>
        <View style={styles.pageCopy}>
          <Text style={styles.title}>{t("pages.overview.title")}</Text>
          <Text style={styles.subtitle}>{t("pages.overview.description")}</Text>
        </View>
        <View style={styles.headActions}>
          <Pressable accessibilityRole="button" onPress={() => onOpenView("learning")} style={[styles.ghostButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <Text style={styles.ghostButtonText}>{t("pages.overview.gotoLearning")}</Text>
          </Pressable>
        </View>
      </View>

      <View nativeID="goal-agent-status-strip" style={[styles.statusStrip, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        <StatusCell
          label={t("overview.implementation")}
          value={currentGoal?.title ?? t("overview.noActiveGoal")}
          note={goalStatus && currentRun ? t("overview.statusAndAttempt", { status: goalStatus, attempt: currentRun.attempt }) : goalStatus ?? t("overview.createToBegin")}
          tone="accent"
          theme={theme}
          styles={styles}
        />
        <StatusCell
          label="RSI"
          value={rsiLabel}
          note={nextScan ? t("overview.nextScanShort", { time: nextScan }) : t("overview.noScan")}
          tone="success"
          theme={theme}
          styles={styles}
        />
        <StatusCell
          label={t("overview.waiting")}
          value={t("overview.waitingItems", { count: waiting.length })}
          note={waiting.length > 0 ? t("overview.actionQueue") : t("overview.nothingNeedsDecision")}
          tone="warning"
          theme={theme}
          styles={styles}
        />
        <StatusCell
          label={t("overview.automationMode")}
          value={automationMode ?? t("overview.automationModeUnknown")}
          note={project?.paused
            ? t("overview.paused")
            : vetoWindowMinutes === null
              ? t("overview.automationModeUnknown")
              : t("overview.vetoWindow", { minutes: vetoWindowMinutes })}
          tone="neutral"
          theme={theme}
          styles={styles}
        />
      </View>

      <View nativeID="goal-agent-dashboard" style={[styles.dashboard, { flexDirection: singleColumn ? "column" : "row" }]}>
        <View style={styles.mainStack}>
          {currentGoal ? (
            <View style={[styles.heroCard, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
              <View style={styles.heroTop}>
                <View style={[styles.goalSymbol, { backgroundColor: withAlpha(theme.colors.accent, 0.14) }]}>
                  <Icon name="Target" size={18} color={theme.colors.accent} />
                </View>
                <View style={styles.heroCopy}>
                  <View style={styles.kickerRow}>
                    <Text style={styles.meta}>{currentGoal.id}</Text>
                    <Text style={styles.meta}>·</Text>
                    <Text style={styles.meta}>{t(`goals.kind.${currentGoal.kind}`)}</Text>
                    <StatusBadge status={currentGoal.status} theme={theme} />
                  </View>
                  <Text style={styles.heroTitle}>{currentGoal.title}</Text>
                  {currentGoal.restatement ? <Text style={styles.heroSummary}>{currentGoal.restatement}</Text> : null}
                </View>
                <Pressable accessibilityRole="button" onPress={() => onOpenGoal(currentGoal.id)} style={[styles.ghostButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
                  <Text style={styles.ghostButtonText}>{t("pages.goals.openGoal")}</Text>
                </Pressable>
              </View>
              {!["paused", "canceled", "failed", "blocked", "verification-failed", "review-failed"].includes(currentGoal.status) ? (
                <View style={styles.spineWrap}><StageSpine status={currentGoal.status} theme={theme} compact={mode === "mobile"} /></View>
              ) : null}
              {["failed", "blocked", "verification-failed", "review-failed"].includes(currentGoal.status) ? (
                <View style={[styles.failureCard, { borderColor: theme.colors.danger, backgroundColor: withAlpha(theme.colors.danger, 0.08) }]}>
                  <Text style={[styles.failureTitle, { color: theme.colors.danger }]}>{t("goals.failureAtStage", { stage: currentRun ? executionStepLabel(currentRun.currentStep, t) : goalStatusLabel(currentGoal.status, t) })}</Text>
                  <Text style={[styles.meta, { color: theme.colors.text }]}>{currentRun?.stopReason ?? currentGoal.blockedReason ?? t("goals.failureReasonUnavailable")}</Text>
                  {currentRun?.headSha ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.savedCommit", { sha: currentRun.headSha.slice(0, 12) })}</Text> : null}
                  {currentRun?.worktreePath ? <Text style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.savedWorktree", { path: currentRun.worktreePath })}</Text> : null}
                  {failureEvidence.map((item) => <Text key={item.id} style={[styles.meta, { color: theme.colors.muted }]}>{t("goals.savedEvidence", { label: item.label, status: formatEvidenceStatus(item.status, t), reason: item.reason ?? item.summary })}</Text>)}
                  <Pressable accessibilityRole="button" onPress={() => { onSelectGoal(currentGoal.id); onOpenView("execution"); }} style={[styles.ghostButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
                    <Text style={styles.ghostButtonText}>{t("goals.reviewSavedWork")}</Text>
                  </Pressable>
                </View>
              ) : null}
              <View style={[styles.agentStrip, { borderColor: theme.colors.border, backgroundColor: theme.colors.control }]}>
                {!["paused", "canceled"].includes(currentGoal.status) ? <View style={[styles.pulse, { backgroundColor: theme.colors.accent }]} /> : null}
                <View style={styles.agentCopy}>
                  <Text style={styles.agentTitle}>{["paused", "canceled"].includes(currentGoal.status)
                    ? goalStatusLabel(currentGoal.status, t)
                    : currentRun ? executionStepLabel(currentRun.currentStep, t) : t("overview.waitingForScheduler")}</Text>
                  <Text style={styles.meta}>
                    {currentRun?.worktreePath ?? t("overview.noWorktree")}
                    {currentRun?.headSha ? ` · ${currentRun.headSha.slice(0, 12)}` : ""}
                  </Text>
                </View>
                {currentRun?.headSha ? <Text style={styles.sha}>{currentRun.headSha.slice(0, 7)}</Text> : null}
              </View>
            </View>
          ) : (
            <View style={[styles.emptyCard, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
              <Text style={styles.emptyTitle}>{t("overview.noGoalsYet")}</Text>
              <Text style={styles.emptyDetail}>{t("overview.createGoalDetail")}</Text>
            </View>
          )}

          <SectionHeader title={t("nav.goals")} detail={t("overview.total", { count: currentGoals.length })} theme={theme} />
          <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            {currentGoals.length === 0 ? (
              <Text style={[styles.emptyLine, { color: theme.colors.muted }]}>{t("overview.goalsDetail")}</Text>
            ) : null}
            {currentGoals.map((goal) => <GoalRow key={goal.id} goal={goal} onOpen={() => onOpenGoal(goal.id)} theme={theme} styles={styles} />)}
          </View>
        </View>

        <View style={styles.sideStack}>
          <View style={[styles.attentionCard, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <View style={styles.attentionHead}>
              <View style={[styles.dot, { backgroundColor: theme.colors.warning }]} />
              <Text style={styles.panelTitle}>{t("overview.needsYou")}</Text>
              {waiting.length > 0 ? <Text style={[styles.countBadge, { color: theme.colors.warning }]}>{waiting.length}</Text> : null}
            </View>
            {waiting.length === 0 ? (
              <Text style={[styles.emptyNote, { color: theme.colors.muted }]}>{t("overview.noDecisions")}</Text>
            ) : waiting.map((goal) => (
              <View key={goal.id} style={[styles.attentionItem, { borderColor: theme.colors.border }]}>
                <Text style={styles.rowTitle}>{goal.title}</Text>
                <Text style={styles.meta}>{goal.blockedReason ?? t(goal.status === "awaiting-confirmation" ? "overview.confirmSpec" : "overview.reviewBlockedGoal")}</Text>
                <Pressable accessibilityRole="button" onPress={() => onOpenGoal(goal.id)} style={[styles.ghostButton, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
                  <Text style={styles.ghostButtonText}>{t("overview.reviewGoal")}</Text>
                </Pressable>
              </View>
            ))}
          </View>

          <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <View style={styles.panelHead}>
              <Text style={styles.panelTitle}>{t("overview.rsiLoop")}</Text>
              <View style={styles.spacer} />
              <StatusBadge status={rsiStatus} label={rsiLabel} theme={theme} />
            </View>
            <View style={styles.rsiOrbit}>
              <CooldownRing nextScanAt={data.rsiState.nextScanAt} theme={theme} styles={styles} />
              <View style={styles.rsiCopyWrap}>
                <Text style={styles.rsiTitle}>{rsiCooldownMinutes === null
                  ? t("overview.noScan")
                  : t("overview.rsiAfterMerge", { minutes: rsiCooldownMinutes })}</Text>
                <Text style={styles.meta}>{t("overview.rsiAfterMergeDetail")}</Text>
                <View style={styles.rsiFlow}>
                  <Text style={[styles.rsiFlowActive, { color: theme.colors.accent }]}>{t("overview.rsiFlow.cooldown")}</Text>
                  <Text style={styles.meta}>→</Text>
                  <Text style={styles.meta}>{t("overview.rsiFlow.scan")}</Text>
                  <Text style={styles.meta}>→</Text>
                  <Text style={styles.meta}>{t("overview.rsiFlow.proposal")}</Text>
                  <Text style={styles.meta}>→</Text>
                  <Text style={styles.meta}>{t("overview.rsiFlow.execute")}</Text>
                </View>
              </View>
            </View>
          </View>

          <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <View style={styles.panelHead}>
              <Text style={styles.panelTitle}>{t("overview.recentLearning")}</Text>
              <View style={styles.spacer} />
              <Pressable accessibilityRole="button" onPress={() => onOpenView("learning")} style={styles.textLink}>
                <Text style={[styles.textLinkText, { color: theme.colors.accent }]}>{t("pages.goals.allGoals")}</Text>
              </Pressable>
            </View>
            {data.lessons.length === 0 ? (
              <Text style={[styles.emptyNote, { color: theme.colors.muted }]}>{t("overview.noLessons")}</Text>
            ) : data.lessons.slice(0, 3).map((lesson) => (
              <View key={lesson.id} style={[styles.learningItem, { borderColor: theme.colors.border }]}>
                <Text style={styles.rowTitle}>{lesson.rule}</Text>
                <Text style={styles.meta}>{t("overview.lessonSeen", { status: t(`overview.lesson.${lesson.status}`), count: new Set(lesson.seenDates).size })}</Text>
              </View>
            ))}
          </View>
        </View>
      </View>
    </View>
  );
}

/**
 * The RSI cooldown ring.
 *
 * The prototype draws a conic-gradient ring around the remaining cooldown. React Native has no
 * conic gradient, so the ring is drawn as a bordered circle. The number is the real remaining
 * time until the next scan, so the ring never shows a fabricated countdown.
 */
function CooldownRing({ nextScanAt, theme, styles }: { nextScanAt: string | null; theme: GoalAgentTheme; styles: ReturnType<typeof createStyles> }) {
  const { t } = useMessages();
  const remainingMinutes = nextScanAt ? Math.max(0, Math.ceil((Date.parse(nextScanAt) - Date.now()) / 60_000)) : null;
  const label = remainingMinutes === null ? t("overview.noScan") : remainingMinutes > 0 ? t("overview.cooldownMinutes", { count: remainingMinutes }) : t("overview.cooldownDone");
  return (
    <View
      accessible
      accessibilityLabel={`${t("overview.cooldownRemaining")}: ${label}`}
      style={[styles.ring, { borderColor: theme.colors.border }]}
    >
      <View style={[styles.ringInner, { backgroundColor: theme.colors.surface }]}>
        <Text style={[styles.ringTime, { color: theme.colors.text }]}>{label}</Text>
        <Text style={[styles.ringLabel, { color: theme.colors.muted }]}>{t("overview.cooldownRemaining")}</Text>
      </View>
    </View>
  );
}

function StatusCell({ label, value, note, theme, tone, styles }: {
  label: string;
  value: string;
  note: string;
  theme: GoalAgentTheme;
  tone: "accent" | "success" | "warning" | "neutral";
  styles: ReturnType<typeof createStyles>;
}) {
  const color = tone === "neutral" ? theme.colors.muted : theme.colors[tone];
  return (
    <View style={styles.statusCell}>
      <View style={styles.statusLabelRow}>
        <View style={[styles.dot, { backgroundColor: color }]} />
        <Text style={[styles.statusLabel, { color: theme.colors.muted }]}>{label}</Text>
      </View>
      <Text numberOfLines={2} style={[styles.statusValue, { color: theme.colors.text }]}>{value}</Text>
      <Text numberOfLines={2} style={[styles.statusNote, { color: theme.colors.muted }]}>{note}</Text>
    </View>
  );
}

function GoalRow({ goal, onOpen, theme, styles }: {
  goal: GoalSnapshot["goals"][number];
  onOpen: () => void;
  theme: GoalAgentTheme;
  styles: ReturnType<typeof createStyles>;
}) {
  const { t } = useMessages();
  const progress = Math.round(getGoalProgress(goal.status) * 100);
  const tone = goal.status === "merged" ? theme.colors.success : goal.status === "blocked" ? theme.colors.danger : theme.colors.muted;
  return (
    <Pressable accessibilityRole="button" onPress={onOpen} style={[styles.goalRow, { borderColor: theme.colors.border }]}>
      <View style={styles.goalRowMain}>
        <Text numberOfLines={2} style={styles.rowTitle}>{goal.title}</Text>
        <Text numberOfLines={1} style={styles.meta}>
          {t("overview.specRevision", { id: goal.id, revision: goal.specRevision })} · {t(`goals.kind.${goal.kind}`)}
        </Text>
      </View>
      <View style={styles.goalRowBadge}><StatusBadge status={goal.status} theme={theme} /></View>
      <View style={styles.progressCol}>
        {!["paused", "canceled", "failed", "blocked", "verification-failed", "review-failed"].includes(goal.status) ? (
            <View style={[styles.progressTrack, { backgroundColor: theme.colors.border }]}>
            <View style={[styles.progressFill, { backgroundColor: tone, width: `${progress}%` }]} />
          </View>
        ) : <Text style={styles.meta}>{goalStatusLabel(goal.status, t)}</Text>}
      </View>
      <View style={styles.rowEnd}>
        <Text style={styles.meta}>{t("overview.openGoal")}</Text>
        <Icon name="ChevronRight" size={16} color={theme.colors.muted} />
      </View>
    </Pressable>
  );
}

function withAlpha(hex: string, alpha: number): string {
  const normalized = hex.replace("#", "");
  if (normalized.length !== 6) return hex;
  return `rgba(${Number.parseInt(normalized.slice(0, 2), 16)}, ${Number.parseInt(normalized.slice(2, 4), 16)}, ${Number.parseInt(normalized.slice(4, 6), 16)}, ${alpha})`;
}

function createStyles(theme: GoalAgentTheme, mode: "wide" | "tablet" | "compact" | "mobile") {
  const mobile = mode === "mobile";
  return StyleSheet.create({
    content: { gap: 24 },
    pageHead: { flexDirection: mobile ? "column" : "row", alignItems: "flex-start", gap: 16 },
    pageCopy: { flex: 1, gap: 8, minWidth: 0 },
    title: { color: theme.colors.text, fontSize: mobile ? 24 : 28, fontWeight: "600", lineHeight: 34 },
    subtitle: { color: theme.colors.muted, fontSize: 13, lineHeight: 21, maxWidth: 506 },
    headActions: { flexDirection: "row", gap: 8, alignItems: "center", flexWrap: "wrap" },
    ghostButton: { minHeight: 44, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, alignItems: "center", justifyContent: "center" },
    ghostButtonText: { color: theme.colors.text, fontSize: 13, fontWeight: "600" },
    // Status strip: four cells, folding to two at 1080 and one at 620 (prototype status strip).
    statusStrip: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, overflow: "hidden", flexDirection: "row", flexWrap: "wrap" },
    statusCell: { padding: 16, borderRightWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border, gap: 8, minWidth: 0, flexGrow: 1, flexBasis: mobile ? "100%" : 0 },
    statusLabelRow: { flexDirection: "row", alignItems: "center", gap: 8 },
    statusLabel: { fontSize: 12 },
    statusValue: { fontSize: 14, fontWeight: "600" },
    statusNote: { fontSize: 12 },
    dot: { width: 7, height: 7, borderRadius: 4 },
    // Dashboard grid: two columns, folding to one at 820.
    dashboard: { gap: 20, alignItems: "flex-start" },
    mainStack: { flex: 1, gap: 20, minWidth: 0, width: "100%" },
    sideStack: { gap: 20, width: "100%", maxWidth: 340 },
    heroCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, overflow: "hidden" },
    heroTop: { padding: mobile ? 16 : 20, flexDirection: "row", alignItems: "flex-start", gap: 16 },
    goalSymbol: { width: 38, height: 38, borderRadius: 11, alignItems: "center", justifyContent: "center" },
    heroCopy: { flex: 1, gap: 8, minWidth: 0 },
    kickerRow: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
    heroTitle: { color: theme.colors.text, fontSize: 18, fontWeight: "600", lineHeight: 25 },
    heroSummary: { color: theme.colors.muted, fontSize: 12, lineHeight: 20 },
    spineWrap: { paddingHorizontal: mobile ? 10 : 20, paddingTop: 4, paddingBottom: mobile ? 16 : 20 },
    failureCard: { marginHorizontal: mobile ? 12 : 20, marginBottom: 16, borderWidth: StyleSheet.hairlineWidth, borderRadius: 11, padding: 14, gap: 8 },
    failureTitle: { fontSize: 13, fontWeight: "600" },
    agentStrip: { borderTopWidth: StyleSheet.hairlineWidth, padding: mobile ? 12 : 16, flexDirection: "row", alignItems: "center", gap: 12 },
    pulse: { width: 8, height: 8, borderRadius: 4 },
    agentCopy: { flex: 1, gap: 4, minWidth: 0 },
    agentTitle: { color: theme.colors.text, fontSize: 13, fontWeight: "600" },
    sha: { color: theme.colors.muted, fontSize: 12 },
    panel: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, overflow: "hidden" },
    panelHead: { padding: 16, paddingBottom: 12, flexDirection: "row", alignItems: "center", gap: 8 },
    panelTitle: { color: theme.colors.text, fontSize: 16, fontWeight: "600", flexShrink: 1 },
    spacer: { flex: 1 },
    attentionCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, overflow: "hidden" },
    attentionHead: { padding: 16, paddingBottom: 12, flexDirection: "row", alignItems: "center", gap: 8 },
    countBadge: { marginLeft: "auto", fontSize: 12, fontWeight: "600" },
    attentionItem: { padding: 16, borderTopWidth: StyleSheet.hairlineWidth, gap: 8 },
    emptyNote: { padding: 16, paddingTop: 0, fontSize: 12, lineHeight: 18 },
    emptyLine: { padding: 16, fontSize: 12, lineHeight: 18 },
    // RSI orbit: a 92px ring column plus the copy column.
    rsiOrbit: { flexDirection: "row", gap: 15, alignItems: "center", paddingHorizontal: 16, paddingBottom: 17 },
    ring: { width: 92, height: 92, borderRadius: 46, borderWidth: 6, alignItems: "center", justifyContent: "center" },
    ringInner: { width: 74, height: 74, borderRadius: 37, alignItems: "center", justifyContent: "center", gap: 2 },
    ringTime: { fontSize: 18, fontWeight: "600" },
    ringLabel: { fontSize: 9 },
    rsiCopyWrap: { flex: 1, gap: 8, minWidth: 0 },
    rsiTitle: { color: theme.colors.text, fontSize: 14, fontWeight: "600" },
    rsiFlow: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
    rsiFlowActive: { fontSize: 12, fontWeight: "600" },
    learningItem: { paddingHorizontal: 16, paddingVertical: 12, borderTopWidth: StyleSheet.hairlineWidth, gap: 4 },
    rowTitle: { color: theme.colors.text, fontSize: 14, fontWeight: "600", lineHeight: 20 },
    meta: { color: theme.colors.muted, fontSize: 12, lineHeight: 18 },
    emptyCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 24, gap: 8, alignItems: "center" },
    emptyTitle: { color: theme.colors.text, fontSize: 15, fontWeight: "600", textAlign: "center" },
    emptyDetail: { color: theme.colors.muted, fontSize: 12, lineHeight: 18, textAlign: "center" },
    // Goal rows: title, badge, progress, end. The progress and end columns fold away at 820.
    goalRow: { padding: 16, borderTopWidth: StyleSheet.hairlineWidth, flexDirection: "row", alignItems: "center", gap: 16, flexWrap: "wrap" },
    goalRowMain: { flex: 1, minWidth: 140, gap: 4 },
    goalRowBadge: { minWidth: 84 },
    progressCol: { width: 110 },
    progressTrack: { height: 4, borderRadius: 2, overflow: "hidden" },
    progressFill: { height: 4, borderRadius: 2 },
    rowEnd: { flexDirection: "row", alignItems: "center", gap: 8 },
    textLink: { minHeight: 44, justifyContent: "center", paddingHorizontal: 4 },
    textLinkText: { fontSize: 12, fontWeight: "600" },
  });
}
