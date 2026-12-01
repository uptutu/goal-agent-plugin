# 目标驱动 Agent 工作流实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 在现有 Paseo 插件中实现目标确认、隔离执行、证据验收、PR 合并、RSI 冷却和夜间学习的完整闭环。

**Architecture:** Paseo server 插件作为常驻调度器，持久化版本化 JSON 状态，通过 Paseo API 创建 worktree 和 Agent，通过 `git`／`gh` 完成交付。所有状态转换和外部副作用都可恢复、可审计，控制台通过 Zod RPC 管理目标和查看证据。

**Tech Stack:** TypeScript、React Native、Paseo Plugin SDK 0.17.6、Zod 4、TanStack Query、Vitest、Node.js、Git、GitHub CLI。

**Spec:** `docs/superpowers/specs/2026-12-01-goal-driven-agent-workflow-design.md`

## Global Constraints

- 首版限制为单项目、单机器、同一项目同时只有一个实施任务。
- 目标必须经过 `clarifying → awaiting-confirmation → approved`，未确认规格不能进入实现。
- 目标规格确认后不可静默修改；变化必须生成新 revision 并重新确认。
- RSI 在上一轮优化成功合并 PR 后等待 1 小时；无改进结束后等待 1 小时；失败使用指数退避，上限 6 小时。
- 夜间任务默认每日 03:00，时区可配置；同一天重复触发必须幂等。
- 自动合并只覆盖低风险改动；高风险、权限请求、验收争议和产品歧义必须人工处理。
- 不自动回答 Agent 权限请求。
- 审查 HEAD 与合并 HEAD 不一致时，必须重新审查。
- 没运行的检查必须记录 `Not run`，不能省略。
- 命令使用 argv 执行，不提供任意 shell RPC，不记录凭据。
- 当前插件 RPC 没有成员级 principal；用户动作审计记录 `paseo-client`，自动动作记录 `goal-agent`。
- 客户端只能使用 React Native 原语和 Paseo UI，不得使用 DOM API。
- 安装或重载前必须运行 `npm run typecheck` 和 `npm test`。
- 计划中的 commit 步骤仅在用户明确授权后执行；未授权时保留工作区改动并报告。

## Review Focus

- 半写或损坏的 JSON 状态不能导致静默丢状态；Task 3 必须覆盖原子写、损坏文件和迁移失败。
- 审查后分支被 push 新提交时，旧审查结果不能用于合并；Task 9 必须覆盖 stale HEAD。
- 进程在 push／PR／merge 后、状态确认前退出时，重启不能重复副作用；Task 6 和 Task 15 必须覆盖 `unknown` 对账。
- Agent 进入 `permission` 状态时，流水线必须停止并通知用户，不能超时后自动继续；Task 7 和 Task 15 必须覆盖。
- 夜间任务跨时区、夏令时和同日重复触发时，不能生成重复报告；Task 12 必须覆盖日期键和时区计算。

---

## 文件结构

### Shared

- `shared/model.ts`：目标、规格、运行、证据、教训、项目配置的 Zod schema 和类型。
- `shared/rpc.ts`：目标管理、风险审批、设置和快照 RPC 契约。
- `shared/settings.ts`：扩展项目路径、提供方、夜间时间、自动化模式和合并设置。
- `shared/snapshot.ts`：保留现有只读快照契约，并扩展运行、证据、学习和审批数据。

### Server

- `server/state/store.ts`：版本化 JSON 原子存储。
- `server/state/migrations.ts`：旧目标／提案／运行格式迁移。
- `server/goals/lifecycle.ts`：纯目标状态转换和守卫。
- `server/goals/service.ts`：创建、澄清、确认、暂停、恢复、取消。
- `server/goals/clarification.ts`：澄清提示词、结构化输出解析和规格哈希。
- `server/scheduler.ts`：轻量 tick、到期任务、冷却、退避和幂等执行。
- `server/execution/paseo.ts`：创建 worktree、启动 Agent、等待结果和处理权限状态。
- `server/verification/verifier.ts`：objective gate、Red、Break、独立审查和证据保存。
- `server/delivery/git.ts`：分支、diff、commit、push 和远端 SHA 对账。
- `server/delivery/github.ts`：PR、检查、评论和固定 SHA 合并。
- `server/security/policy.ts`：风险分类、路径边界和自动合并策略。
- `server/security/command.ts`：argv 命令执行、超时、输出截断和脱敏。
- `server/learning/lessons.ts`：教训归并、出现日期和升级阈值。
- `server/learning/nightly.ts`：夜间报告、教训候选和规则升级提案。
- `server/rsi.ts`：RSI 扫描、子目标和冷却循环。
- `server/api.ts`：RPC handler 和操作审计。
- `server/snapshot.ts`：迁移现有只读快照读取器，移除写死状态目录。
- `server/errors.ts`：领域错误和错误码。

### Client

- `client/screen.tsx`：总览、目标、执行、验收、学习和设置分区。
- `client/goal-composer.tsx`：创建目标、澄清对话和确认操作。
- `client/goal-detail.tsx`：目标状态、规格、工作流和证据详情。
- `client/evidence-view.tsx`：验收结果、`Not run` 和产物展示。
- `client/learning-view.tsx`：RSI、夜间报告和 LESSONS。
- `client/settings-screen.tsx`：项目与自动化设置。

### Tests

- `server/state/store.test.ts`
- `server/state/migrations.test.ts`
- `server/goals/lifecycle.test.ts`
- `server/goals/clarification.test.ts`
- `server/scheduler.test.ts`
- `server/execution/paseo.test.ts`
- `server/verification/verifier.test.ts`
- `server/delivery/git.test.ts`
- `server/delivery/github.test.ts`
- `server/security/policy.test.ts`
- `server/security/command.test.ts`
- `server/learning/lessons.test.ts`
- `server/learning/nightly.test.ts`
- `server/rsi.test.ts`
- `server/recovery.test.ts`

---

### Task 1: 建立测试基座并移除写死状态目录

**Files:**
- Modify: `package.json`
- Modify: `server/snapshot.ts`
- Modify: `shared/settings.ts`
- Create: `server/state/store.test.ts`
- Create: `vitest.config.ts`

**Interfaces:**
- Consumes: 现有 `stateSettings` 和 `readSnapshot({ stateDir?: string })`。
- Produces: `npm test` 脚本；`resolveStateDir(override?: string): string`，优先使用显式 override，其次 `GOAL_AGENT_STATE_DIR`，否则返回空字符串并要求配置。

- [x] **Step 1: 添加失败测试**

```ts
import { describe, expect, it } from "vitest";
import { resolveStateDir } from "./store";

describe("resolveStateDir", () => {
  it("uses the explicit override", () => {
    expect(resolveStateDir("/tmp/explicit")).toBe("/tmp/explicit");
  });

  it("uses GOAL_AGENT_STATE_DIR when no override exists", () => {
    const previous = process.env.GOAL_AGENT_STATE_DIR;
    process.env.GOAL_AGENT_STATE_DIR = "/tmp/from-env";
    expect(resolveStateDir()).toBe("/tmp/from-env");
    if (previous === undefined) delete process.env.GOAL_AGENT_STATE_DIR;
    else process.env.GOAL_AGENT_STATE_DIR = previous;
  });

  it("does not fall back to a hard-coded development path", () => {
    const previous = process.env.GOAL_AGENT_STATE_DIR;
    delete process.env.GOAL_AGENT_STATE_DIR;
    expect(resolveStateDir()).toBe("");
    if (previous !== undefined) process.env.GOAL_AGENT_STATE_DIR = previous;
  });
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/state/store.test.ts`
Expected: FAIL，`resolveStateDir` 不存在。

