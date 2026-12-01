# 项目级 RSI 与 Agent 记忆实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 将现有合并后 RSI 循环升级为持续项目分析、前置去重机会清单、受控低风险自动实施，以及项目/全局分层记忆与维护体系。

**Architecture:** 在现有 Paseo 插件内增加只读分析引擎、机会状态机、自动实施策略和记忆存储。Paseo host settings 保存全局记忆目录和 RSI 策略；项目状态与全局记忆分别使用现有 `StateStore`。调度器持久化增量扫描、每周深度 Review、每周记忆整理和每月技能蒸馏。控制台通过新增 RSI screen 展示报告、backlog、记忆和审批。

**Tech Stack:** TypeScript、Zod 4、Paseo Plugin SDK 0.17.6、TanStack Query、React Native、Vitest、Node.js。

**Spec:** `docs/superpowers/specs/2026-12-01-project-rsi-redesign-design.md`

## Global Constraints

- 分析阶段只读，不修改项目代码。
- 机会创建前前置去重；实施前重新验证基线 SHA、目标 revision 和证据。
- 每轮最多自动实施 1 个低风险机会。
- 新功能、产品方向、安全敏感变更必须人工确认。
- 全局记忆首版仅同一 Paseo Host；至少 2 个项目、3 个不同日期才能晋升。
- 用户永久删除记忆时删除内容、版本、候选、索引和全局副本，审计只保留无内容事件。
- 不自动回答权限请求，不提供任意 shell RPC，不降低验收标准。
- 客户端只能使用 React Native 原语和 Paseo UI。
- 保留当前未提交的 UI/UX 用户工作，不覆盖 `client/screen.tsx`、`client/components.tsx`、`client/theme.ts`、`client/settings-screen.tsx` 或 `unslop/`；通过新增文件和 additive snapshot 字段集成。
- 计划中的 commit 步骤仅在用户明确授权后执行。

## Review Focus

- 半写或损坏的全局记忆 JSON 不能静默丢状态；Task 1 必须覆盖损坏文件保留和显式错误。
- 机会去重必须在创建前发生，不能先创建再删除；Task 3 必须覆盖重复指纹和语义相似。
- 自动实施不能绕过目标确认、路径边界、验收和否决窗口；Task 4 必须覆盖未配置策略、功能机会和高风险路径。
- 全局记忆晋升不能泄露密钥/PII，也不能一次出现就晋升；Task 6 必须覆盖敏感信息、项目数、日期数和冲突。
- 每周/每月维护重启后不能重复执行或重复生成技能；Task 7 必须覆盖持久化日期键和幂等。

---

## 文件结构

### Shared

- `shared/rsi-model.ts`：RSI 报告、机会、策略、记忆、技能提案和维护运行的 Zod schema。
- `shared/settings.ts`：新增全局记忆目录、RSI 策略、深度 Review 周期和维护配置。
- `shared/snapshot.ts`：additive RSI 报告、机会、记忆、技能和策略建议字段。
- `shared/rsi-rpc.ts`：RSI 扫描、机会决策、记忆删除和策略/技能审批 RPC。

### Server

- `server/rsi/analysis.ts`：只读分析引擎、维度提示词、预算和报告生成。
- `server/rsi/opportunities.ts`：机会状态机、前置去重、评分和基线复验。
- `server/rsi/policy.ts`：预先授权边界和自动实施判定。
- `server/rsi/service.ts`：分析、报告、机会和自动实施的编排。
- `server/rsi.ts`：保留冷却状态，接入新的 RSI service。
- `server/memory/store.ts`：项目/全局记忆存储、检索、晋升、冲突和永久删除。
- `server/memory/retrieval.ts`：确定性检索、token 上限和注入格式。
- `server/memory/maintenance.ts`：每周整理、每月技能蒸馏和策略建议。
- `server/memory/skills.ts`：技能候选和 PR 提案。
- `server/rsi-api.ts`：RPC handler 和审计。
- `server/scheduler.ts`：持久化 RSI 维护调度。
- `index.server.ts`：连接设置、分析引擎、记忆存储、调度器和 RPC。

