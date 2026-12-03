import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { EvidenceRecord, GoalRecord, WorkflowRun } from "../../shared/model";
import type { ProjectConfig } from "../../shared/project";
import { DomainError } from "../errors";
import { runCommand, type CommandOptions, type CommandResult } from "../security/command";
import { StateStore } from "../state/store";
import { workspaceStateKey } from "../workspaces/key";
import { requireBaseCommit, readBaseCommit } from "./base-branch";
import { inspectWorkflowBranches, type WorkflowBranch } from "./workflow-branches";
import { PROJECT_WORKFLOW_FILES, workflowBootstrapIncludesBranches } from "./workflow";

export const WORKFLOW_BRANCH_REVIEW_COLLECTION = "workflow-branch-reviews";
export type WorkflowBranchReview = {
  schemaVersion: 1;
  id: string;
  scope: string;
  repoPath: string;
  goalId: string;
  ownerRunId: string;
  specHash: string;
  before: WorkflowBranch[];
  after: WorkflowBranch[];
  baseline: { branch: string; sha: string };
  initialWorktreeSha: string;
  routingBefore: string | null;
  status: "pending-review" | "reviewed";
  refsInitialized?: boolean;
  reviewed?: { runId: string; headSha: string; evidenceIds: string[] };
};
type ReviewInput = { store: StateStore; workspace: ProjectConfig; goal: GoalRecord; run: WorkflowRun };
type InitializationInput = ReviewInput & { command?: (argv: string[], options?: CommandOptions) => Promise<CommandResult> };

function blocked(reason: string): never {
  throw new DomainError("WORKFLOW_NOT_READY", `Workflow branch initialization review: ${reason}`);
}

function sameRefs(left: WorkflowBranch[], right: WorkflowBranch[]): boolean {
  return left.length === 2 && right.length === 2
    && ["main", "dev"].every(name => left.find(branch => branch.name === name)?.sha === right.find(branch => branch.name === name)?.sha);
}

export async function readWorkflowBranchReview(store: StateStore, scope: string): Promise<WorkflowBranchReview | null> {
  const record = await store.read<WorkflowBranchReview>(WORKFLOW_BRANCH_REVIEW_COLLECTION, workspaceStateKey(scope));
  if (record && (record.schemaVersion !== 1 || record.scope !== scope
    || !["pending-review", "reviewed"].includes(record.status)
    || !record.id || !record.ownerRunId || !record.specHash
    || !Array.isArray(record.before) || !Array.isArray(record.after))) blocked("invalid persisted intent");
  return record;
}

export async function hasPendingWorkflowBranchReview(
  store: StateStore, scope: string, repoPath: string,
): Promise<boolean> {
  const record = await readWorkflowBranchReview(store, scope);
  return Boolean(record && (record.repoPath !== resolve(repoPath) || record.status !== "reviewed"
    || !record.reviewed));
}

async function assertOwner(input: ReviewInput, record: WorkflowBranchReview): Promise<void> {
  const { workspace, goal, run, store } = input;
  if (!workflowBootstrapIncludesBranches(goal) || record.scope !== workspace.scope
    || record.repoPath !== resolve(workspace.repoPath) || record.goalId !== goal.id
    || !goal.specHash || record.specHash !== goal.specHash || run.specHash !== goal.specHash
    || run.goalId !== goal.id || run.ownerWorkspaceId !== workspace.scope
    || (run.baseBranch ?? workspace.baseBranch) !== record.baseline.branch
    || run.baseSha && run.baseSha !== record.initialWorktreeSha) blocked("intent belongs to another Goal, specification, or baseline");
  let ancestor: WorkflowRun | null = run;
  const seen = new Set<string>();
  while (ancestor && !seen.has(ancestor.id)) {
    if (ancestor.goalId !== goal.id || ancestor.specHash !== record.specHash
      || ancestor.ownerWorkspaceId !== workspace.scope) break;
    if (ancestor.id === record.ownerRunId) return;
    seen.add(ancestor.id);
    ancestor = ancestor.retryOfRunId ? await store.read<WorkflowRun>("runs", ancestor.retryOfRunId) : null;
  }
  blocked("another run owns the pending intent");
}

async function baselineRouting(repoPath: string, sha: string, command: NonNullable<InitializationInput["command"]>): Promise<string | null> {
  const path = PROJECT_WORKFLOW_FILES[0];
  const entry = await command(["git", "ls-tree", sha, "--", path], { cwd: repoPath });
  if (entry.exitCode !== 0) blocked("cannot inspect the baseline routing file");
  if (!entry.stdout.trim()) return null;
  if (!/^100(?:644|755) blob [a-f0-9]{40,64}\t/.test(entry.stdout)) blocked("baseline routing file is not a regular file");
  const content = await command(["git", "show", `${sha}:${path}`], { cwd: repoPath, exactStdout: true });
  if (content.exitCode !== 0) blocked("cannot read the baseline routing file");
  return content.stdout;
}