- [x] **Step 3: 添加 Vitest 和最小实现**

在 `package.json` 添加：

```json
"scripts": {
  "typecheck": "tsc --noEmit",
  "test": "vitest run",
  "test:watch": "vitest"
}
```

添加 `vitest` devDependency。创建 `vitest.config.ts`，使用 Node 环境和 `server/**/*.test.ts`。在 `server/state/store.ts` 实现 `resolveStateDir`，删除 `SKELETON_STATE_DIR`。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/state/store.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

```bash
git add package.json vitest.config.ts server/state/store.ts server/state/store.test.ts server/snapshot.ts shared/settings.ts
git commit -m "test: add state path configuration and test harness"
```

仅在用户授权 commit 时执行。

---

### Task 2: 定义领域模型和纯状态机

**Files:**
- Create: `shared/model.ts`
- Create: `server/goals/lifecycle.ts`
- Create: `server/goals/lifecycle.test.ts`
- Create: `server/errors.ts`

**Interfaces:**
- Consumes: Task 1 的测试环境。
- Produces:
  - `GoalStatus`、`GoalRecord`、`GoalSpec`、`GoalSource`、`AcceptanceCriterion`、`WorkflowRun`、`EvidenceRecord`、`LessonRecord`、`ProjectConfig`、`StoredEvent`。
  - `ProjectConfig = { id: string; repoPath: string; defaultBranch: string; provider: string; verificationProfile: string; automationMode: "observe" | "propose" | "auto-low-risk"; nightlyTime: string; timezone: string; vetoWindowMinutes: number; mergeMethod: "squash" | "merge" | "rebase"; rsiCooldownMinutes: number }`。
  - `GoalRecord` 包含 `parentGoalId?: string` 和 `source?: GoalSource`；`EvidenceRecord` 包含 `required: boolean`。
  - `transitionGoal(goal: GoalRecord, event: GoalEvent): GoalRecord`。
  - `GoalEvent = { type: "confirm"; spec: GoalSpec } | { type: "start" } | { type: "block"; reason: string } | { type: "pause" } | { type: "resume" } | { type: "fail"; reason: string } | { type: "merge"; sha: string }`。
  - `DomainError` 和 `ErrorCode`。

- [x] **Step 1: 写状态机失败测试**

```ts
import { describe, expect, it } from "vitest";
import { transitionGoal, type GoalRecord } from "./lifecycle";

const base: GoalRecord = {
  id: "goal_1",
  projectId: "project_1",
  kind: "product",
  status: "awaiting-confirmation",
  rawInput: "Improve onboarding",
  specRevision: 0,
  acceptance: [],
  boundaries: { allowPaths: [], forbidPaths: [] },
  riskLevel: "low",
  createdAt: "2026-12-01T00:00:00.000Z",
};

describe("transitionGoal", () => {
  it("requires confirmation before starting", () => {
    expect(() => transitionGoal(base, { type: "start" })).toThrow(/awaiting-confirmation/i);
  });

  it("confirms a spec and pins its hash", () => {
    const next = transitionGoal(base, {
      type: "confirm",
      spec: {
        title: "Improve onboarding",
        problem: "Users drop off",
        desiredOutcome: "More completed setups",
        nonGoals: [],
        users: [],
        constraints: [],
        acceptanceCriteria: [],
        requiredEvidence: [],
        manualApprovalTriggers: [],
      },
    });
    expect(next.status).toBe("approved");
    expect(next.specRevision).toBe(1);
    expect(next.specHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("does not allow a paused goal to start", () => {
    const paused = { ...base, status: "paused" as const };
    expect(() => transitionGoal(paused, { type: "start" })).toThrow(/paused/i);
  });
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/goals/lifecycle.test.ts`
Expected: FAIL，模块不存在。

- [x] **Step 3: 实现 schema 和状态机**

创建 `shared/model.ts`，使用 Zod 定义所有持久化结构和枚举。创建 `server/errors.ts`，定义 `DomainError`。创建 `server/goals/lifecycle.ts`：

- 使用允许转换表，不使用任意字符串赋值。
- `confirm` 验证规格、增加 revision、计算 SHA-256。
- `start` 只允许从 `approved`、`ready` 或 `resumed` 对应状态进入。
- `merge` 只允许从 `merging` 进入 `merged`，并写入 `mergedSha`、`mergedAt`。
- 所有非法转换抛出带稳定错误码的 `DomainError`。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/goals/lifecycle.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

```bash
git add shared/model.ts server/errors.ts server/goals/lifecycle.ts server/goals/lifecycle.test.ts
git commit -m "feat: add goal domain model and lifecycle"
```

仅在用户授权 commit 时执行。

---

### Task 3: 实现原子状态存储和旧格式迁移

**Files:**
- Create: `server/state/store.ts`
- Create: `server/state/migrations.ts`
- Create: `server/state/migrations.test.ts`
- Modify: `server/state/store.test.ts`

**Interfaces:**
- Consumes: `shared/model.ts` 的类型；Task 1 的 `resolveStateDir`。
- Produces:
  - `StateStore` 类。
  - `new StateStore(root: string)`。
  - `store.read<T>(collection: string, id: string): Promise<T | null>`。
  - `store.write<T>(collection: string, id: string, value: T): Promise<void>`。
  - `store.list<T>(collection: string): Promise<T[]>`。
  - `store.appendEvent(event: StoredEvent): Promise<void>`。
  - `migrateLegacyState(root: string): Promise<MigrationReport>`。

- [x] **Step 1: 写存储失败测试**

```ts
describe("StateStore", () => {
  it("atomically replaces an existing record", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-state-"));
    const store = new StateStore(root);
    await store.write("goals", "goal_1", { id: "goal_1", value: 1 });
    await store.write("goals", "goal_1", { id: "goal_1", value: 2 });
    expect(await store.read("goals", "goal_1")).toEqual({ id: "goal_1", value: 2 });
  });

  it("does not silently discard a corrupt record", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-state-"));
    await mkdir(join(root, "goals"), { recursive: true });
    await writeFile(join(root, "goals", "bad.json"), "{broken");
    await expect(new StateStore(root).list("goals")).rejects.toThrow(/corrupt/i);
  });
});
```

- [x] **Step 2: 写迁移失败测试**

```ts
it("reads the existing goal and proposal directories without deleting them", async () => {
  const root = await mkdtemp(join(tmpdir(), "goal-state-"));
  await mkdir(join(root, "goals"), { recursive: true });
  await mkdir(join(root, "proposals"), { recursive: true });
  await writeFile(join(root, "goals", "old.json"), JSON.stringify({
    id: "old_1",
    status: "pending-approval",
    goalText: "Old goal",
  }));
  const report = await migrateLegacyState(root);
  expect(report.goals).toBe(1);
  expect(report.proposals).toBe(0);
  expect(await readFile(join(root, "goals", "old.json"), "utf8")).toContain("Old goal");
});
```

