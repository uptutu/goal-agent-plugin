// @ts-nocheck
import { ProjectDefaultsSchema, ProjectSettingsSchema, projectScope } from "../../shared/project";
import { RsiPolicySchema } from "../../shared/rsi-model";

const scope = projectScope("visual-parity");
export const fixtureProjects = [{
  scope,
  projectId: "visual-parity",
  title: "目标控制台示例项目",
  directory: "/workspace/goal-agent-plugin",
  branch: "main",
  kind: "git",
  status: "active",
  configured: true,
  paused: false,
  available: true,
  unavailableReason: null,
  activeWorkspaces: 2,
  workspaceCount: 3,
}] as any[];

const baseSpec = {
  title: "目标列表支持按状态筛选",
  problem: "用户需要快速定位等待确认、执行中和已阻塞的目标。",
  desiredOutcome: "按状态筛选目标，并在刷新后保留当前选择。",
  nonGoals: ["不增加自定义字段"],
  users: ["项目维护者"],
  constraints: ["沿用现有状态机"],
  acceptanceCriteria: [{ id: "ac-1", description: "筛选结果与状态一致", kind: "objective_gate", command: ["npm", "test"], required: true }],
  allowedPaths: ["client/**"],
  forbiddenPaths: ["server/security/**"],
  requiredEvidence: ["单元测试"],
  manualApprovalTriggers: ["触碰权限边界"],
};
const timestamp = "2026-12-02T09:00:00.000Z";
const goals = [
  {
    id: "goal_visual_running", owner: "visual-parity", status: "running", title: baseSpec.title, source: null, workspaceId: scope,
    acceptance: [{ id: "ac-1", criterion: "筛选结果与状态一致", kind: "objective_gate", command: "npm test" }],
    allowPaths: ["legacy-snapshot-allow/**"], forbidPaths: ["legacy-snapshot-deny/**"], mergedSha: null, createdAt: timestamp,
    specHash: "a1b2c3d4e5f607182930aabbccddeeff", specRevision: 2, spec: baseSpec, rawInput: baseSpec.desiredOutcome,
    restatement: "按目标状态筛选，并保留筛选条件。", assumptions: ["沿用现有状态机"], clarificationQuestions: [], clarificationAnswers: [],
    clarificationMessages: [], riskLevel: "low", kind: "product", mergedAt: null, resumeStatus: null, blockedReason: null, humanStopped: false,
  },
  {
    id: "goal_visual_confirm", owner: "visual-parity", status: "awaiting-confirmation", title: "导出目标验收证据为 CSV", source: null, workspaceId: scope,
    acceptance: [], allowPaths: ["client/**"], forbidPaths: [], mergedSha: null, createdAt: timestamp, specHash: "confirm123456789", specRevision: 1,
    pendingSpec: { ...baseSpec, title: "导出目标验收证据为 CSV" }, rawInput: "导出当前目标验收证据", restatement: "导出状态、HEAD 和未运行原因。",
    assumptions: ["仅导出当前目标"], clarificationQuestions: [], clarificationAnswers: [], clarificationMessages: [],
    riskLevel: "low", kind: "product", mergedAt: null, resumeStatus: null, blockedReason: null, humanStopped: false,
  },
  {
    id: "goal_visual_blocked", owner: "visual-parity", status: "blocked", title: "调整认证中间件权限检查", source: null, workspaceId: scope,
    acceptance: [], allowPaths: ["server/auth/**"], forbidPaths: [], mergedSha: null, createdAt: timestamp, specHash: "blocked12345678", specRevision: 1,
    spec: { ...baseSpec, title: "调整认证中间件权限检查" }, rawInput: "修正权限检查", restatement: null, assumptions: [], clarificationQuestions: [], clarificationAnswers: [],
    clarificationMessages: [], riskLevel: "high", kind: "product", mergedAt: null, resumeStatus: null, blockedReason: "等待认证路径风险授权", humanStopped: false,
  },
  {
    id: "goal_visual_clarifying", owner: "visual-parity", status: "clarifying", title: "保留筛选条件分享链接", source: null, workspaceId: scope,
    acceptance: [], allowPaths: ["client/**"], forbidPaths: [], mergedSha: null, createdAt: timestamp, specHash: null, specRevision: 0,
    rawInput: "希望筛选条件可分享", restatement: null, assumptions: [], clarificationQuestions: [], clarificationAnswers: [],
    clarificationMessages: [{ id: "message-1", role: "agent", text: "筛选状态应该放在 URL 中吗？", at: timestamp, specRevision: 0 }],
    questionnaire: {
      schemaVersion: 1,
      questions: [{
        id: "share-url",
        title: "筛选条件如何分享？",
        firstPrinciples: "链接需要在其他浏览器中恢复相同筛选。",
        decisionImpact: "会决定状态保存位置和链接兼容方式。",
        kind: "single",
        options: [
          { id: "query", label: "URL query", benefits: "可复制分享", costs: "URL 会变化", risks: "需处理非法值" },
          { id: "local", label: "当前会话", benefits: "实现简单", costs: "不可分享", risks: "刷新后丢失" },
        ],
        recommendedOptionId: "query",
        recommendationReason: "符合用户分享筛选条件的目标。",
        reversibility: "moderate",
        required: true,
      }],
    },
    questionnaireAnswers: [],
    clarificationPhase: "answering",
    riskLevel: "low",
    kind: "product",
    mergedAt: null,
    resumeStatus: null,
    blockedReason: null,
    humanStopped: false,
  },
];