export async function beginWorkflowBranchReview(input: InitializationInput): Promise<WorkflowBranchReview | null> {
  if (!workflowBootstrapIncludesBranches(input.goal)) return null;
  const { store, workspace, goal, run } = input;
  const command = input.command ?? runCommand;
  const previous = await readWorkflowBranchReview(store, workspace.scope);
  if (previous?.status === "pending-review" || previous?.goalId === goal.id) {
    await assertOwner(input, previous);
    const actual = await inspectWorkflowBranches(workspace.repoPath, command);
    if (actual.some(branch => branch.sha !== previous.after.find(expected => expected.name === branch.name)?.sha
      && branch.sha !== previous.before.find(expected => expected.name === branch.name)?.sha)) blocked("refs changed while initialization was interrupted");
    return previous;
  }
  const before = await inspectWorkflowBranches(workspace.repoPath, command);
  if (before.every(branch => branch.sha)) return null;
  const branch = run.baseBranch ?? workspace.baseBranch;
  const sha = await requireBaseCommit(workspace.repoPath, branch, command);
  if (run.baseSha && run.baseSha !== sha) blocked("the frozen baseline changed before initialization");
  const main = before.find(ref => ref.name === "main")!.sha
    ?? await readBaseCommit(workspace.repoPath, "refs/remotes/origin/main", command) ?? sha;
  const dev = before.find(ref => ref.name === "dev")!.sha
    ?? await readBaseCommit(workspace.repoPath, "refs/remotes/origin/dev", command) ?? main;
  const record: WorkflowBranchReview = {
    schemaVersion: 1, id: randomUUID(), scope: workspace.scope, repoPath: resolve(workspace.repoPath),
    goalId: goal.id, ownerRunId: run.id, specHash: goal.specHash ?? "",
    before, after: [{ name: "main", sha: main }, { name: "dev", sha: dev }],
    baseline: { branch, sha }, initialWorktreeSha: sha,
    routingBefore: await baselineRouting(workspace.repoPath, sha, command), status: "pending-review",
  };
  await assertOwner(input, record);
  const saved = await store.compareAndSwap<WorkflowBranchReview>(WORKFLOW_BRANCH_REVIEW_COLLECTION, workspaceStateKey(workspace.scope),
    current => JSON.stringify(current) === JSON.stringify(previous), record);
  if (!saved) blocked("another initializer claimed this project");
  return record;
}

export async function completeWorkflowBranchInitialization(input: InitializationInput): Promise<WorkflowBranchReview | null> {
  if (!workflowBootstrapIncludesBranches(input.goal)) return null;
  const record = await readWorkflowBranchReview(input.store, input.workspace.scope);
  if (!record) return null;
  if (record.status === "reviewed" && record.goalId !== input.goal.id) return null;
  await assertOwner(input, record);
  if (!sameRefs(await inspectWorkflowBranches(input.workspace.repoPath, input.command ?? runCommand), record.after)) {
    blocked("current refs do not match the persisted after snapshot");
  }
  if (record.refsInitialized) return record;
  const updated = { ...record, refsInitialized: true };
  const saved = await input.store.compareAndSwap<WorkflowBranchReview>(WORKFLOW_BRANCH_REVIEW_COLLECTION, workspaceStateKey(record.scope),
    current => JSON.stringify(current) === JSON.stringify(record), updated);
  if (!saved) blocked("initialization intent changed while recording refs");
  return updated;
}

export function workflowBranchReceipt(record: WorkflowBranchReview): string {
  return `\n<!-- goal-agent:branch-initialization:${record.id} -->\n${JSON.stringify({
    before: record.before, after: record.after, baseline: record.baseline, initialWorktreeSha: record.initialWorktreeSha,
  }, null, 2)}\n<!-- /goal-agent:branch-initialization:${record.id} -->\n`;
}

async function receiptRecord(input: ReviewInput): Promise<WorkflowBranchReview | null> {
  if (!workflowBootstrapIncludesBranches(input.goal)) return null;
  const record = await readWorkflowBranchReview(input.store, input.workspace.scope);
  if (!record) blocked("missing persisted pre-ref intent; inspect refs before retrying");
  await assertOwner(input, record);
  if (!record.refsInitialized || input.run.baseSha !== record.initialWorktreeSha
    || record.status !== "reviewed" && !sameRefs(await inspectWorkflowBranches(input.workspace.repoPath), record.after)) blocked("refs or initial worktree SHA do not match the persisted snapshot");
  return record;
}

function assertRouting(content: string, record: WorkflowBranchReview): void {
  if (!content.trim() || content.includes("\0")
    || record.routingBefore !== null && !content.startsWith(record.routingBefore)) blocked("routing file is missing expected existing content");
  const marker = `<!-- goal-agent:branch-initialization:${record.id} -->`;
  if (content.includes(marker) && (content.split(marker).length !== 2 || !content.endsWith(workflowBranchReceipt(record)))) {
    blocked("routing file contains a conflicting or duplicate receipt");
  }
}