### Client

- `client/rsi-screen.tsx`：独立 RSI 工作区。
- `client/rsi-view.ts`：纯展示 helper 和格式化。
- `client/rsi-view.test.ts`：展示 helper 测试。
- `index.client.tsx`：注册 RSI screen。

### Tests

- `server/rsi/analysis.test.ts`
- `server/rsi/opportunities.test.ts`
- `server/rsi/policy.test.ts`
- `server/rsi/service.test.ts`
- `server/memory/store.test.ts`
- `server/memory/retrieval.test.ts`
- `server/memory/maintenance.test.ts`
- `server/rsi-api.test.ts`
- `server/scheduler-rsi.test.ts`

---

### Task 1: 建立 RSI 与记忆领域模型、设置和存储边界

**Files:**
- Create: `shared/rsi-model.ts`
- Modify: `shared/settings.ts`
- Create: `server/memory/store.ts`
- Create: `server/memory/store.test.ts`

**Interfaces:**
- Produces:
  - `RsiDimension`、`RsiReport`、`RsiOpportunity`、`RsiOpportunityStatus`、`RsiPolicy`、`MemoryRecord`、`MemoryScope`、`SkillProposal`、`PolicySuggestion`、`MaintenanceRun`。
  - `RsiPolicySchema` 默认值：`enabled: false`、`allowedOpportunityTypes: []`、`allowedPaths: []`、`maxRisk: "low"`、`allowLogicFixes: false`、`maxAutoImplementationsPerCycle: 1`、`maxAgentCallsPerScan: 7`、`maxScanDurationMs: 600000`、`requireRegressionTestForLogicFix: true`。
  - `MemoryStore` 构造 `{ projectStore: StateStore; globalStore?: StateStore }`。
  - `memoryStore.listProject(projectId)`、`listGlobal()`、`write(record)`、`purge(record)`、`read(id)`。

- [x] **Step 1: 写存储失败测试**

```ts
it("preserves corrupt global memory and fails loudly", async () => {
  const root = await mkdtemp(join(tmpdir(), "global-memory-"));
  await mkdir(join(root, "memories"));
  await writeFile(join(root, "memories", "bad.json"), "{broken");
  const store = new MemoryStore({ projectStore: new StateStore(root), globalStore: new StateStore(root) });
  await expect(store.listGlobal()).rejects.toMatchObject({ code: "STATE_CORRUPT" });
  expect(await readFile(join(root, "memories", "bad.json"), "utf8")).toBe("{broken");
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/memory/store.test.ts`
Expected: FAIL，模型或 MemoryStore 不存在。

- [x] **Step 3: 实现 schema、设置和 MemoryStore**

- 新增 `globalMemoryDir: z.string().default("")`。
- 新增 `rsiPolicy` 嵌套设置和 `globalMemoryMode: z.enum(["off", "read-only", "propose"]).default("read-only")`。
- 新增 `deepReviewIntervalDays: z.number().int().positive().default(7)`、`weeklyMaintenanceDay: z.number().int().min(0).max(6).default(0)`、`monthlyMaintenanceDay: z.number().int().min(1).max(28).default(1)`。
- `MemoryStore` 使用 `memories` collection；损坏 JSON 由 `StateStore` 抛出 `STATE_CORRUPT`。
- `purge` 删除记录文件并追加无内容审计事件；不保留可恢复副本。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/memory/store.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

仅在用户授权 commit 时执行。

---

### Task 2: 实现只读 RSI 分析引擎和七维报告

**Files:**
- Create: `server/rsi/analysis.ts`
- Create: `server/rsi/analysis.test.ts`
- Create: `server/prompts/rsi-analysis.md`