export const fixtureSnapshot = {
  home: "/workspace/goal-agent-plugin",
  project: fixtureProjects[0],
  goals,
  proposals: [],
  runs: [],
  loop: { running: true, pid: 412, lastTickAt: timestamp, lastIntakeAt: timestamp, lastRsiAt: timestamp, builds: 3, merges: 1, proposals: 2 },
  evidence: [
    { id: "evidence-pass", goalId: goals[0].id, runId: "run-visual-1", kind: "command", label: "类型检查", status: "passed", summary: "命令成功退出", reason: null, required: true, observedSha: "a1b2c3d4e5f607182930aabbccddeeff", command: ["npm", "run", "typecheck"] },
    { id: "evidence-fail", goalId: goals[0].id, runId: "run-visual-1", kind: "break", label: "窄屏溢出检查", status: "failed", summary: "320px 布局出现横向溢出", reason: null, required: true, observedSha: "a1b2c3d4e5f607182930aabbccddeeff", command: ["npm", "run", "visual"] },
    { id: "evidence-not-run", goalId: goals[0].id, runId: "run-visual-1", kind: "real_use", label: "Paseo 宿主检查", status: "not_run", summary: "", reason: "没有可用的 Paseo 宿主运行时。", required: true, observedSha: "a1b2c3d4e5f607182930aabbccddeeff", command: null },
  ],
  executions: [{
    id: "run-visual-1", goalId: goals[0].id, attempt: 2, status: "running", baseSha: "4c1d8aa7b2dd7788", headSha: "a1b2c3d4e5f607182930aabbccddeeff",
    worktreePath: "/workspace/goal-agent-plugin/.worktrees/goal-visual", workspaceId: "wks_visual_run",
    agentIds: ["implementation-2"], currentStep: "implement", startedAt: timestamp, finishedAt: null, stopReason: null,
    plan: [{ id: "step-1", title: "恢复容器断点与项目选择", outcome: "主界面适配面板宽度", dependsOn: [], acceptanceIds: ["ac-1"], stopCondition: "类型检查或行为验证失败时停止" }],
  }],
  lessons: [{ id: "lesson-1", rule: "窄屏布局需要用宿主面板宽度测量", reason: "面板可能窄于浏览器窗口", evidenceRefs: ["evidence-not-run"], fixRefs: [], doneRight: [], seenDates: ["2026-12-01", "2026-12-02"], status: "candidate" }],
  nightlyReports: [{ id: "nightly-1", dateKey: "2026-12-02", summary: "最近完成了目标选择与响应式布局调整。", dream: "继续检查所有宿主页面在窄容器中的可读性。", lessons: [], doneRight: ["范围状态按项目隔离"], promotionGoalIds: [] }],
  approvals: [],
  events: [{ id: "event-1", at: timestamp, actor: "goal-agent", action: "verification.started", goalId: goals[0].id, result: "running", details: {} }],
  rsiReports: [], opportunities: [], projectMemories: [], globalMemories: [], skillProposals: [], policySuggestions: [], maintenanceRuns: [],
  rsiPolicy: RsiPolicySchema.parse({}),
  rsiState: { nextScanAt: "2026-12-02T10:00:00.000Z", lastStatus: "cooling-down", lastMergedAt: timestamp },
  metrics: { builds: 3, merges: 1, proposals: 2, failedRuns: 1, averageMergeDurationMs: 90000, notRunChecks: 1, costUsd: 0 },
  readAt: timestamp,
} as any;

const defaults = ProjectDefaultsSchema.parse({});
export const hostSettings = { revision: "host-fixture-r1", values: {
  stateDir: "/home/operator/.local/share/goal-agent",
  defaultBranch: "main",
  workspaceDefaults: defaults,
  globalMemoryDir: "",
  globalMemoryMode: "read-only",
} };
export const projectSettings = { revision: "project-fixture-r1", values: ProjectSettingsSchema.parse({
  ...defaults,
  provider: "Paseo configured provider",
  verificationProfile: "default",
  automationMode: "auto-low-risk",
  rsiCooldownMinutes: 60,
  paused: false,
}) };