export async function appendWorkflowBranchReceipt(input: ReviewInput): Promise<void> {
  if (!workflowBootstrapIncludesBranches(input.goal)) return;
  const existing = await readWorkflowBranchReview(input.store, input.workspace.scope);
  if (existing?.status === "reviewed" && existing.goalId !== input.goal.id) return;
  if (!existing) {
    if ((await inspectWorkflowBranches(input.workspace.repoPath)).every(branch => branch.sha)) return;
    blocked("missing persisted pre-ref intent");
  }
  const record = await receiptRecord(input);
  if (!record || !input.run.worktreePath) blocked("missing execution worktree");
  const directory = await lstat(input.run.worktreePath);
  if (!directory.isDirectory() || directory.isSymbolicLink()) blocked("execution worktree must not be a symlink");
  const path = join(input.run.worktreePath, PROJECT_WORKFLOW_FILES[0]);
  const handle = await open(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => blocked("routing file must exist and must not be a symlink"));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) blocked("routing file must be a regular, unshared file");
    const bytes = await handle.readFile();
    const content = bytes.toString("utf8");
    if (!bytes.equals(Buffer.from(content))) blocked("routing file is not valid UTF-8");
    assertRouting(content, record);
    if (!content.endsWith(workflowBranchReceipt(record))) {
      await handle.writeFile(workflowBranchReceipt(record));
      await handle.sync();
    }
    const current = await lstat(path);
    if (current.isSymbolicLink() || current.ino !== info.ino || current.dev !== info.dev) blocked("routing file changed while appending its receipt");
  } finally {
    await handle.close();
  }
}

export async function markWorkflowBranchReviewed(input: ReviewInput): Promise<void> {
  if (!workflowBootstrapIncludesBranches(input.goal)) return;
  const existing = await readWorkflowBranchReview(input.store, input.workspace.scope);
  if (!existing || existing.status === "reviewed" && existing.goalId !== input.goal.id) return;
  const record = await receiptRecord(input);
  if (!record) return;
  const { run, goal, store } = input;
  const currentGoal = await store.read<GoalRecord>("goals", goal.id);
  const currentRun = await store.read<WorkflowRun>("runs", run.id);
  if (!run.headSha || !run.worktreePath || currentGoal?.status !== "reviewing"
    || currentGoal.archivedAt || currentGoal.deletedAt || currentGoal.specHash !== record.specHash
    || currentRun?.headSha !== run.headSha || currentRun.specHash !== record.specHash) blocked("review binding or active Goal changed");
  const ids = new Set(run.verificationEvidenceIds ?? []);
  const evidence = (await store.list<EvidenceRecord>("evidence")).filter(item => ids.has(item.id));
  if (!goal.spec!.acceptanceCriteria.filter(item => item.kind === "independent_review" && item.required).every(criterion =>
    evidence.some(item => item.goalId === goal.id && item.runId === run.id && item.criterionId === criterion.id
      && item.kind === "review" && item.status === "passed" && item.observedSha === run.headSha))) blocked("independent review evidence is missing");
  const content = await runCommand(["git", "show", `${run.headSha}:${PROJECT_WORKFLOW_FILES[0]}`], { cwd: run.worktreePath, exactStdout: true });
  if (content.exitCode !== 0) blocked("reviewed commit has no routing receipt");
  assertRouting(content.stdout, record);
  if (!content.stdout.endsWith(workflowBranchReceipt(record))) blocked("reviewed commit is missing its exact receipt");
  if (!sameRefs(await inspectWorkflowBranches(input.workspace.repoPath), record.after)) blocked("refs changed during independent review");
  const updated: WorkflowBranchReview = { ...record, status: "reviewed", reviewed: {
    runId: run.id, headSha: run.headSha, evidenceIds: [...ids],
  } };
  const saved = await store.compareAndSwap<WorkflowBranchReview>(WORKFLOW_BRANCH_REVIEW_COLLECTION, workspaceStateKey(record.scope),
    current => JSON.stringify(current) === JSON.stringify(record), updated);
  if (!saved) blocked("intent changed before the reviewed CAS");
}

export async function assertWorkflowBranchReviewComplete(input: ReviewInput): Promise<void> {
  if (!workflowBootstrapIncludesBranches(input.goal)) return;
  const existing = await readWorkflowBranchReview(input.store, input.workspace.scope);
  if (!existing || existing.status === "reviewed" && existing.goalId !== input.goal.id) return;
  const record = await receiptRecord(input);
  if (record?.status !== "reviewed" || record.reviewed?.headSha !== input.run.headSha) blocked("delivery has no completed independent branch review for this HEAD");
}