**Interfaces:**
- Consumes: `RsiReport`、`RsiOpportunity`、`RsiPolicy`。
- Produces:
  - `AnalysisEngine` 类，构造 `{ analyzeDimension: (input: AnalyzeDimensionInput) => Promise<DimensionAnalysis>; now?: () => string }`。
  - `run(input: RunAnalysisInput): Promise<RsiReport>`。
  - `RunAnalysisInput = { project: ProjectConfig; trigger: "incremental" | "weekly" | "daily-security" | "manual"; since?: string; goals: GoalRecord[]; budget?: Partial<RsiPolicy> }`。
  - `DimensionAnalysis = { dimension: RsiDimension; summary: string; opportunities: RsiOpportunity[]; unavailable: string[] }`。

- [x] **Step 1: 写分析失败测试**

```ts
it("always writes a report when no opportunity is found", async () => {
  const engine = new AnalysisEngine({ analyzeDimension: async ({ dimension }) => ({ dimension, summary: "checked", opportunities: [], unavailable: [] }) });
  const report = await engine.run({ project, trigger: "weekly", goals: [] });
  expect(report.status).toBe("complete");
  expect(report.opportunities).toEqual([]);
  expect(report.dimensions).toHaveLength(7);
});

it("marks incomplete when the agent-call budget is exhausted", async () => {
  const engine = new AnalysisEngine({ analyzeDimension: async ({ dimension }) => ({ dimension, summary: "checked", opportunities: [], unavailable: [] }) });
  const report = await engine.run({ project, trigger: "weekly", goals: [], budget: { maxAgentCallsPerScan: 2 } });
  expect(report.status).toBe("incomplete");
  expect(report.unavailable).toContainEqual(expect.stringContaining("budget"));
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/rsi/analysis.test.ts`
Expected: FAIL，AnalysisEngine 不存在。

- [x] **Step 3: 实现分析引擎**

- 固定按七维执行，不修改项目文件。
- 每维调用注入的 `analyzeDimension`；生产实现通过 `runAgentPrompt` 只读分析。
- 预算耗尽时停止后续维度，记录 `incomplete` 和原因。
- 报告包含 trigger、scope、dimensions、opportunities、unavailable、budgetUsed、startedAt、finishedAt、status。
- `no-action` 报告保留扫描范围和排除项。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/rsi/analysis.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

仅在用户授权 commit 时执行。

---

### Task 3: 实现机会状态机、前置去重、评分和基线复验

**Files:**
- Create: `server/rsi/opportunities.ts`
- Create: `server/rsi/opportunities.test.ts`

**Interfaces:**
- Consumes: `StateStore`、`RsiOpportunity`、`GoalRecord`。
- Produces:
  - `OpportunityService` 构造 `{ store, now?, id? }`。
  - `create(input: NewOpportunity): Promise<{ opportunity: RsiOpportunity; duplicateOf?: string }>`。
  - `transition(id: string, event: OpportunityEvent): Promise<RsiOpportunity>`。
  - `revalidate(opportunity: RsiOpportunity, context: { headSha: string; goalRevision?: number }): Promise<RsiOpportunity>`。
  - `score(opportunity: RsiOpportunity): OpportunityScore`。
  - `OpportunityEvent = { type: "triage" } | { type: "propose" } | { type: "approve"; actor: "paseo-client" | "goal-agent"; reason: string } | { type: "reject"; reason: string } | { type: "defer"; reason: string } | { type: "start" } | { type: "verify" } | { type: "merge"; goalId: string } | { type: "duplicate"; canonicalId: string } | { type: "invalidate"; reason: string }`。

- [x] **Step 1: 写机会失败测试**

