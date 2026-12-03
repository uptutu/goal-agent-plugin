import React, { isValidElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
  hookValues: [] as unknown[],
  hookIndex: 0,
  queryResult: undefined as unknown,
  selection: undefined as unknown,
  rpcNames: [] as string[],
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: (effect: () => void) => effect(),
    useMemo: <T,>(factory: () => T) => factory(),
    useState: <T,>(initial: T): [T, (value: T) => void] => {
      const index = runtime.hookIndex++;
      const value = index < runtime.hookValues.length
        ? runtime.hookValues[index] as T
        : typeof initial === "function" ? (initial as () => T)() : initial;
      return [value, vi.fn()];
    },
  };
});

vi.mock("react-native", () => ({
  Pressable: "Pressable",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: "Text",
  TextInput: "TextInput",
  View: "View",
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQuery: () => runtime.queryResult,
  useQueryClient: () => ({ invalidateQueries: vi.fn(), setQueryData: vi.fn() }),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (rpc: { name: string }) => {
    runtime.rpcNames.push(rpc.name);
    return vi.fn();
  },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: () => null,
  Loading: () => null,
  Modal: () => null,
  ScrollView: "ScrollView",
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));

vi.mock("./messages", () => ({
  formatDateTime: (value: string) => value,
  useMessages: () => ({ t: (key: string) => key, locale: "en" }),
}));

vi.mock("./goal-workspace", () => ({
  GoalWorkspace: () => null,
}));

vi.mock("./goal-recovery-controls", () => ({
  GoalRecoveryControls: () => null,
}));

vi.mock("./use-project-selection", () => ({
  useProjectSelection: () => runtime.selection,
}));

vi.mock("./responsive", () => ({
  useContainerLayout: () => ({ mode: "wide", onLayout: vi.fn(), containerStyle: { flex: 1 } }),
  usesBottomBar: () => false,
  usesIconRail: () => false,
}));

import type { GoalRow, EvidenceRow, ExecutionRow } from "../shared/snapshot";
import { goalSnapshotRpc, GoalRowSchema, EvidenceRowSchema, ExecutionRowSchema } from "../shared/snapshot";
import { GoalDetail } from "./goal-composer";
import { EvidenceView, ExecutionView, GoalsView } from "./goal-views";
import { OverviewView } from "./overview-view";
import { GoalRecoveryControls } from "./goal-recovery-controls";
import { GoalOrganizationControls } from "./goal-organization-controls";
import { GoalWorkspace } from "./goal-workspace";
import { GoalAgentScreen } from "./screen";
import type { GoalAgentTheme } from "./theme";

const theme = {
  colors: {
    background: "#fff", surface: "#fff", control: "#eee", border: "#ccc",
    text: "#111", muted: "#666", accent: "#05f", onAccent: "#fff",
    success: "#080", warning: "#880", danger: "#800", info: "#05f",
  },
  space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 },
  radius: { sm: 8, md: 12, lg: 16 },
  font: { title: 24, section: 16, body: 14, label: 12, meta: 12 },
} as GoalAgentTheme;

const makeGoal = (id: string, status: string, overrides: Record<string, unknown> = {}): GoalRow => GoalRowSchema.parse({
  id,
  owner: null,
  status,
  title: id,
  source: null,
  workspaceId: "project:v1:project_a",
  acceptance: [],
  allowPaths: [],
  forbidPaths: [],
  mergedSha: null,
  createdAt: "2026-12-03T00:00:00.000Z",
  specHash: "spec-hash",
  specRevision: 1,
  rawInput: "",
  clarificationPhase: "idle",
  riskLevel: "high",
  kind: "product",
  mergedAt: null,
  resumeStatus: null,
  archivedAt: null,
  deletedAt: null,
  blockedReason: null,
  humanStopped: false,
  ...overrides,
});