- [x] **Step 3: 运行测试确认失败**

Run: `npm test -- server/state`
Expected: FAIL，存储和迁移模块不存在。

- [x] **Step 4: 实现存储和迁移**

- 写盘使用同目录临时文件、`fsync`、原子 `rename`。
- 读取损坏 JSON 时抛出 `STATE_CORRUPT`，保留原文件。
- 事件追加使用单写入者队列，避免并发写交错。
- 迁移器读取旧 `goals/`、`proposals/`、`goal-runs/`，生成新记录和迁移报告，不删除旧文件。
- 新记录带 `schemaVersion: 1`。

- [x] **Step 5: 运行测试和类型检查**

Run: `npm test -- server/state && npm run typecheck`
Expected: PASS。

- [x] **Step 6: 提交检查点**

```bash
git add server/state
git commit -m "feat: add atomic state store and legacy migration"
```

仅在用户授权 commit 时执行。

---

### Task 4: 实现目标管理 RPC 和服务

**Files:**
- Create: `shared/rpc.ts`
- Create: `server/goals/service.ts`
- Create: `server/api.ts`
- Create: `server/goals/service.test.ts`
- Modify: `index.server.ts`

**Interfaces:**
- Consumes: `StateStore`、`transitionGoal`、`GoalRecord`。
- Produces:
  - RPC：`goal.create`、`goal.answerClarification`、`goal.confirm`、`goal.reject`、`goal.pause`、`goal.resume`、`goal.cancel`、`goal.approveRisk`。
  - `CreateGoalInput = { projectId: string; rawInput: string; source?: { kind: "manual" | "issue" | "document"; url?: string } }`。
  - `GoalService` 类，构造函数接收 `{ store, clock }`。
  - `create(input: CreateGoalInput): Promise<GoalRecord>`。
  - `answerClarification(goalId: string, answer: string): Promise<GoalRecord>`。
  - `confirm(goalId: string, spec: GoalSpec): Promise<GoalRecord>`。

- [x] **Step 1: 写服务失败测试**

```ts
it("creates a goal in clarifying state", async () => {
  const service = new GoalService({ store, clock });
  const goal = await service.create({ projectId: "project_1", rawInput: "Add export" });
  expect(goal.status).toBe("clarifying");
});

it("rejects confirmation without a structured spec", async () => {
  const goal = await service.create({ projectId: "project_1", rawInput: "Add export" });
  await expect(service.confirm(goal.id, {} as GoalSpec)).rejects.toThrow(/spec/i);
});

it("records user mutations as paseo-client", async () => {
  const goal = await service.create({ projectId: "project_1", rawInput: "Add export" });
  await service.pause(goal.id);
  const events = await store.list<StoredEvent>("events");
  expect(events.at(-1)).toMatchObject({ actor: "paseo-client", action: "goal.pause" });
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/goals/service.test.ts`
Expected: FAIL，服务不存在。

- [x] **Step 3: 实现 RPC 和服务**

- 所有写 RPC 使用 Zod 输入校验。
- `create` 生成 ID、初始状态和审计事件。
- `confirm` 重新计算规格哈希并保存 revision。
- `pause`、`resume`、`cancel` 调用状态机，不直接改字段。
- `approveRisk` 只允许处理当前 `blocked` 目标，并记录原因。
- 在 `index.server.ts` 注册 RPC，启动时创建共享 `StateStore` 和 `GoalService`。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/goals/service.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

```bash
git add shared/rpc.ts server/goals/service.ts server/goals/service.test.ts server/api.ts index.server.ts
git commit -m "feat: add goal management RPCs"
```

仅在用户授权 commit 时执行。

---

### Task 5: 实现澄清、复述和规格生成

**Files:**
- Create: `server/goals/clarification.ts`
- Create: `server/goals/clarification.test.ts`
- Create: `server/intake/source.ts`
- Create: `server/intake/source.test.ts`
- Create: `server/prompts/clarification.md`
- Create: `server/prompts/planning.md`

**Interfaces:**
- Consumes: `GoalRecord`、`GoalSpec`、`PaseoApi`。
- Produces:
  - `buildClarificationPrompt(goal: GoalRecord, projectContext: string): string`。
  - `parseClarificationResponse(text: string): ClarificationResponse`。
  - `buildPlanningPrompt(goal: GoalRecord): string`。
  - `parsePlanningResponse(text: string): WorkflowPlan`。
  - `WorkflowPlan = { steps: Array<{ id: string; title: string; outcome: string; dependsOn: string[]; acceptanceIds: string[]; stopCondition: string }> }`。
  - `readSource(source: GoalSource): Promise<{ title: string; text: string; url?: string }>`，GitHub issue 使用 `gh issue view --json title,body,url`。
  - `ClarificationResponse = { kind: "questions"; questions: string[] } | { kind: "proposal"; restatement: string; spec: GoalSpec; assumptions: string[] }`。

- [x] **Step 1: 写解析失败测试**

```ts
it("parses a structured proposal", () => {
  const result = parseClarificationResponse(JSON.stringify({
    kind: "proposal",
    restatement: "You want CSV export from the goal list.",
    spec: validSpec,
    assumptions: ["Use the existing export library."],
  }));
  expect(result.kind).toBe("proposal");
});

it("rejects prose that only claims to understand", () => {
  expect(() => parseClarificationResponse("Yes, I understand.")).toThrow(/structured/i);
});

it("rejects a spec with no acceptance criteria", () => {
  expect(() => parseClarificationResponse(JSON.stringify({
    kind: "proposal",
    restatement: "Understood",
    spec: { ...validSpec, acceptanceCriteria: [] },
    assumptions: [],
  }))).toThrow(/acceptance/i);
});

it("rejects a workflow with a missing dependency", () => {
  expect(() => parsePlanningResponse(JSON.stringify({
    steps: [{ id: "step_1", title: "Build", outcome: "Works", dependsOn: ["missing"], acceptanceIds: ["ac_1"], stopCondition: "Tests fail" }],
  }))).toThrow(/dependency/i);
});

it("reads a GitHub issue as source material", async () => {
  gh.mockResolvedValue({ title: "Bug", body: "Steps", url: "https://example.test/issues/1" });
  await expect(readSource({ kind: "issue", url: "https://example.test/issues/1" })).resolves.toMatchObject({ title: "Bug" });
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/goals/clarification.test.ts server/intake/source.test.ts`
Expected: FAIL，解析器不存在。

- [x] **Step 3: 实现提示词和解析器**

- 提示词要求 Agent 先读 `AGENTS.md`、`LESSONS.md` 和目标相关文档。
- 一次最多问 5 个会改变实现方式的问题。
- 提案必须包含复述、规格、假设和未验证信息。
- 解析器只接受 JSON，不接受 Markdown 代码块之外的散文。
- 规格必须至少包含一条验收标准。
- 规划结果必须是有向无环的工作流；每个 step 引用已存在的依赖和验收 ID。
- `readSource` 只接受 manual、GitHub issue 和本地文档路径；外部 URL 统一交给 `gh` 或明确配置的读取器，不直接执行任意抓取脚本。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/goals/clarification.test.ts server/intake/source.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