```ts
it("deduplicates before creating a second opportunity", async () => {
  const first = await service.create(newOpportunity());
  const second = await service.create(newOpportunity());
  expect(second.duplicateOf).toBe(first.opportunity.id);
  expect(await store.list("opportunities")).toHaveLength(1);
});

it("returns a stale opportunity to triage when the baseline changed", async () => {
  const { opportunity } = await service.create(newOpportunity());
  const next = await service.revalidate(opportunity, { headSha: "b".repeat(40) });
  expect(next.status).toBe("triaged");
  expect(next.revalidationRequired).toBe(true);
});

it("rejects direct merge without verification", async () => {
  const { opportunity } = await service.create(newOpportunity());
  await expect(service.transition(opportunity.id, { type: "merge", goalId: "goal_1" })).rejects.toThrow(/verif/i);
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/rsi/opportunities.test.ts`
Expected: FAIL，OpportunityService 不存在。

- [x] **Step 3: 实现机会服务**

- `create` 先计算规范化指纹，再检查同项目已有机会；指纹相同或语义相似度高时返回 `duplicateOf`，不写新记录。
- 评分由固定权重计算，Agent 不直接写最终优先级。
- 状态转换使用允许表，非法转换抛 `DomainError`。
- `revalidate` 比较 `baselineSha` 和 `goalRevision`；变化时回到 `triaged`。
- 所有决策写入 `events`，记录 actor 和原因。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/rsi/opportunities.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

仅在用户授权 commit 时执行。

---

### Task 4: 实现自动实施策略和 RSI service 编排

**Files:**
- Create: `server/rsi/policy.ts`
- Create: `server/rsi/policy.test.ts`
- Create: `server/rsi/service.ts`
- Create: `server/rsi/service.test.ts`
- Modify: `server/rsi.ts`
- Modify: `index.server.ts`

**Interfaces:**
- Consumes: `AnalysisEngine`、`OpportunityService`、`GoalService`、`RsiPolicy`。
- Produces:
  - `evaluateAutoExecution(input: AutoExecutionInput): AutoExecutionDecision`。
  - `ProjectRsiService` 构造 `{ store, goals, analysis, opportunities, policy, now?, onGoalCreated? }`。
  - `scan(project: ProjectConfig, trigger: RsiTrigger, goals: GoalRecord[]): Promise<RsiReport>`。
  - `AutoExecutionInput = { project: ProjectConfig; opportunity: RsiOpportunity; policy: RsiPolicy; headSha: string; budgetRemaining: boolean }`。
  - `AutoExecutionDecision = { allowed: true; reason: string } | { allowed: false; reason: string; requiresHuman: boolean }`。

- [x] **Step 1: 写策略失败测试**

```ts
it("does not auto-implement a feature opportunity", () => {
  expect(evaluateAutoExecution({ project, opportunity: featureOpportunity, policy, headSha, budgetRemaining: true })).toMatchObject({ allowed: false, requiresHuman: true });
});

it("requires an configured pre-authorization policy", () => {
  expect(evaluateAutoExecution({ project, opportunity: lowRiskOpportunity, policy: { ...policy, enabled: false }, headSha, budgetRemaining: true }).allowed).toBe(false);
});

it("blocks forbidden paths and logic fixes without regression tests", () => {
  expect(evaluateAutoExecution({ project, opportunity: { ...lowRiskOpportunity, paths: [".env"] }, policy, headSha, budgetRemaining: true }).allowed).toBe(false);
  expect(evaluateAutoExecution({ project, opportunity: logicOpportunity, policy: { ...policy, allowLogicFixes: false }, headSha, budgetRemaining: true }).allowed).toBe(false);
});
```

- [x] **Step 2: 写 service 失败测试**

```ts
it("persists a report and at most one auto implementation per scan", async () => {
  const report = await service.scan(project, "weekly", []);
  expect(report.status).toBe("complete");
  expect(await store.list("rsi-reports")).toHaveLength(1);
  expect(goals.create).toHaveBeenCalledTimes(1);
});

it("keeps non-auto opportunities in the backlog", async () => {
  await service.scan(project, "weekly", []);
  expect(await store.list("opportunities")).toContainEqual(expect.objectContaining({ status: "proposed" }));
});
```

- [x] **Step 3: 运行测试确认失败**

