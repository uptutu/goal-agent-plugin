import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { join } from "node:path";
import type { GoalRecord, GoalSpec } from "../../shared/model";
import type { ProjectConfig } from "../../shared/project";
import { DomainError } from "../errors";
import { inspectWorkflowBranches, type WorkflowBranch } from "./workflow-branches";
import { WORKFLOW_BRANCH_CONTRACT } from "../prompts/workflow";
import type { StateStore } from "../state/store";
import { hasPendingWorkflowBranchReview, readWorkflowBranchReview } from "./workflow-branch-review";

export const PROJECT_WORKFLOW_FILES = ["AGENTS.md", "LESSONS.md", "docs/code-standards.md"] as const;
export const WORKFLOW_BOOTSTRAP_PATHS = ["AGENTS.md", "CLAUDE.md", "LESSONS.md", "docs/code-standards.md"] as const;

export type ProjectWorkflowFile = { path: string; exists: boolean; readable: boolean };
export type ProjectWorkflowStatus = {
  status: "ready" | "missing" | "incomplete" | "unavailable";
  files: ProjectWorkflowFile[];
  missingPaths: string[];
  branches: WorkflowBranch[];
  missingBranches: string[];
  pendingBranchReview?: boolean;
};

export async function inspectProjectWorkflow(repoPath: string, review?: { store: StateStore; scope: string }): Promise<ProjectWorkflowStatus> {
  const files: ProjectWorkflowFile[] = [];
  for (const path of PROJECT_WORKFLOW_FILES) {
    try {
      if (path.includes("/")) {
        const parent = await lstat(join(repoPath, path.slice(0, path.lastIndexOf("/"))));
        if (!parent.isDirectory() || parent.isSymbolicLink()) {
          files.push({ path, exists: true, readable: false });
          continue;
        }
      }
      const info = await lstat(join(repoPath, path));
      if (!info.isFile() || info.isSymbolicLink()) {
        files.push({ path, exists: true, readable: false });
        continue;
      }
      await access(join(repoPath, path), constants.R_OK);
      files.push({ path, exists: true, readable: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") files.push({ path, exists: false, readable: false });
      else files.push({ path, exists: true, readable: false });
    }
  }
  const missingPaths = files.filter((file) => !file.exists).map((file) => file.path);
  const unreadable = files.filter((file) => file.exists && !file.readable);
  const branches = await inspectWorkflowBranches(repoPath);
  const missingBranches = branches.filter(branch => !branch.sha).map(branch => branch.name);
  const pendingBranchReview = review ? await hasPendingWorkflowBranchReview(review.store, review.scope, repoPath) : false;
  const status = unreadable.length ? "unavailable" : missingPaths.length === 0 && missingBranches.length === 0 && !pendingBranchReview ? "ready" : missingPaths.length === files.length ? "missing" : "incomplete";
  return { status, files, missingPaths, branches, missingBranches, ...(pendingBranchReview ? { pendingBranchReview } : {}) };
}

export function buildWorkflowBootstrapInput(workflow: ProjectWorkflowStatus): string {
  return [
    "Initialize this repository's project-level agent workflow before any feature work.",
    `Current workflow status: ${workflow.status}. Missing files: ${workflow.missingPaths.join(", ") || "none"}.`,
    `Local workflow branches: ${workflow.branches.map(branch => `${branch.name}: ${branch.sha ?? "missing"}`).join(", ")}.`,
    WORKFLOW_BRANCH_CONTRACT,
    "After explicit confirmation of the new branch-and-file specification, the host creates missing local main/dev before creating the execution worktree. Existing local branches are never moved. A missing local branch uses origin's same-name commit when available; main otherwise uses the trusted bound project baseline, and dev otherwise uses main. No checkout, index changes, commits or pushes. Read-only inspection and ordinary Goals never create refs.",
    "Inspect manifests, lockfiles, source layout, existing documentation, test configuration and recent Git history. Derive rules from observed repository facts; never invent commands, architecture, ownership or past lessons.",
    "Create only missing files. Preserve every existing file and its decisions. For an existing AGENTS.md, append only a missing minimal branch convention when consistent with its decisions; never replace or duplicate its content. If existing branch decisions conflict, preserve them and report the conflict for user resolution. Do not reformat or rewrite unrelated content.",
    "Create AGENTS.md as a concise routing table: required reads, subsystem/document map, documentation-with-code rule, risk-based independent review, and explicit authorization for commits, pushes, issues and merges. Read applicable nested AGENTS.md files too.",
    "In AGENTS.md record the actual stable/development/isolation branches, the bound delivery baseline and the observed initial worktree SHA. Creating main/dev does not rebind the delivery baseline of this or existing Goals.",
    "The host deterministically appends a unique branch-initialization receipt to the root routing file before committing, including persisted before/after refs, the frozen delivery baseline and initial worktree SHA. Preserve existing routing content and receipts; do not generate or edit receipts yourself. Local refs remain pending independent review even when no documents were missing.",
    "Create docs/code-standards.md with only evidenced, enforceable rules: scope, path boundaries, failure handling, dependencies, tests, verification evidence, UI/accessibility when applicable, and review gates. Record exact trusted verification commands discovered in the repository and mark unavailable checks Not run.",
    "Create LESSONS.md last with a reviewed-through watermark at the current base HEAD and the current date. Start with empty lessons/observations; do not manufacture incidents or backfill history.",
    "If CLAUDE.md is absent, create it with only @AGENTS.md. If it exists without the import, append only @AGENTS.md and preserve its content.",
    "Use Chinese when existing repository documentation is predominantly Chinese, otherwise English. Keep the files concise and link repeated facts instead of duplicating them.",
    "Do not implement product changes, install dependencies, change CI, or commit. Report the inspected evidence and any files that could not be initialized.",
  ].join("\n");
}

export function workflowBootstrapSpec(version: 1 | 2 = 2): GoalSpec {
  const legacy: GoalSpec = {
    title: "Initialize project agent workflow",
    problem: "The repository has no complete project-level agent workflow, so agents lack shared rules, lessons and verification standards.",
    desiredOutcome: "Missing AGENTS.md, LESSONS.md and docs/code-standards.md are initialized from repository evidence without overwriting existing project decisions.",
    nonGoals: ["Product feature work", "Dependency or CI changes", "Backfilling unverified history"],
    users: [],
    constraints: ["Preserve existing files", "Use only repository evidence", "Do not commit"],
    acceptanceCriteria: [{
      id: "workflow-bootstrap-review",
      description: "An independent reviewer verifies that every missing workflow file exists, existing content is preserved, rules match repository evidence, the LESSONS.md watermark names the base HEAD, and no unrelated files changed.",
      kind: "independent_review", command: [], expectedExitCode: 0, requiredArtifacts: [],
      appliesToPaths: [...WORKFLOW_BOOTSTRAP_PATHS], required: true,
    }],
    allowedPaths: [...WORKFLOW_BOOTSTRAP_PATHS], forbiddenPaths: [], requiredEvidence: [], manualApprovalTriggers: [],
  };
  if (version === 1) return legacy;
  return {
    ...legacy,
    problem: "The repository lacks complete agent workflow documents or local main/dev branches.",
    desiredOutcome: "Initialize missing local main (stable) and dev (development) before the isolated goal/<id> worktree, and missing workflow files from repository evidence. Record the actual branches, initial worktree SHA and delivery baseline in AGENTS.md while preserving existing decisions and Goal baselines.",
    constraints: [
      "Preserve existing files and decisions; only append a missing minimal branch convention to AGENTS.md when consistent with existing decisions, and append the missing CLAUDE.md import",
      "Create only missing local main/dev refs, using origin's same-name commit when available; main otherwise uses the trusted project baseline and dev otherwise uses main",
      "Never move existing branches, change the source working tree/index/HEAD, rebind existing Goals or executions, commit or push",
      "Use only repository evidence",
      "Allow the host to append one unique, idempotent branch-initialization receipt to the root routing file with persisted before/after refs, frozen delivery baseline and actual initial worktree SHA; preserve existing decisions and receipts",
    ],
    acceptanceCriteria: [{
      ...legacy.acceptanceCriteria[0],
      description: `${legacy.acceptanceCriteria[0].description} Verify local main (stable) and dev (development) exist before goal/<id> isolation, existing refs were preserved, AGENTS.md records actual branches and delivery baseline, and only a missing minimal branch convention was appended when consistent with existing decisions. Verify the unique host branch-initialization receipt against persisted before/after refs and the frozen baseline, including refs-only initialization. The recorded initial SHA must match the actual worktree; existing Goal and execution baselines remain unchanged.`,
    }],
  };
}

export function workflowBootstrapIncludesBranches(goal: GoalRecord): boolean {
  return goal.workflowBootstrap === true && JSON.stringify(goal.spec) === JSON.stringify(workflowBootstrapSpec());
}

export function assertWorkflowBootstrapSpec(goal: GoalRecord, spec: GoalSpec): void {
  if (!goal.workflowBootstrap) return;
  if (![workflowBootstrapSpec(), workflowBootstrapSpec(1)].some(canonical => JSON.stringify(spec) === JSON.stringify(canonical))) {
    throw new DomainError("INVALID_SPEC", "Workflow initialization must preserve the canonical scope and independent-review contract");
  }
  const allowed = new Set<string>(WORKFLOW_BOOTSTRAP_PATHS);
  if (!spec.allowedPaths.length || spec.allowedPaths.some((path) => !allowed.has(path))) {
    throw new DomainError("BOUNDARY_VIOLATION", "Workflow initialization may change only AGENTS.md, CLAUDE.md, LESSONS.md and docs/code-standards.md");
  }
  if (!spec.acceptanceCriteria.some((criterion) => criterion.kind === "independent_review" && criterion.required)) {
    throw new DomainError("INVALID_SPEC", "Workflow initialization requires an independent review criterion");
  }
}

export async function requireWorkflowReady(workspace: ProjectConfig, goal: GoalRecord, store?: StateStore): Promise<void> {
  const workflow = await inspectProjectWorkflow(workspace.repoPath, store ? { store, scope: workspace.scope } : undefined);
  if (workflow.status === "ready") return;
  if (workflow.pendingBranchReview) {
    const review = await readWorkflowBranchReview(store!, workspace.scope);
    if (!workflowBootstrapIncludesBranches(goal) || review?.goalId !== goal.id || review.specHash !== goal.specHash) {
      throw new DomainError("WORKFLOW_NOT_READY", `Initialize the project workflow before implementation: local branch initialization is pending independent review for Goal ${review?.goalId ?? "unknown"}. Recover that Goal and retry implementation or verification; a new initialization cannot discard its pending intent.`);
    }
  }
  if (goal.workflowBootstrap && workflow.status !== "unavailable") return;
  const missing = workflow.status === "unavailable" ? "unreadable workflow files" : [...workflow.missingPaths, ...workflow.missingBranches.map(branch => `local branch ${branch}`)].join(", ");
  throw new DomainError("WORKFLOW_NOT_READY", `Initialize the project workflow before implementation: ${missing}. Use the project workflow initialization action.`);
}