```bash
git add server/goals/clarification.ts server/goals/clarification.test.ts server/intake server/prompts
git commit -m "feat: add goal clarification and spec generation"
```

仅在用户授权 commit 时执行。

---

### Task 6: 实现持久化调度器和幂等执行

**Files:**
- Create: `server/scheduler.ts`
- Create: `server/scheduler.test.ts`
- Modify: `index.server.ts`

**Interfaces:**
- Consumes: `StateStore`、`GoalService`、`GoalRecord`。
- Produces:
  - `Scheduler` 类。
  - `new Scheduler({ store, services, now, tickMs })`。
  - `scheduler.start(): Promise<void>`。
  - `scheduler.stop(): Promise<void>`。
  - `scheduler.tick(): Promise<void>`。
  - `ExecutionClaim = { executionId: string; goalId: string; step: string; leaseExpiresAt: string }`。

- [x] **Step 1: 写调度失败测试**

```ts
it("does not run the same goal twice in one tick", async () => {
  const run = vi.fn();
  const scheduler = new Scheduler({ store, services: { run }, now, tickMs: 30_000 });
  await scheduler.tick();
  await scheduler.tick();
  expect(run).toHaveBeenCalledTimes(1);
});

it("recovers an expired lease after restart", async () => {
  await store.write("locks", "goal_1", {
    executionId: "old",
    goalId: "goal_1",
    step: "verify",
    leaseExpiresAt: "2026-12-01T00:00:00.000Z",
  });
  const run = vi.fn();
  const scheduler = new Scheduler({ store, services: { run }, now: () => "2026-12-01T01:00:00.000Z" });
  await scheduler.tick();
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ goalId: "goal_1" }));
});

it("does not start a paused goal", async () => {
  await seedGoal({ status: "paused" });
  const run = vi.fn();
  await new Scheduler({ store, services: { run }, now }).tick();
  expect(run).not.toHaveBeenCalled();
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/scheduler.test.ts`
Expected: FAIL，调度器不存在。

- [x] **Step 3: 实现调度器**

- tick 默认 30 秒，只读取状态，不调用模型。
- 使用 `locks/` 和租约防止重复执行。
- 所有任务执行前写 `pending` claim，完成后写 `confirmed`，异常写 `failed`。
- 插件 cleanup 调用 `stop()`，取消 timer 并等待当前 tick 释放。
- 不自动删除锁；过期锁通过状态对账后恢复。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/scheduler.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

```bash
git add server/scheduler.ts server/scheduler.test.ts index.server.ts
git commit -m "feat: add persistent goal scheduler"
```

仅在用户授权 commit 时执行。

---

### Task 7: 实现 Paseo worktree 和 Agent 执行器

**Files:**
- Create: `server/execution/paseo.ts`
- Create: `server/execution/paseo.test.ts`

**Interfaces:**
- Consumes: `ProjectConfig`、`WorkflowRun`、`PaseoApi`。
- Produces:
  - `PaseoExecutor` 类，构造函数为 `new PaseoExecutor({ paseo, notifier })`。
  - `Notifier = (input: { title: string; body: string; goalId: string }) => Promise<void>`。
  - `startRun(project: ProjectConfig, goal: GoalRecord, run: WorkflowRun): Promise<ExecutionResult>`。
  - `ExecutionResult = { status: "idle"; workspaceId: string; agentId: string; headSha: string; lastMessage: string; usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number } } | { status: "permission"; workspaceId: string; agentId: string; pendingPermissions: unknown[] } | { status: "error" | "timeout"; workspaceId: string; agentId: string; error: string }`。

- [x] **Step 1: 写执行器失败测试**

```ts
it("creates an isolated worktree from the default branch", async () => {
  const paseo = fakePaseo();
  const executor = new PaseoExecutor({ paseo });
  const result = await executor.startRun(project, goal, run);
  expect(paseo.workspaces.create).toHaveBeenCalledWith(expect.objectContaining({
    source: expect.objectContaining({ kind: "worktree", branchName: "goal/goal_1" }),
  }));
  expect(result.status).toBe("idle");
});

it("stops the pipeline when the agent needs permission", async () => {
  const paseo = fakePaseo({ finishStatus: "permission" });
  const result = await new PaseoExecutor({ paseo }).startRun(project, goal, run);
  expect(result.status).toBe("permission");
});

it("does not treat timeout as completion", async () => {
  const paseo = fakePaseo({ finishStatus: "timeout" });
  const result = await new PaseoExecutor({ paseo }).startRun(project, goal, run);
  expect(result.status).toBe("timeout");
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/execution/paseo.test.ts`
Expected: FAIL，执行器不存在。

- [x] **Step 3: 实现执行器**

- 使用 `paseo.workspaces.create({ source: { kind: "worktree", ... } })`。
- 分支名使用 `goal/<goalId>`，工作区标题包含目标 ID。
- 通过 `workspace.agents.create` 启动后台 Agent。
- 提示词包含确认规格、验收契约、路径边界和必须读取的文档。
- `waitForFinish()` 的四种结果分别处理；`permission` 写入阻塞状态并通过注入的 `Notifier` 通知用户。
- 保存 provider 返回的 usage 字段；不存在时省略，不估算。
- 不调用权限应答 API。
- 保存 workspaceId、agentId、baseSha 和最终 headSha。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/execution/paseo.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

```bash
git add server/execution
git commit -m "feat: add paseo worktree execution"
```

仅在用户授权 commit 时执行。

---

### Task 8: 实现验收命令、证据和独立审查

**Files:**
- Create: `server/security/command.ts`
- Create: `server/security/command.test.ts`
- Create: `server/verification/verifier.ts`
- Create: `server/verification/verifier.test.ts`

**Interfaces:**
- Consumes: `AcceptanceCriterion`、`WorkflowRun`、`StateStore`、`PaseoApi`。
- Produces:
  - `runCommand(argv: string[], options: CommandOptions): Promise<CommandResult>`。
  - `CommandResult = { exitCode: number; stdout: string; stderr: string; timedOut: boolean; durationMs: number }`。
  - `Verifier.verify(input: VerifyInput): Promise<EvidenceRecord[]>`。

- [x] **Step 1: 写命令执行失败测试**

```ts
it("executes argv without a shell", async () => {
  const result = await runCommand([process.execPath, "-e", "process.stdout.write('ok')"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe("ok");
});

it("marks timeout instead of returning success", async () => {
  const result = await runCommand([process.execPath, "-e", "setTimeout(() => {}, 1000)"], { timeoutMs: 10 });
  expect(result.timedOut).toBe(true);
  expect(result.exitCode).not.toBe(0);
});

it("redacts credential-like values from output", async () => {
  const result = await runCommand([process.execPath, "-e", "console.log('token=secret')"]);
  expect(result.stdout).not.toContain("secret");
});
```

- [x] **Step 2: 写验收失败测试**