Run: `npm test -- server/rsi/policy.test.ts server/rsi/service.test.ts`
Expected: FAIL，策略或 service 不存在。

- [x] **Step 4: 实现策略和编排**

- 自动实施检查：策略启用、类型允许、风险、路径、预算、证据、验收、基线复验、每轮数量。
- 功能机会永远 `requiresHuman`。
- `scan` 持久化报告和全部机会，选择最多一个合格机会自动确认并创建目标。
- 自动目标走现有 `clarify`/确认流程的预授权分支，不绕过规格哈希和验收。
- `RsiController` 继续负责冷却和退避状态，内部调用 `ProjectRsiService`。
- 扫描失败写 `backoff`，不能伪装成 `no-action`。

- [x] **Step 5: 运行测试和类型检查**

Run: `npm test -- server/rsi && npm run typecheck`
Expected: PASS。

- [x] **Step 6: 提交检查点**

仅在用户授权 commit 时执行。

---

### Task 5: 实现项目/全局记忆检索和注入

**Files:**
- Create: `server/memory/retrieval.ts`
- Create: `server/memory/retrieval.test.ts`
- Modify: `server/execution/paseo.ts`

**Interfaces:**
- Consumes: `MemoryStore`、`MemoryRecord`、`GoalRecord`。
- Produces:
  - `retrieveMemories(input: RetrievalInput): Promise<RetrievedMemory[]>`。
  - `formatMemoryContext(memories: RetrievedMemory[]): string`。
  - `RetrievalInput = { projectId: string; taskType?: string; paths?: string[]; technologies?: string[]; keywords?: string[]; globalMemoryMode: "off" | "read-only" | "propose"; maxTokens?: number }`。

- [x] **Step 1: 写检索失败测试**

```ts
it("prefers project memory over global memory", async () => {
  const result = await retrieveMemories({ projectId: "p1", globalMemoryMode: "read-only", taskType: "debug", maxTokens: 1000 });
  expect(result[0].record.scope).toBe("project");
});

it("does not inject global memory when disabled", async () => {
  const result = await retrieveMemories({ projectId: "p1", globalMemoryMode: "off", maxTokens: 1000 });
  expect(result.every((item) => item.record.scope === "project")).toBe(true);
});

it("caps injected context and includes provenance", () => {
  const text = formatMemoryContext([{ record: memory, score: 1, reason: "scope" }]);
  expect(text).toContain(memory.id);
  expect(text.length).toBeLessThan(5000);
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/memory/retrieval.test.ts`
Expected: FAIL，检索器不存在。

- [x] **Step 3: 实现检索和注入**

- 项目记忆默认注入；全局记忆按 mode 控制。
- 评分由 scope、taskType、paths、technologies、keywords、confidence、recency 计算。
- 只返回 active/global 记录，排除 deleted/conflicted/deprecated。
- token 上限按字符近似估算，超限截断并保留来源。
- `PaseoExecutor` 在规划和实施 prompt 中加入 `formatMemoryContext` 结果。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/memory/retrieval.test.ts server/execution/paseo.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

仅在用户授权 commit 时执行。

---

### Task 6: 实现全局记忆晋升、冲突、敏感信息检查和永久删除

**Files:**
- Create: `server/memory/promotion.ts`
- Create: `server/memory/promotion.test.ts`
- Modify: `server/memory/store.ts`

**Interfaces:**
- Consumes: `MemoryStore`、`MemoryRecord`。
- Produces:
  - `evaluatePromotion(memory: MemoryRecord): PromotionDecision`。
  - `promoteMemory(input: { store: MemoryStore; memory: MemoryRecord; now: string }): Promise<MemoryRecord>`。
  - `detectSensitiveData(text: string): string[]`。
  - `purgeMemory(input: { store: MemoryStore; memory: MemoryRecord; actor: "paseo-client"; reason: string }): Promise<void>`。
  - `PromotionDecision = { allowed: true; reason: string } | { allowed: false; reason: string }`。

