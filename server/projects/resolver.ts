import type { PaseoApi, PaseoWorkspace } from "../paseo-types";
import type { ProjectStatus, ProjectSummary } from "../../shared/project";
import { ProjectSummarySchema, parseProjectScope, projectScope } from "../../shared/project";
import { DomainError } from "../errors";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { detectBaseBranch } from "./base-branch";

/** Human-readable reasons for non-active Projects, indexed by status. */
export const UNAVAILABLE_REASONS: Record<Exclude<ProjectStatus, "active">, string> = {
  archived: "Project is archived",
  missing: "Project not found in Paseo",
  inaccessible: "Project directory is not accessible",
};

/**
 * A Paseo Project resolved for plugin use.
 *
 * `repoPath` is the host's `projectRootPath`, the only field allowed to become an execution
 * directory. It is deliberately not a Workspace directory: a Workspace directory belongs to one
 * session, and binding the plugin to it would make the management boundary a session again.
 */
export interface ResolvedProject {
  summary: ProjectSummary;
  /** Project root path from the host registry. Empty string when the host exposes none. */
  repoPath: string;
  /** Trusted repository base for new work, never a session's current branch. */
  baseBranch: string;
  projectKind: "directory" | "git" | "non_git";
}

export interface PaseoProjectResolverOptions {
  paseo: PaseoApi;
  /**
   * Trusted base ref for new work. Comes from the Host settings (`defaultBranch`), never from a
   * session's current branch: a session may be sitting on any branch at all.
   */
  defaultBranch?: string;
  /** Page size for the Workspace listing used to count sessions per Project. */
  listPageSize?: number;
}

const DEFAULT_LIST_PAGE_SIZE = 50;

/**
 * A Paseo Project descriptor as returned by `projects.list`.
 *
 * The SDK derives this from the protocol's `WorkspaceProjectDescriptorPayload`, which carries
 * exactly the fields the plugin needs: `projectId`, `projectDisplayName`, `projectRootPath`, and
 * `projectKind`.
 */
export type PaseoProject = Awaited<ReturnType<PaseoApi["projects"]["list"]>>["projects"][number];

/** Live (non-background, non-archived) Workspace count per Project ID. */
type SessionCounts = Map<string, { active: number; total: number; archiving: number }>;

function isLiveWorkspace(workspace: PaseoWorkspace): boolean {
  return !workspace.background && !workspace.archivingAt;
}

export class PaseoProjectResolver {
  private paseo: PaseoApi;
  private defaultBranch: string | undefined;
  private listPageSize: number;

  constructor(options: PaseoProjectResolverOptions) {
    this.paseo = options.paseo;
    this.defaultBranch = options.defaultBranch;
    this.listPageSize = options.listPageSize ?? DEFAULT_LIST_PAGE_SIZE;
  }

  /**
   * Lists every Project the host knows about.
   *
   * `projects.list` in SDK 0.17.6 returns the complete registry in one response: it carries a
   * `sync` cursor for incremental updates, not a page cursor, so there is no paging loop here and
   * no Project can be dropped. Paging is required for the Workspace listing below, which does
   * expose `pageInfo.nextCursor`.
   */
  async listProjects(): Promise<PaseoProject[]> {
    const response = await this.paseo.projects.list();
    return response.projects ?? [];
  }

  /**
   * Pages through the host's Workspaces to count sessions per Project.
   *
   * The Workspace listing is the only paged source in this SDK, so the loop is explicit: it follows
   * `pageInfo.nextCursor` until the host stops returning one. Background Workspaces are excluded
   * from the active count but still counted in the total, because an archived session is part of
   * the Project's history even though it can no longer run work.
   */
  async countSessions(): Promise<SessionCounts> {
    const counts: SessionCounts = new Map();
    let cursor: string | undefined;
    do {
      const page = await this.paseo.workspaces.list({
        includeBackground: false,
        page: { limit: this.listPageSize, ...(cursor ? { cursor } : {}) },
      });
      for (const workspace of page.entries) {
        const entry = counts.get(workspace.projectId) ?? { active: 0, total: 0, archiving: 0 };
        entry.total += 1;
        if (workspace.archivingAt) entry.archiving += 1;
        else if (isLiveWorkspace(workspace)) entry.active += 1;
        counts.set(workspace.projectId, entry);
      }
      cursor = page.pageInfo.nextCursor ?? undefined;
    } while (cursor);
    return counts;
  }