```ts
it("records a failed gate as evidence", async () => {
  const evidence = await verifier.verify({
    run,
    criteria: [{ id: "ac_1", description: "tests pass", kind: "objective_gate", command: ["npm", "test"], expectedExitCode: 0 }],
    reviewer: fakeReviewer({ verdict: "PASS" }),
  });
  expect(evidence[0]).toMatchObject({ status: "failed", observedSha: run.headSha });
});

it("records unexecuted checks as not_run", async () => {
  const evidence = await verifier.verify({
    run,
    criteria: [{ id: "ac_2", description: "real browser", kind: "real_use", command: null }],
    reviewer: fakeReviewer({ verdict: "PASS" }),
    unavailable: { ac_2: "No browser environment configured" },
  });
  expect(evidence).toContainEqual(expect.objectContaining({ id: "ac_2", status: "not_run" }));
});
```

- [x] **Step 3: 运行测试确认失败**

Run: `npm test -- server/security/command.test.ts server/verification/verifier.test.ts`
Expected: FAIL，模块不存在。

- [x] **Step 4: 实现命令执行器和验收器**

- 使用 `spawn` 或 `execFile`，`shell: false`。
- 设置超时、最大输出和 kill process group。
- 输出脱敏至少覆盖 `token`、`secret`、`password`、`authorization`、`cookie`。
- 每条证据绑定 `goalId`、`runId`、`observedSha`。
- objective gate 使用确认规格中的 argv。
- 独立审查使用新的后台 Agent，不复用实施 Agent。
- 审查输出解析为 `PASS`／`FAIL`／`BLOCKED`，无法解析时视为失败。
- `Not run` 必须带原因。

- [x] **Step 5: 运行测试和类型检查**

Run: `npm test -- server/security/command.test.ts server/verification/verifier.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 6: 提交检查点**

```bash
git add server/security/command.ts server/security/command.test.ts server/verification
git commit -m "feat: add verification and evidence capture"
```

仅在用户授权 commit 时执行。

---

### Task 9: 实现 Git 交付和固定 SHA 合并

**Files:**
- Create: `server/delivery/git.ts`
- Create: `server/delivery/git.test.ts`
- Create: `server/delivery/github.ts`
- Create: `server/delivery/github.test.ts`

**Interfaces:**
- Consumes: `WorkflowRun`、`EvidenceRecord`、`ProjectConfig`。
- Produces:
  - `GitDelivery` 类。
  - `prepareBranch(run: WorkflowRun): Promise<{ branch: string; headSha: string }>`。
  - `push(run: WorkflowRun): Promise<{ headSha: string }>`。
  - `GitHubDelivery` 类。
  - `createPr(input: CreatePrInput): Promise<{ number: number; url: string; headSha: string }>`。
  - `waitForChecks(input: { project: ProjectConfig; prNumber: number; headSha: string }): Promise<{ passed: boolean; checks: Array<{ name: string; status: string }> }>`。
  - `merge(input: MergeInput): Promise<{ mergedSha: string; mergedAt: string }>`。
  - `CreatePrInput = { project: ProjectConfig; goal: GoalRecord; run: WorkflowRun; evidence: EvidenceRecord[]; branch: string; headSha: string }`。
  - `MergeInput = { project: ProjectConfig; prNumber: number; reviewedSha: string; remoteHeadSha: string }`。

- [x] **Step 1: 写 Git 失败测试**

```ts
it("refuses to prepare a branch with changes outside allowed paths", async () => {
  await expect(git.prepareBranch(runWithChanges(["src/ok.ts", ".env"]))).rejects.toThrow(/boundary/i);
});

it("reads the exact head sha after push", async () => {
  const result = await git.push(run);
  expect(result.headSha).toMatch(/^[a-f0-9]{40}$/);
});
```

- [x] **Step 2: 写 GitHub 失败测试**

```ts
it("refuses to merge when the reviewed head changed", async () => {
  await expect(github.merge({
    project,
    prNumber: 42,
    reviewedSha: "a".repeat(40),
    remoteHeadSha: "b".repeat(40),
  })).rejects.toThrow(/head changed/i);
});

it("passes the exact reviewed sha to gh merge", async () => {
  await github.merge({
    project,
    prNumber: 42,
    reviewedSha: "a".repeat(40),
    remoteHeadSha: "a".repeat(40),
  });
  expect(gh).toHaveBeenCalledWith(["pr", "merge", "42", "--match-head-commit", "a".repeat(40), "--squash"]);
});
```

- [x] **Step 3: 运行测试确认失败**

Run: `npm test -- server/delivery`
Expected: FAIL，交付模块不存在。

- [x] **Step 4: 实现交付器**

- 所有 Git 命令使用 argv，不拼接 shell。
- `prepareBranch` 检查 diff 路径边界，生成包含验收和 `Not run` 的 commit message。
- `push` 后读取远端分支 SHA。
- PR body 包含目标、规格哈希、验收表、风险和证据链接。
- 创建 PR 后等待必需检查；失败或超时返回 `CHECKS_FAILED`，不进入合并。
- 合并前查询 PR head SHA；不一致返回 `HEAD_CHANGED`。
- `gh pr merge` 使用 `--match-head-commit <reviewedSha>`。
- 合并后查询 PR 和主线，确认 `mergedSha`。
- 合并确认后归档临时 Paseo workspace，保留 PR、证据和运行记录；归档失败只记录，不回滚合并。
- 外部副作用状态先写 `pending`，确认后写 `confirmed`。

- [x] **Step 5: 运行测试和类型检查**

Run: `npm test -- server/delivery && npm run typecheck`
Expected: PASS。

- [x] **Step 6: 提交检查点**

```bash
git add server/delivery
git commit -m "feat: add git and fixed-sha pr delivery"
```

仅在用户授权 commit 时执行。

---

### Task 10: 实现风险策略和自动合并闸门

**Files:**
- Create: `server/security/policy.ts`
- Create: `server/security/policy.test.ts`
- Modify: `server/delivery/github.ts`

**Interfaces:**
- Consumes: `ProjectConfig`、`GoalRecord`、`EvidenceRecord[]`、`MergeCandidate`。
- Produces:
  - `classifyRisk(goal: GoalRecord, changedPaths: string[]): RiskAssessment`。
  - `evaluateMerge(input: MergeGateInput): MergeDecision`。
  - `MergeGateInput = { project: ProjectConfig; goal: GoalRecord; changedPaths: string[]; evidence: EvidenceRecord[]; reviewedSha: string; remoteHeadSha: string; vetoWindowEnded: boolean; humanStopped: boolean }`。
  - `MergeDecision = { allowed: true; reason: string } | { allowed: false; reason: string; requiresHuman: boolean }`。

- [x] **Step 1: 写策略失败测试**

```ts
it("blocks authentication changes", () => {
  expect(classifyRisk(goal, ["src/auth/login.ts"]).level).toBe("high");
});

it("blocks merge when a required check is not_run", () => {
  const decision = evaluateMerge({
    project: autoLowRiskProject,
    goal: confirmedGoal,
    changedPaths: ["src/export.ts"],
    evidence: [{ id: "ac_1", status: "not_run", required: true }],
    reviewedSha: "a".repeat(40),
    remoteHeadSha: "a".repeat(40),
    vetoWindowEnded: true,
  });
  expect(decision).toMatchObject({ allowed: false, requiresHuman: false });
});