- [x] **Step 1: 写晋升失败测试**

```ts
it("requires two projects and three distinct dates", () => {
  expect(evaluatePromotion(memory({ projects: ["p1"], seenDates: ["2026-12-01", "2026-12-02", "2026-12-03"] })).allowed).toBe(false);
  expect(evaluatePromotion(memory({ projects: ["p1", "p2"], seenDates: ["2026-12-01", "2026-12-02", "2026-12-03"] })).allowed).toBe(true);
});

it("blocks secrets and PII before global promotion", () => {
  expect(detectSensitiveData("token=supersecret user@example.com")).toEqual(expect.arrayContaining(["credential", "email"]));
  expect(evaluatePromotion(memory({ rule: "token=supersecret" })).allowed).toBe(false);
});

it("permanently purges content and keeps only a content-free audit event", async () => {
  await purgeMemory({ store, memory, actor: "paseo-client", reason: "remove" });
  expect(await store.read(memory.id)).toBeNull();
  const events = await store.projectEvents(memory.projectId!);
  expect(events.at(-1)).toMatchObject({ action: "memory.purge", details: {} });
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/memory/promotion.test.ts`
Expected: FAIL，晋升模块不存在。

- [x] **Step 3: 实现晋升和删除**

- 检查项目数、不同日期数、证据和敏感信息。
- 冲突记忆不自动晋升。
- `purgeMemory` 删除项目/全局记录和版本，不写原文到审计。
- 已删除 ID 保留无内容 tombstone 事件，防止后续候选重新引入同一内容。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/memory/promotion.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

仅在用户授权 commit 时执行。

---

### Task 7: 实现每周/每月记忆维护、技能蒸馏和策略建议

**Files:**
- Create: `server/memory/maintenance.ts`
- Create: `server/memory/maintenance.test.ts`
- Create: `server/memory/skills.ts`
- Create: `server/rsi/scheduler.ts`
- Create: `server/scheduler-rsi.test.ts`
- Modify: `server/scheduler.ts`

**Interfaces:**
- Consumes: `MemoryStore`、`RsiPolicy`、`ProjectConfig`。
- Produces:
  - `MaintenanceRunner` 构造 `{ store, memoryStore, now?, id? }`。
  - `runWeekly(project: ProjectConfig, dateKey: string): Promise<MaintenanceRun>`。
  - `runMonthly(project: ProjectConfig, dateKey: string): Promise<MaintenanceRun>`。
  - `createSkillProposal(input: { memory: MemoryRecord; project: ProjectConfig }): Promise<SkillProposal>`。
  - `RsiMaintenanceScheduler.tick(project: ProjectConfig, now: string): Promise<void>`。

- [x] **Step 1: 写维护失败测试**

```ts
it("is idempotent for the same week and month", async () => {
  const first = await runner.runWeekly(project, "2026-W49");
  expect(await runner.runWeekly(project, "2026-W49")).toEqual(first);
  const month = await runner.runMonthly(project, "2026-12");
  expect(await runner.runMonthly(project, "2026-12")).toEqual(month);
});

it("creates a skill proposal only for repeated validated procedural memory", async () => {
  const proposal = await createSkillProposal({ memory: skillMemory, project });
  expect(proposal.status).toBe("awaiting-approval");
  expect(proposal.sourceMemoryIds).toContain(skillMemory.id);
});

it("does not auto-purge low-value memory", async () => {
  const run = await runner.runWeekly(project, "2026-W49");
  expect(run.purgedMemoryIds).toEqual([]);
  expect(run.cleanupCandidates.length).toBeGreaterThan(0);
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/memory/maintenance.test.ts server/scheduler-rsi.test.ts`
Expected: FAIL，维护模块不存在。

- [x] **Step 3: 实现维护和调度**

