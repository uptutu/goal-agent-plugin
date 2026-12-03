import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { join } from "node:path";
import type { GoalRecord, GoalSpec } from "../../shared/model";
import type { ProjectConfig } from "../../shared/project";
import { DomainError } from "../errors";

export const PROJECT_WORKFLOW_FILES = ["AGENTS.md", "LESSONS.md", "docs/code-standards.md"] as const;
export const WORKFLOW_BOOTSTRAP_PATHS = ["AGENTS.md", "CLAUDE.md", "LESSONS.md", "docs/code-standards.md"] as const;

export type ProjectWorkflowFile = { path: string; exists: boolean; readable: boolean };
export type ProjectWorkflowStatus = {
  status: "ready" | "missing" | "incomplete" | "unavailable";
  files: ProjectWorkflowFile[];
  missingPaths: string[];
};

export async function inspectProjectWorkflow(repoPath: string): Promise<ProjectWorkflowStatus> {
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
  const status = unreadable.length ? "unavailable" : missingPaths.length === 0 ? "ready" : missingPaths.length === files.length ? "missing" : "incomplete";
  return { status, files, missingPaths };
}

export function buildWorkflowBootstrapInput(workflow: ProjectWorkflowStatus): string {
  return [
    "Initialize this repository's project-level agent workflow before any feature work.",
    `Current workflow status: ${workflow.status}. Missing files: ${workflow.missingPaths.join(", ") || "none"}.`,
    "Inspect manifests, lockfiles, source layout, existing documentation, test configuration and recent Git history. Derive rules from observed repository facts; never invent commands, architecture, ownership or past lessons.",
    "Create only missing files. Preserve every existing file and its decisions. Do not reformat or rewrite unrelated content.",
    "Create AGENTS.md as a concise routing table: required reads, subsystem/document map, documentation-with-code rule, risk-based independent review, and explicit authorization for commits, pushes, issues and merges. Read applicable nested AGENTS.md files too.",
    "Create docs/code-standards.md with only evidenced, enforceable rules: scope, path boundaries, failure handling, dependencies, tests, verification evidence, UI/accessibility when applicable, and review gates. Record exact trusted verification commands discovered in the repository and mark unavailable checks Not run.",
    "Create LESSONS.md last with a reviewed-through watermark at the current base HEAD and the current date. Start with empty lessons/observations; do not manufacture incidents or backfill history.",
    "If CLAUDE.md is absent, create it with only @AGENTS.md. If it exists without the import, append only @AGENTS.md and preserve its content.",
    "Use Chinese when existing repository documentation is predominantly Chinese, otherwise English. Keep the files concise and link repeated facts instead of duplicating them.",
    "Do not implement product changes, install dependencies, change CI, or commit. Report the inspected evidence and any files that could not be initialized.",
  ].join("\n");
}

export function workflowBootstrapSpec(): GoalSpec {
  return {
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
}

export function assertWorkflowBootstrapSpec(goal: GoalRecord, spec: GoalSpec): void {
  if (!goal.workflowBootstrap) return;
  if (JSON.stringify(spec) !== JSON.stringify(workflowBootstrapSpec())) {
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

export async function requireWorkflowReady(workspace: ProjectConfig, goal: GoalRecord): Promise<void> {
  const workflow = await inspectProjectWorkflow(workspace.repoPath);
  if (workflow.status === "ready") return;
  if (goal.workflowBootstrap && workflow.status !== "unavailable") return;
  const missing = workflow.status === "unavailable" ? "unreadable workflow files" : workflow.missingPaths.join(", ");
  throw new DomainError("WORKFLOW_NOT_READY", `Initialize the project workflow before implementation: ${missing}. Use the project workflow initialization action.`);
}