it("allows low-risk merge only after the veto window", () => {
  const base = validMergeInput();
  expect(evaluateMerge({ ...base, vetoWindowEnded: false }).allowed).toBe(false);
  expect(evaluateMerge(base).allowed).toBe(true);
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/security/policy.test.ts`
Expected: FAIL，策略不存在。

- [x] **Step 3: 实现风险策略**

- 路径规则覆盖 `auth`、`permission`、`payment`、`migration`、`production`、`.env`、密钥文件。
- 目标规格中的 `manualApprovalTriggers` 优先于路径规则。
- `observe` 模式永远不创建代码改动；`propose` 不自动合并。
- 合并闸门检查：模式、风险、确认状态、必需证据、审查结果、HEAD、否决窗口和人工停止。
- PR 创建后写入 `mergeReadyAt = now + vetoWindow`，由 scheduler 在到期后重新调用闸门；窗口为 0 时可立即评估。
- 将决定写入审计事件。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/security/policy.test.ts server/delivery && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

```bash
git add server/security/policy.ts server/security/policy.test.ts server/delivery/github.ts
git commit -m "feat: add risk policy and merge gates"
```

仅在用户授权 commit 时执行。

---

### Task 11: 实现 RSI 子目标和 1 小时冷却

**Files:**
- Create: `server/rsi.ts`
- Create: `server/rsi.test.ts`
- Modify: `server/scheduler.ts`

**Interfaces:**
- Consumes: `StateStore`、`GoalService`、`ProjectConfig`、合并事件。
- Produces:
  - `new RsiController({ store, goals, scanner, now })`，其中 `scanner(project, since): Promise<RsiCandidate[]>`。
  - `onMerged(goalId: string, mergedAt: string): Promise<void>`。
  - `scanIfDue(project: ProjectConfig, now: string): Promise<RsiScanResult>`。
  - `RsiScanResult = { status: "scheduled"; goalId: string } | { status: "no-action"; nextScanAt: string } | { status: "cooling-down"; nextScanAt: string } | { status: "backoff"; nextScanAt: string }`。

- [x] **Step 1: 写 RSI 失败测试**

```ts
it("schedules the next scan one hour after merge", async () => {
  const result = await rsi.scanIfDue(project, "2026-12-01T01:59:59.000Z");
  expect(result).toMatchObject({ status: "cooling-down", nextScanAt: "2026-12-01T02:00:00.000Z" });
});

it("starts a scan one hour after merge", async () => {
  const result = await rsi.scanIfDue(project, "2026-12-01T02:00:00.000Z");
  expect(result.status).toBe("scheduled");
});

it("does not create a goal when no improvement is supported by evidence", async () => {
  scanner.mockResolvedValue([]);
  const result = await rsi.scanIfDue(project, "2026-12-01T02:00:00.000Z");
  expect(result).toMatchObject({ status: "no-action", nextScanAt: "2026-12-01T03:00:00.000Z" });
});

it("backs off after a failed scan", async () => {
  scanner.mockRejectedValue(new Error("provider unavailable"));
  const result = await rsi.scanIfDue(project, "2026-12-01T02:00:00.000Z");
  expect(result).toMatchObject({ status: "backoff", nextScanAt: "2026-12-01T03:00:00.000Z" });
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/rsi.test.ts`
Expected: FAIL，RSI 控制器不存在。

- [x] **Step 3: 实现 RSI 控制器**

- 合并事件写入 `rsi-state`，包含 `lastMergedAt`、`nextScanAt`、`lastStatus`。
- 扫描读取合并以来的 commit、issue、失败测试和用户纠正。
- 每个候选必须有证据；一次只创建一个子目标。
- 无候选写 `no-action`，下次扫描为当前时间 +1h。
- 失败写退避状态，不使用紧密循环。
- 暂停项目时不启动，但保留时间戳。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/rsi.test.ts server/scheduler.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

```bash
git add server/rsi.ts server/rsi.test.ts server/scheduler.ts
git commit -m "feat: add rsi cooldown loop"
```

仅在用户授权 commit 时执行。

---

### Task 12: 实现 LESSONS 归并和夜间任务

**Files:**
- Create: `server/learning/lessons.ts`
- Create: `server/learning/lessons.test.ts`
- Create: `server/learning/nightly.ts`
- Create: `server/learning/nightly.test.ts`
- Create: `server/prompts/nightly.md`

**Interfaces:**
- Consumes: `StateStore`、`StoredEvent`、`EvidenceRecord`、项目时区。
- Produces:
  - `mergeLesson(existing: LessonRecord | null, candidate: LessonCandidate, date: string): LessonRecord`。
  - `shouldPromote(lesson: LessonRecord): boolean`。
  - `NightlyRunner.run(project: ProjectConfig, date: string): Promise<NightlyReport>`。
  - `localDateKey(instant: string, timezone: string): string`。
  - `NightlyReport = { id: string; projectId: string; dateKey: string; summary: string; dream: string; lessons: LessonRecord[]; doneRight: string[]; promotionGoalIds: string[] }`。

- [x] **Step 1: 写教训失败测试**

```ts
it("counts distinct dates only", () => {
  let lesson = mergeLesson(null, candidate, "2026-12-01");
  lesson = mergeLesson(lesson, candidate, "2026-12-01");
  lesson = mergeLesson(lesson, candidate, "2026-12-02");
  expect(lesson.seenDates).toEqual(["2026-12-01", "2026-12-02"]);
  expect(shouldPromote(lesson)).toBe(false);
});

it("promotes after three distinct dates", () => {
  let lesson = mergeLesson(null, candidate, "2026-12-01");
  lesson = mergeLesson(lesson, candidate, "2026-12-02");
  lesson = mergeLesson(lesson, candidate, "2026-12-03");
  expect(shouldPromote(lesson)).toBe(true);
});
```

- [x] **Step 2: 写夜间任务失败测试**

```ts
it("is idempotent for the same local date", async () => {
  const first = await nightly.run(project, "2026-12-01");
  const second = await nightly.run(project, "2026-12-01");
  expect(second).toEqual(first);
});

it("uses the configured timezone to derive the date key", () => {
  expect(localDateKey("2026-12-01T18:00:00.000Z", "Asia/Shanghai")).toBe("2026-12-02");
});
```

- [x] **Step 3: 运行测试确认失败**

Run: `npm test -- server/learning`
Expected: FAIL，学习模块不存在。

- [x] **Step 4: 实现学习模块**

- 教训按规范化规则文本归并。
- `seenDates` 去重并排序。
- `shouldPromote` 要求至少 3 个不同日期。
- 夜审读取当天事件、commit、PR、证据和用户纠正。
- 生成日报、梦境总结、Lesson 候选和 `Done right`。
- 达到阈值时创建规则升级子目标并进入正常 PR 流程，不直接修改 `code-standards.md`。
- 同日重复运行返回已有报告。
- 03:00 触发由调度器根据项目时区计算；跨夏令时使用 IANA 时区库或 Node 支持的时区 API，不使用固定 UTC 偏移。

- [x] **Step 5: 运行测试和类型检查**

Run: `npm test -- server/learning && npm run typecheck`
Expected: PASS。

- [x] **Step 6: 提交检查点**

```bash
git add server/learning server/prompts/nightly.md
git commit -m "feat: add nightly learning and lesson promotion"
```

仅在用户授权 commit 时执行。

---

### Task 13: 实现目标创建、澄清和确认 UI

**Files:**
- Create: `client/goal-composer.tsx`
- Create: `client/goal-detail.tsx`
- Modify: `client/screen.tsx`
- Modify: `client/sidebar-item.tsx`
- Modify: `shared/rpc.ts`

**Interfaces:**
- Consumes: Task 4 的 RPC 和快照数据。
- Produces:
  - `GoalComposer` 组件，接收 `{ projectId, onGoalChanged }`。
  - `GoalDetail` 组件，接收 `{ goalId }`。
  - 使用 TanStack Query mutation 调用 RPC。

- [x] **Step 1: 写 UI 行为测试**

使用 React Native 组件测试需要宿主支持；首版以类型检查和 Paseo 实机验收为主。先添加纯展示 helper 测试 `client/goal-view.test.ts`：

```ts
it("shows confirmation controls only for awaiting-confirmation", () => {
  expect(canConfirm({ status: "awaiting-confirmation" })).toBe(true);
  expect(canConfirm({ status: "running" })).toBe(false);
});

it("shows not_run evidence explicitly", () => {
  expect(formatEvidenceStatus("not_run")).toBe("Not run");
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- client/goal-view.test.ts`
Expected: FAIL，helper 不存在。

- [x] **Step 3: 实现 UI**

- 创建目标表单包含原始输入和项目选择。
- 澄清页显示 Agent 问题、用户回答、复述、假设和验收标准。
- `awaiting-confirmation` 显示 `Confirm`、`Request changes`、`Reject`。
- `blocked` 显示阻塞原因和风险审批操作。
- 所有按钮使用 Pressable，所有文本使用 theme 颜色。
- 查询失败显示错误和重试。
- 侧栏等待数量包含目标和风险审批。

- [x] **Step 4: 运行测试、类型检查和平台审计**

Run: `npm test -- client/goal-view.test.ts && npm run typecheck`
Run: `rg -n "document\\.|window\\.|localStorage|navigator\\.|<[a-z]+[ >]|className=|onClick=" client/`
Expected: 测试和类型检查 PASS；审计无输出。

- [x] **Step 5: 提交检查点**

```bash
git add client shared/rpc.ts
git commit -m "feat: add goal clarification and approval UI"
```

仅在用户授权 commit 时执行。

---

### Task 14: 实现执行、验收、学习和设置 UI

**Files:**
- Create: `client/evidence-view.tsx`
- Create: `client/learning-view.tsx`
- Create: `client/settings-screen.tsx`
- Modify: `client/screen.tsx`
- Modify: `index.client.tsx`
- Modify: `shared/settings.ts`
- Modify: `index.server.ts`

**Interfaces:**
- Consumes: 扩展后的 `GoalSnapshot` 和 `stateSettings`。
- Produces:
  - 快照包含 `runs`、`evidence`、`lessons`、`nightlyReports`、`approvals`、`rsiState` 和 `metrics`。
  - `metrics` 至少包含 `builds`、`merges`、`proposals`、`failedRuns`、`averageMergeDurationMs`、`notRunChecks` 和可选的 `costUsd`。
  - 设置页保存项目路径、提供方、夜间时间、时区、自动化模式、否决窗口和合并方式。

- [x] **Step 1: 写快照失败测试**

```ts
it("keeps not_run evidence visible in the snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "goal-snapshot-"));
  await mkdir(join(root, "evidence"), { recursive: true });
  await writeFile(join(root, "evidence", "ac_1.json"), JSON.stringify({
    id: "ac_1", goalId: "goal_1", runId: "run_1", status: "not_run", reason: "No browser",
  }));
  const snapshot = await readSnapshot({ stateDir: root });
  expect(snapshot.evidence[0]).toMatchObject({ status: "not_run", reason: "No browser" });
});

it("shows RSI cooldown from persisted timestamps", async () => {
  const root = await mkdtemp(join(tmpdir(), "goal-snapshot-"));
  await mkdir(join(root, "rsi"), { recursive: true });
  await writeFile(join(root, "rsi", "project_1.json"), JSON.stringify({
    projectId: "project_1", lastMergedAt: "2026-12-01T00:00:00.000Z", nextScanAt: "2026-12-01T01:00:00.000Z",
  }));
  const snapshot = await readSnapshot({ stateDir: root });
  expect(snapshot.rsiState.nextScanAt).toBe("2026-12-01T01:00:00.000Z");
});

it("derives operational metrics without inventing cost data", async () => {
  const root = await mkdtemp(join(tmpdir(), "goal-snapshot-"));
  await mkdir(join(root, "evidence"), { recursive: true });
  await writeFile(join(root, "evidence", "ac_1.json"), JSON.stringify({
    id: "ac_1", goalId: "goal_1", runId: "run_1", status: "not_run", required: true, reason: "No browser",
  }));
  const snapshot = await readSnapshot({ stateDir: root });
  expect(snapshot.metrics.notRunChecks).toBe(1);
  expect(snapshot.metrics.costUsd).toBeUndefined();
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/snapshot.test.ts`
Expected: FAIL，新快照字段不存在。

- [x] **Step 3: 扩展快照和设置**

- 扩展 `shared/snapshot.ts` 的 Zod schema。
- `server/snapshot.ts` 读取新状态目录，同时保留旧格式兼容。
- 设置 schema 使用默认值，避免旧设置失效。
- 设置保存使用 revision，冲突时保留用户草稿。

- [x] **Step 4: 实现 UI**

- 总览显示当前目标、RSI 冷却、失败、待审批和夜审时间。
- 执行页显示 worktree、Agent、当前步骤和 HEAD。
- 验收页用明确颜色区分 passed、failed、not_run。
- 学习页显示 RSI 历史、夜间报告、LESSONS 和升级提案。
- 设置页注册为 Paseo 插件设置页。
- 手机和窄窗口使用单列布局。

- [x] **Step 5: 运行测试、类型检查和平台审计**

Run: `npm test -- server/snapshot.test.ts client/goal-view.test.ts && npm run typecheck`
Run: `rg -n "document\\.|window\\.|localStorage|navigator\\.|<[a-z]+[ >]|className=|onClick=" client/`
Expected: PASS；审计无输出。

- [x] **Step 6: 提交检查点**

```bash
git add client shared/snapshot.ts shared/settings.ts server/snapshot.ts index.client.tsx index.server.ts
git commit -m "feat: add execution evidence and learning console"
```

仅在用户授权 commit 时执行。

---

### Task 15: 实现故障恢复和副作用对账

**Files:**
- Create: `server/recovery.ts`
- Create: `server/recovery.test.ts`
- Modify: `server/scheduler.ts`
- Modify: `server/delivery/git.ts`
- Modify: `server/delivery/github.ts`

**Interfaces:**
- Consumes: `StateStore`、`ExecutionClaim`、Git／GitHub delivery。
- Produces:
  - `recoverState(input: RecoveryInput): Promise<RecoveryReport>`。
  - `RecoveryInput = { store: StateStore; git: GitDelivery; github: GitHubDelivery; now: () => string }`。
  - `RecoveryReport = { recoveredLeases: number; reconciledEffects: number; blockedGoals: string[] }`。

- [x] **Step 1: 写恢复失败测试**

```ts
it("reconciles a push that succeeded before the crash", async () => {
  await store.write("effects", "effect_1", {
    id: "effect_1",
    goalId: "goal_1",
    kind: "push",
    status: "unknown",
    branch: "goal/goal_1",
  });
  fakeRemoteHead.mockResolvedValue("a".repeat(40));
  const report = await recoverState({ store, git, github, now });
  expect(report.reconciledEffects).toBe(1);
  expect(await store.read("effects", "effect_1")).toMatchObject({ status: "confirmed" });
});

it("blocks a goal when an external effect cannot be reconciled", async () => {
  fakeRemoteHead.mockRejectedValue(new Error("network unavailable"));
  const report = await recoverState({ store, git, github, now });
  expect(report.blockedGoals).toContain("goal_1");
});

it("does not re-run a confirmed merge", async () => {
  await store.write("effects", "effect_1", { id: "effect_1", kind: "merge", status: "confirmed" });
  const report = await recoverState({ store, git, github, now });
  expect(github.merge).not.toHaveBeenCalled();
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/recovery.test.ts`
Expected: FAIL，恢复模块不存在。

- [x] **Step 3: 实现恢复和对账**

- 插件启动时先迁移，再恢复，最后启动 scheduler。
- 过期 lease 标记为 `unknown`，不直接重跑。
- push 对账远端分支 SHA。
- PR 对账分支和 PR 是否存在。
- merge 对账 PR 状态和主线 SHA。
- 无法确认的副作用将目标设为 `blocked`，请求人工处理。
- 已确认副作用永不重放。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/recovery.test.ts server/scheduler.test.ts server/delivery && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

```bash
git add server/recovery.ts server/recovery.test.ts server/scheduler.ts server/delivery
git commit -m "feat: add crash recovery and effect reconciliation"
```

仅在用户授权 commit 时执行。

---

### Task 16: 完成文档、插件验收和 dogfood 入口

**Files:**
- Modify: `README.md`
- Modify: `OVERVIEW.md`
- Modify: `paseo-plugin.json`
- Create: `docs/goal-agent-operations.md`
- Create: `scripts/dogfood-goal.md`
- Modify: `package.json`

**Interfaces:**
- Consumes: 前 15 个任务。
- Produces:
  - `npm run verify` 脚本，依次运行测试和类型检查。
  - 操作手册和 dogfood 目标模板。
  - 与实际使用 API 匹配的 Paseo 最低版本。

- [x] **Step 1: 添加验证脚本**

```json
"scripts": {
  "typecheck": "tsc --noEmit",
  "test": "vitest run",
  "verify": "npm test && npm run typecheck"
}
```

- [x] **Step 2: 写操作文档**

`docs/goal-agent-operations.md` 必须包含：

- 插件是受信任、非沙箱代码的说明。
- 状态目录、项目路径和提供方配置。
- 三种自动化模式。
- 高风险清单。
- 目标确认和风险审批操作。
- RSI 冷却和夜间任务语义。
- 故障恢复和 `blocked` 处理。
- 日志位置和脱敏规则。

- [x] **Step 3: 写 dogfood 模板**

`scripts/dogfood-goal.md` 包含一个低风险目标模板：

```text
为 goal-agent-plugin 的状态存储增加一组回归测试。
只允许修改 server/state/ 和对应测试文件。
验收：npm run verify 通过；损坏 JSON 测试证明不会静默丢状态。
不得修改产品行为、依赖或 CI。
```

- [x] **Step 4: 运行完整验证**

Run: `npm run verify`
Expected: 所有测试 PASS，类型检查 PASS。

- [ ] **Step 5: 执行 Paseo 插件验收 — Not run（当前环境没有 `paseo` CLI）**

Run:

```bash
paseo plugin ls goal-agent
paseo plugin reload goal-agent
paseo plugin ls goal-agent
paseo plugin logs goal-agent
```

Expected: 状态为 `running`，无加载错误。若当前环境未安装插件，记录为 `Not run`，不得声称已完成插件验收。

- [x] **Step 6: 提交检查点**

```bash
git add README.md OVERVIEW.md paseo-plugin.json docs/goal-agent-operations.md scripts/dogfood-goal.md package.json
git commit -m "docs: add goal agent operations and dogfood guide"
```

仅在用户授权 commit 时执行。

---

## 实施顺序与依赖

```text
Task 1
  → Task 2
  → Task 3
  → Task 4
  → Task 5
  → Task 6
  → Task 7
  → Task 8
  → Task 9
  → Task 10
  → Task 11
  → Task 12
  → Task 13
  → Task 14
  → Task 15
  → Task 16
```

Task 13 和 Task 14 可以在 Task 12 后并行准备，但共享 `shared/rpc.ts` 和 `shared/snapshot.ts`，必须由主 Agent 合并冲突后复验。

## 完成定义

- `npm run verify` 通过。
- 未确认目标不能启动实施。
- 验收失败、权限等待、stale HEAD 和高风险改动都能阻断流程。
- RSI 合并后 1 小时冷却在重启后保持。
- 夜间任务同日幂等，教训按不同日期累计。
- 外部副作用重启后可对账，不重复执行。
- 控制台在桌面宽屏、窄屏和深色主题下可操作。
- `README.md`、`OVERVIEW.md` 和操作手册与真实行为一致。
- 没运行的 Paseo 实机验收明确列为 `Not run`。

## 执行记录（2026-12-01）

- `npm run verify`：PASS，17 个测试文件、80 个测试，TypeScript 类型检查 PASS。
- `npm audit --audit-level=low`：PASS，0 vulnerabilities。
- `git diff --check`：PASS。
- 客户端 DOM API 审计：PASS（排除 TypeScript 泛型造成的假阳性后无输出）。
- Paseo 插件安装／重载／日志／真实 UI：**Not run**，当前环境未安装 `paseo` CLI。
- 未创建 commit、push、PR 或合并；所有改动保留在当前工作区，等待用户审批。
- SDK 0.17.6 的 `PluginServerContext` 不直接提供 `paseo`；插件在首个 RPC 或 agent-turn hook
  获取 API 上下文后初始化。安装或重载后需打开一次控制台。
- 操作设置保存在 `stateDir/projects/`；`stateDir` 本身仍通过 Paseo 设置 CLI 修改并重载。
- 为保证证据绑定最终提交，实施 diff 先提交再运行验收；详细证据写入状态库和 PR body。
- 内置夜间生成器只总结真实审计事件并记录正例，不虚构模型结论。
- 独立审查修复：启动门控、崩溃阶段恢复、RSI 澄清与冷却修复、CAS 暂停/取消保护、权限原 Agent
  续跑、SDK 超时继续等待、夜审并发共享、扫描失败退避、旧快照损坏显式报错、活动项目 ID 和
  全新安装设置引导均有回归测试；最终 80/80 测试通过。