- 每周：规范化归并、过期复审、清理候选、冲突检查；不永久删除。
- 每月：技能蒸馏、规则升级提案、全局记忆质量报告。
- 维护运行使用 `maintenance-runs` 持久化日期键，重启幂等。
- 技能提案状态 `awaiting-approval`，批准前不安装。
- 策略建议基于指标生成，状态 `proposed`，批准前不改变运行时。
- `Scheduler` 新增 `maintenance` callback，按项目时区和日期键调用。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/memory/maintenance.test.ts server/scheduler-rsi.test.ts server/scheduler.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

仅在用户授权 commit 时执行。

---

### Task 8: 扩展快照并实现 RSI RPC

**Files:**
- Create: `shared/rsi-rpc.ts`
- Create: `server/rsi-api.ts`
- Create: `server/rsi-api.test.ts`
- Modify: `shared/snapshot.ts`
- Modify: `server/snapshot.ts`
- Modify: `index.server.ts`

**Interfaces:**
- Produces:
  - RPC：`rsi.scan-now`、`rsi.opportunity.decision`、`rsi.memory.purge`、`rsi.skill.approve`、`rsi.policy-suggestion.decision`。
  - `registerRsiApi(server, services)`。
  - 快照新增 `rsiReports`、`opportunities`、`projectMemories`、`globalMemories`、`skillProposals`、`policySuggestions`、`maintenanceRuns`、`rsiPolicy`。

- [x] **Step 1: 写 RPC 失败测试**

```ts
it("requires a reason for opportunity rejection", async () => {
  await expect(handler({ opportunityId: "o1", decision: "reject", reason: "" })).rejects.toThrow(/reason/i);
});

it("records manual decisions as paseo-client", async () => {
  await handler({ opportunityId: "o1", decision: "approve", reason: "aligned" });
  expect(events.at(-1)).toMatchObject({ actor: "paseo-client", action: "rsi.opportunity.decision" });
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- server/rsi-api.test.ts`
Expected: FAIL，RPC 不存在。

- [x] **Step 3: 实现 RPC 和快照**

- 所有写 RPC 使用 Zod 校验和审计。
- 快照读取项目记忆；全局记忆仅在配置目录存在时读取。
- 记忆删除调用永久清除，不返回原文。
- `rsi.scan-now` 只触发分析，不绕过预算和冷却。
- 设置页沿用现有 revision 机制保存 RSI policy。

- [x] **Step 4: 运行测试和类型检查**

Run: `npm test -- server/rsi-api.test.ts server/snapshot.test.ts && npm run typecheck`
Expected: PASS。

- [x] **Step 5: 提交检查点**

仅在用户授权 commit 时执行。

---

### Task 9: 实现独立 RSI 控制台工作区

**Files:**
- Create: `client/rsi-view.ts`
- Create: `client/rsi-view.test.ts`
- Create: `client/rsi-screen.tsx`
- Modify: `index.client.tsx`

**Interfaces:**
- Consumes: 扩展后的 `GoalSnapshot` 和 `shared/rsi-rpc.ts`。
- Produces:
  - `RsiScreen` 组件。
  - `formatOpportunityStatus`、`canDecideOpportunity`、`formatMemoryScope` helper。

- [x] **Step 1: 写展示 helper 失败测试**

```ts
it("shows duplicate and not-run states explicitly", () => {
  expect(formatOpportunityStatus("duplicate")).toBe("Duplicate");
  expect(formatOpportunityStatus("invalid")).toBe("Invalid");
});

it("only allows decisions on proposed or deferred opportunities", () => {
  expect(canDecideOpportunity("proposed")).toBe(true);
  expect(canDecideOpportunity("merged")).toBe(false);
});
```

- [x] **Step 2: 运行测试确认失败**

Run: `npm test -- client/rsi-view.test.ts`
Expected: FAIL，helper 不存在。

- [x] **Step 3: 实现 RSI screen**