const makeRun = (id: string, goalId: string, attempt: number, overrides: Record<string, unknown> = {}): ExecutionRow => ExecutionRowSchema.parse({
  id,
  goalId,
  attempt,
  status: "failed",
  baseSha: null,
  headSha: null,
  worktreePath: null,
  workspaceId: null,
  agentIds: [],
  currentStep: "verify",
  startedAt: `2026-12-0${attempt}T00:00:00.000Z`,
  finishedAt: `2026-12-0${attempt}T00:01:00.000Z`,
  stopReason: null,
  retryOfRunId: null,
  recoveryAction: null,
  plan: [],
  ...overrides,
});

const makeEvidence = (id: string, goalId: string, runId: string, status: EvidenceRow["status"]): EvidenceRow => EvidenceRowSchema.parse({
  id,
  goalId,
  runId,
  kind: "command",
  label: id,
  status,
  summary: id,
  reason: null,
  required: true,
  observedSha: null,
  command: null,
});

function snapshot(goals: GoalRow[], executions: ExecutionRow[] = [], evidence: EvidenceRow[] = []) {
  return goalSnapshotRpc.output.parse({
    home: "/repo",
    project: null,
    goals,
    proposals: [],
    runs: [],
    loop: { running: false, pid: null, lastTickAt: null, lastIntakeAt: null, lastRsiAt: null, builds: 0, merges: 0, proposals: 0 },
    executions,
    evidence,
    lessons: [],
    nightlyReports: [],
    approvals: [],
    events: [],
    metrics: { builds: 0, merges: 0, proposals: 0, failedRuns: 0, averageMergeDurationMs: null, notRunChecks: 0 },
    readAt: "2026-12-03T00:00:00.000Z",
  });
}

function collectElements(node: unknown): React.ReactElement<Record<string, any>>[] {
  if (Array.isArray(node)) return node.flatMap(collectElements);
  if (!isValidElement(node)) return [];
  const children = (node.props as { children?: unknown }).children;
  return [node as React.ReactElement<Record<string, any>>, ...collectElements(children)];
}

function collectText(node: unknown): string[] {
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  return collectElements(node).flatMap((element) => collectText((element.props as { children?: unknown }).children));
}

function resetHooks(values: unknown[] = []) {
  runtime.hookValues = values;
  runtime.hookIndex = 0;
  runtime.queryResult = undefined;
  runtime.selection = undefined;
  runtime.rpcNames = [];
}

beforeEach(() => resetHooks());

