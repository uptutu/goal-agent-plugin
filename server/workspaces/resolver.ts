import type { PaseoApi, PaseoWorkspace } from "@getpaseo/client";
import type { WorkspaceStatus, WorkspaceSummary } from "../../shared/workspace";
import { WorkspaceSummarySchema } from "../../shared/workspace";
import { DomainError } from "../errors";

/** Human-readable reasons for non-active Workspaces, indexed by status. */
export const UNAVAILABLE_REASONS: Record<Exclude<WorkspaceStatus, "active">, string> = {
  archived: "Workspace is archived",
  missing: "Workspace not found in Paseo",
  inaccessible: "Workspace directory is not accessible",
};

/**
 * A Paseo Workspace resolved for plugin use. `repoPath` is the Paseo `workspaceDirectory` and is
 * the only field allowed to become an execution directory; `projectRootPath` is project metadata.
 */
export interface ResolvedWorkspace {
  summary: WorkspaceSummary;
  /** Execution directory resolved from Paseo `workspaceDirectory`; empty string when unavailable. */
  repoPath: string;
  /** Project metadata from Paseo `projectRootPath`. */
  projectRootPath: string;
  projectKind: "directory" | "git" | "non_git";
  /** Base ref for execution; falls back to the Host default branch or "main" for non-Git Workspaces. */
  baseBranch: string;
  background: boolean;
}

export interface PaseoWorkspaceResolverOptions {
  paseo: PaseoApi;
  /** Fallback base ref for non-Git Workspaces. Defaults to "main". */
  defaultBranch?: string;
  listPageSize?: number;
}

const DEFAULT_LIST_PAGE_SIZE = 50;

function statusOf(workspace: PaseoWorkspace): WorkspaceStatus {
  if (workspace.archivingAt) return "archived";
  if (!workspace.workspaceDirectory) return "inaccessible";
  return "active";
}

function baseBranchOf(workspace: PaseoWorkspace, defaultBranch?: string): string {
  return workspace.gitRuntime?.currentBranch || defaultBranch || "main";
}

function summaryOf(workspace: PaseoWorkspace, defaultBranch?: string): WorkspaceSummary {
  const status = statusOf(workspace);
  return WorkspaceSummarySchema.parse({
    workspaceId: workspace.id,
    title: workspace.title || workspace.name,
    paseoProjectId: workspace.projectId,
    projectDisplayName: workspace.projectDisplayName,
    directory: workspace.workspaceDirectory ?? "",
    branch: baseBranchOf(workspace, defaultBranch),
    status,
    configured: false,
    paused: false,
    available: status === "active",
    unavailableReason: status === "active" ? null : UNAVAILABLE_REASONS[status],
  });
}

function resolvedOf(workspace: PaseoWorkspace, defaultBranch?: string): ResolvedWorkspace {
  return {
    summary: summaryOf(workspace, defaultBranch),
    repoPath: workspace.workspaceDirectory ?? "",
    projectRootPath: workspace.projectRootPath,
    projectKind: workspace.projectKind,
    baseBranch: baseBranchOf(workspace, defaultBranch),
    background: Boolean(workspace.background),
  };
}

function missingResolved(workspaceId: string): ResolvedWorkspace {
  const summary = WorkspaceSummarySchema.parse({
    workspaceId,
    title: workspaceId,
    paseoProjectId: "",
    projectDisplayName: "",
    directory: "",
    branch: "",
    status: "missing",
    configured: false,
    paused: false,
    available: false,
    unavailableReason: UNAVAILABLE_REASONS.missing,
  });
  return { summary, repoPath: "", projectRootPath: "", projectKind: "directory", baseBranch: "", background: false };
}

export class PaseoWorkspaceResolver {
  private paseo: PaseoApi;
  private defaultBranch: string | undefined;
  private listPageSize: number;

  constructor(options: PaseoWorkspaceResolverOptions) {
    this.paseo = options.paseo;
    this.defaultBranch = options.defaultBranch;
    this.listPageSize = options.listPageSize ?? DEFAULT_LIST_PAGE_SIZE;
  }

  /** Pages through every non-background Paseo Workspace and maps each to a summary. */
  async list(): Promise<WorkspaceSummary[]> {
    const summaries: WorkspaceSummary[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.paseo.workspaces.list({
        includeBackground: false,
        page: { limit: this.listPageSize, ...(cursor ? { cursor } : {}) },
      });
      for (const entry of page.entries) summaries.push(summaryOf(entry, this.defaultBranch));
      cursor = page.pageInfo.nextCursor ?? undefined;
    } while (cursor);
    return summaries;
  }

  /**
   * Resolves a single Workspace by its exact opaque ID. Returns a non-active summary (never throws)
   * for archived, missing, or inaccessible Workspaces so historical state stays readable; only
   * background Workspaces are rejected outright because they must never be selected for management.
   */
  async resolve(workspaceId: string): Promise<ResolvedWorkspace> {
    if (!workspaceId) throw new DomainError("INVALID_INPUT", "Workspace id is required");
    const workspace = await this.paseo.workspaces.ref(workspaceId).refresh();
    if (!workspace) return missingResolved(workspaceId);
    if (workspace.background) throw new DomainError("INVALID_INPUT", `Background workspace cannot be selected: ${workspaceId}`);
    return resolvedOf(workspace, this.defaultBranch);
  }
}