- 报告列表：trigger、status、维度、预算、`no-action`/`incomplete` 原因。
- backlog：评分、证据、关联目标、状态、审批操作。
- 项目/全局记忆：scope、confidence、使用次数、冲突、永久删除。
- 技能提案和策略建议：批准/拒绝。
- 使用 React Native 原语、Paseo UI 和 theme 颜色。
- 注册为独立 screen，不修改用户正在编辑的 `client/screen.tsx`。

- [x] **Step 4: 运行测试、类型检查和平台审计**

Run: `npm test -- client/rsi-view.test.ts && npm run typecheck`
Run: `rg -n "document\.|window\.|localStorage|navigator\.|className=|onClick=|<(div|span|button|input|a|p|section|html|body)([ >])" client/`
Expected: PASS；审计无输出。

- [x] **Step 5: 提交检查点**

仅在用户授权 commit 时执行。

---

### Task 10: 更新文档并完成完整验收

**Files:**
- Modify: `README.md`
- Modify: `OVERVIEW.md`
- Modify: `docs/goal-agent-operations.md`
- Create: `docs/rsi-memory-operations.md`

**Interfaces:**
- Consumes: 前 9 个任务。
- Produces: 与真实行为一致的 RSI/记忆操作文档和完整验证结果。

- [x] **Step 1: 更新操作文档**

文档必须包含：RSI 两种节奏、七维 Review、机会状态机、前置去重、自动实施边界、项目/全局记忆、晋升阈值、冲突处理、永久删除、每周/每月维护、技能审批和策略调整审批。

- [x] **Step 2: 运行完整验证**

Run: `npm run verify && npm audit --audit-level=low && git diff --check`
Expected: 所有测试 PASS，类型检查 PASS，0 漏洞，diff 检查 PASS。

- [ ] **Step 3: 执行 Paseo 插件验收 — Not run（当前环境没有 `paseo` CLI）**

Run: `paseo plugin ls goal-agent`、`paseo plugin reload goal-agent`、`paseo plugin logs goal-agent`
Expected: `running`，无加载错误。若环境没有 Paseo CLI，记录 `Not run`。

- [x] **Step 4: 提交检查点**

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
```

Task 5 和 Task 6 共享 MemoryStore，但可以在 Task 4 后并行准备；Task 8 依赖所有服务端接口，Task 9 依赖 Task 8。

## 完成定义

- `npm run verify` 通过。
- RSI 每轮生成报告，`no-action` 和 `incomplete` 都可审计。
- 机会创建前去重，实施前复验基线。
- 低风险自动实施不绕过确认、验收、审查和否决窗口。
- 项目/全局记忆分层，全局晋升满足 2 项目/3 日期且通过敏感信息检查。
- 用户可永久删除记忆，审计不保留原文。
- 每周/每月维护幂等，技能和策略调整必须人工批准。
- RSI 控制台可操作，且不覆盖用户现有 UI 工作。
- 未运行的 Paseo 实机验收明确记录 `Not run`。

## 执行记录（2026-12-01）

- `npm run verify`：PASS，30 个测试文件、130 个测试，TypeScript 类型检查 PASS。
- 新增 RSI 报告、机会状态机、前置去重、评分、基线复验、自动实施策略、项目/全局记忆、晋升、永久删除、
  每周/每月维护、技能提案、RPC 和独立 RSI screen。
- 保留用户正在编辑的 UI/UX 文件，通过新增 `client/rsi-screen.tsx` 和 additive snapshot 字段集成。
- Paseo 插件安装／重载／日志／真实 UI：**Not run**，当前环境未安装 `paseo` CLI。
- 未创建 commit 或 push；改动保留在工作区。
- 独立审查修复：只读快照与原始 checkout 校验、可信命令白名单、propose/中风险阻断、绝对扫描截止、
  全局扫描协调器、运行后记忆摄取、跨副本永久删除、全字段敏感检查与冲突、审批到执行交接、
  机会/报告状态回写、失败报告、维护补跑、检索相关性、审计 actor/reason 和破坏性操作确认。