describe("goal recovery and history component paths", () => {
  it("does not offer generic risk approval for an execution-blocked goal", () => {
    const blocked = makeGoal("blocked-goal", "blocked", {
      resumeStatus: "running",
      blockedReason: "Verification failed",
    });
    const tree = GoalDetail({ goal: blocked, onChanged: vi.fn(), theme, mode: "wide" });

    expect(collectText(tree)).not.toContain("goals.approveRisk");
    expect(collectText(tree)).not.toContain("goals.riskReason");
    expect(runtime.rpcNames).not.toContain("goal-agent.goal.approve-risk");
  });

  it("updates shared selection to the goal shown after filtering", () => {
    const goalA = makeGoal("goal-a", "running");
    const goalB = makeGoal("goal-b", "failed");
    const data = snapshot([goalA, goalB]);
    resetHooks(["current", "goal-b", "all", []]);
    const onSelectGoal = vi.fn();

    const tree = GoalsView({
      data,
      theme,
      mode: "wide",
      selectedGoalId: goalA.id,
      onSelectGoal,
      onChanged: vi.fn(),
    });
    const workspace = collectElements(tree).find((element) => element.type === GoalWorkspace);

    expect(onSelectGoal).toHaveBeenCalledWith(goalB.id);
    expect(workspace?.props).toMatchObject({ goal: { id: goalB.id } });
  });

  it("initializes the list bucket from a selected historical goal after navigation remount", () => {
    const current = makeGoal("goal-a", "running");
    const historical = makeGoal("goal-b", "canceled");
    const onSelectGoal = vi.fn();
    resetHooks();

    const tree = GoalsView({
      data: snapshot([current, historical]),
      theme,
      mode: "wide",
      selectedGoalId: historical.id,
      onSelectGoal,
      onChanged: vi.fn(),
    });

    expect(collectElements(tree).find((element) => element.type === GoalWorkspace)?.props.goal.id).toBe(historical.id);
    expect(onSelectGoal).not.toHaveBeenCalledWith(current.id);
  });

  it("selects the homepage failure goal before opening its execution", () => {
    const failed = makeGoal("failed-goal", "failed");
    const onSelectGoal = vi.fn();
    const onOpenView = vi.fn();
    const tree = OverviewView({
      data: snapshot([failed], [makeRun("failed-run", failed.id, 1)]),
      theme,
      mode: "wide",
      automationMode: null,
      vetoWindowMinutes: null,
      rsiCooldownMinutes: null,
      onOpenGoal: vi.fn(),
      onSelectGoal,
      onOpenView,
    });
    const button = collectElements(tree).find((element) =>
      element.props.accessibilityRole === "button" &&
      collectText(element).includes("goals.reviewSavedWork"));

    (button?.props.onPress as (() => void) | undefined)?.();
    expect(onSelectGoal).toHaveBeenCalledWith(failed.id);
    expect(onOpenView).toHaveBeenCalledWith("execution");
  });

  it("selects the evidence fallback goal before opening its execution", () => {
    const failed = makeGoal("failed-goal", "failed");
    const onSelectGoal = vi.fn();
    const onOpenView = vi.fn();
    const tree = EvidenceView({
      data: snapshot([failed], [makeRun("failed-run", failed.id, 1)]),
      theme,
      mode: "wide",
      selectedGoalId: null,
      onSelectGoal,
      onChanged: vi.fn(),
      onOpenView,
    });
    const pageHead = collectElements(tree).find((element) =>
      typeof element.type === "function" && element.type.name === "PageHead");
    const headTree = pageHead ? (pageHead.type as (props: Record<string, any>) => unknown)(pageHead.props) : null;
    const button = collectElements(headTree).find((element) =>
      element.props.accessibilityRole === "button" &&
      collectText(element).includes("pages.evidence.viewExecution"));

    (button?.props.onPress as (() => void) | undefined)?.();
    expect(onSelectGoal).toHaveBeenCalledWith(failed.id);
    expect(onOpenView).toHaveBeenCalledWith("execution");
  });

  it("removes mutation buttons from hidden goal details", () => {
    const archived = makeGoal("archived-blocked", "blocked", {
      archivedAt: "2026-12-03T00:00:00.000Z",
      clarificationPhase: "blocked",
    });
    const tree = GoalDetail({ goal: archived, onChanged: vi.fn(), theme, mode: "wide" });

    expect(collectText(tree)).not.toContain("goals.retryClarification");
    expect(collectText(tree)).not.toContain("goals.cancelGoal");
    expect(collectText(tree)).not.toContain("goals.confirmSpec");
  });

  it("keeps restore available for hidden goals", () => {
    const archived = makeGoal("archived-blocked", "blocked", {
      archivedAt: "2026-12-03T00:00:00.000Z",
      clarificationPhase: "blocked",
    });
    const tree = GoalOrganizationControls({ goal: archived, theme, onChanged: vi.fn() });

    expect(collectText(tree)).toContain("goals.restore");
    expect(collectElements(tree).some((element) =>
      element.props.accessibilityLabel === "goals.restoreGoal")).toBe(true);
  });

  it("shows an explicit selection empty state instead of cross-goal historical runs", () => {
    const merged = makeGoal("merged-goal", "merged");
    const canceled = makeGoal("canceled-goal", "canceled");
    const data = snapshot(
      [merged, canceled],
      [makeRun("oldest", merged.id, 1), makeRun("newest", canceled.id, 99)],
    );
    const onOpenView = vi.fn();

    const tree = ExecutionView({
      data,
      theme,
      mode: "wide",
      selectedGoalId: null,
      onSelectGoal: vi.fn(),
      onChanged: vi.fn(),
      onOpenGoal: vi.fn(),
      onOpenView,
    });
    const text = collectText(tree);
    const empty = collectElements(tree).find((element) => element.props.title === "pages.execution.selectGoal");
    const pageHead = collectElements(tree).find((element) =>
      typeof element.type === "function" && element.type.name === "PageHead");
    const headTree = pageHead ? (pageHead.type as (props: Record<string, any>) => unknown)(pageHead.props) : null;
    const backButton = collectElements(headTree).find((element) =>
      element.props.accessibilityRole === "button" &&
      collectText(element).includes("pages.execution.backToGoals"));

    expect(empty).toBeDefined();
    expect(text).not.toContain("pages.execution.workflow");
    expect(collectElements(tree).some((element) => element.type === GoalRecoveryControls)).toBe(false);
    (backButton?.props.onPress as (() => void) | undefined)?.();
    expect(onOpenView).toHaveBeenCalledWith("goals");
  });

  it("shows a terminal goal's history only when that goal is selected", () => {
    const merged = makeGoal("merged-goal", "merged");
    const canceled = makeGoal("canceled-goal", "canceled");
    const data = snapshot(
      [merged, canceled],
      [makeRun("merged-run", merged.id, 1), makeRun("canceled-run", canceled.id, 99)],
    );

    const tree = ExecutionView({
      data,
      theme,
      mode: "wide",
      selectedGoalId: merged.id,
      onSelectGoal: vi.fn(),
      onChanged: vi.fn(),
      onOpenGoal: vi.fn(),
      onOpenView: vi.fn(),
    });
    const recovery = collectElements(tree).find((element) => element.type === GoalRecoveryControls);

    expect(recovery?.props).toMatchObject({
      goal: { id: merged.id },
      runs: [{ id: "merged-run", goalId: merged.id }],
    });
  });

  it("counts the selected goal's latest-attempt evidence in sidebar navigation", () => {
    const current = makeGoal("current-goal", "running", { createdAt: "2026-12-03T00:00:00.000Z" });
    const other = makeGoal("other-goal", "blocked", { createdAt: "2026-12-02T00:00:00.000Z" });
    const data = snapshot(
      [current, other],
      [
        makeRun("current-old", current.id, 1),
        makeRun("current-new", current.id, 2),
        makeRun("other-old", other.id, 1),
        makeRun("other-new", other.id, 2),
      ],
      [
        makeEvidence("old-failure", current.id, "current-old", "failed"),
        makeEvidence("current-not-run", current.id, "current-new", "not_run"),
        makeEvidence("other-old-failure", other.id, "other-old", "failed"),
        makeEvidence("other-latest-pass", other.id, "other-new", "passed"),
      ],
    );
    runtime.queryResult = { data, isPending: false, isError: false, refetch: vi.fn() };
    runtime.selection = {
      selectedScope: "project:v1:project_a",
      selectPending: false,
      project: null,
      config: null,
      projects: [],
    };
    const props = {
      theme: {
        colors: {
          surface0: "#fff", surface1: "#fff", surface2: "#eee", border: "#ccc",
          foreground: "#111", foregroundMuted: "#666", accent: "#05f", accentForeground: "#fff",
          statusSuccess: "#080", statusWarning: "#880", statusDanger: "#800",
        },
      } as never,
      layout: {} as never,
      i18n: { locale: "en", t: () => "" },
    } as never;
    const sidebarCounts = (selectedGoalId: string | null) => {
      resetHooks(["evidence", selectedGoalId]);
      runtime.queryResult = { data, isPending: false, isError: false, refetch: vi.fn() };
      runtime.selection = {
        selectedScope: "project:v1:project_a",
        selectPending: false,
        project: null,
        config: null,
        projects: [],
      };
      const tree = GoalAgentScreen(props);
      const sidebar = collectElements(tree).find((element) =>
        typeof element.type === "function" && element.type.name === "Sidebar");
      return sidebar?.props.counts;
    };

    expect(sidebarCounts(current.id)).toEqual({ goals: 2, evidence: 1 });
    expect(sidebarCounts(other.id)).toEqual({ goals: 2, evidence: 0 });
  });
});