  /**
   * The Project summaries the client picks from: one row per Project, never one row per session.
   */
  async list(): Promise<ProjectSummary[]> {
    const projects = await this.listProjects();
    let counts: SessionCounts | undefined;
    try {
      counts = await this.countSessions();
    } catch {
      counts = undefined;
    }
    return Promise.all(projects.map((project) => this.summaryOf(project, counts?.get(project.projectId))));
  }

  /**
   * Resolves a single management scope.
   *
   * A scope that is not a Project scope is rejected outright: that is the difference between a
   * Project boundary and a Workspace one, and it must not degrade into "resolve whatever id this
   * happens to be". A Project the host no longer lists resolves to a non-active summary (never
   * throws) so its history stays readable while new work is blocked.
   */
  async resolve(scope: string): Promise<ResolvedProject> {
    const projectId = parseProjectScope(scope);
    if (!projectId) throw new DomainError("INVALID_INPUT", "Select a project before using project-scoped data");
    const projects = await this.listProjects();
    const project = projects.find((entry) => entry.projectId === projectId);
    if (!project) return this.missingResolved(projectId);
    let counts: SessionCounts | undefined;
    try {
      counts = await this.countSessions();
    } catch {
      counts = undefined;
    }
    return this.resolvedOf(project, counts?.get(projectId));
  }

  private async summaryOf(project: PaseoProject, counts?: { active: number; total: number; archiving: number }): Promise<ProjectSummary> {
    const status = await this.statusOf(project);
    return ProjectSummarySchema.parse({
      scope: projectScope(project.projectId),
      projectId: project.projectId,
      title: project.projectDisplayName || project.projectId,
      directory: project.projectRootPath ?? "",
      branch: await this.baseBranchOf(project),
      kind: project.projectKind,
      status,
      configured: false,
      paused: false,
      available: status === "active",
      unavailableReason: status === "active" ? null : UNAVAILABLE_REASONS[status],
      activeWorkspaces: counts?.active ?? 0,
      workspaceCount: counts?.total ?? 0,
    });
  }

  /**
   * The Project's availability, derived from the host registry.
   *
   * - No root path: the Project's directory is gone or unreadable, so new work cannot run.
   * Workspace lifecycle does not determine Project lifecycle. Projects can exist without live
   * sessions and remain independently selectable.
   */
  private async statusOf(project: PaseoProject): Promise<ProjectStatus> {
    if (!project.projectRootPath) return "inaccessible";
    try {
      if (!(await stat(project.projectRootPath)).isDirectory()) return "inaccessible";
      await access(project.projectRootPath, constants.R_OK | constants.X_OK);
      return "active";
    } catch {
      return "inaccessible";
    }
  }

  private async resolvedOf(project: PaseoProject, counts?: { active: number; total: number; archiving: number }): Promise<ResolvedProject> {
    const summary = await this.summaryOf(project, counts);
    return {
      summary,
      repoPath: project.projectRootPath ?? "",
      baseBranch: summary.branch,
      projectKind: project.projectKind,
    };
  }

  /**
   * The trusted base ref for a Project.
   *
   * A Project has no branch of its own in the host registry: branches belong to Workspaces. The
   * plugin prefers the Host's configured branch when it exists, then repository default-branch
   * evidence or a sole local branch. Existing execution bindings are preserved by the registry.
   */
  private async baseBranchOf(project: PaseoProject): Promise<string> {
    const preferred = this.defaultBranch || "main";
    if (project.projectKind !== "git" || !project.projectRootPath) return preferred;
    return await detectBaseBranch(project.projectRootPath, preferred) ?? preferred;
  }

  private missingResolved(projectId: string): ResolvedProject {
    const summary = ProjectSummarySchema.parse({
      scope: projectScope(projectId),
      projectId,
      title: projectId,
      directory: "",
      branch: "",
      kind: "directory",
      status: "missing",
      configured: false,
      paused: false,
      available: false,
      unavailableReason: UNAVAILABLE_REASONS.missing,
      activeWorkspaces: 0,
      workspaceCount: 0,
    });
    return { summary, repoPath: "", baseBranch: "", projectKind: "directory" };
  }
}
