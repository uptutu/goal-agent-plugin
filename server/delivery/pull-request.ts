import type { ProjectConfig } from "../../shared/project";
import { DomainError } from "../errors";
import { runCommand } from "../security/command";
import { GiteaDelivery } from "./gitea";
import { GITHUB_HOST, GitHubDelivery, parseRemoteRepository, type CommandRunner, type PullRequestTarget } from "./github";

export type PullRequestDelivery = Pick<GitHubDelivery, "createPr" | "findPr" | "waitForChecks" | "merge"> & {
  inspectPr(number: number, repoPath?: string, target?: PullRequestTarget): ReturnType<GitHubDelivery["inspectPr"]>;
  bindRepository?(expected?: string, worktreePath?: string): Promise<string>;
  gitRemote?(expected?: string, worktreePath?: string): Promise<string | undefined>;
  preflight?(workspace: ProjectConfig, worktreePath?: string): Promise<void>;
  canAutomaticallyMerge?(workspace: ProjectConfig): Promise<boolean>;
};

type DeliveryOptions = { repoPath: string; giteaOrigin?: string; command?: CommandRunner; fetch?: typeof fetch };

export function createPullRequestDelivery(options: DeliveryOptions): PullRequestDelivery {
  const command = options.command ?? runCommand;
  let boundIdentity: string | undefined;
  const resolve = async (cwd = options.repoPath) => {
    const readRemote = async (...flags: string[]) => {
      const result = await command(["git", "remote", "get-url", ...flags, "origin"], { cwd });
      const urls = result.stdout.trim().split("\n");
      if (result.exitCode !== 0 || urls.length !== 1 || !urls[0]) {
        throw new DomainError("EFFECT_UNKNOWN", "Delivery requires a single fetch URL and a single push URL for origin");
      }
      return urls[0];
    };
    const [fetchUrl, pushUrl] = await Promise.all([readRemote("--all"), readRemote("--push", "--all")]);
    const repository = parseRemoteRepository(fetchUrl);
    const pushRepository = parseRemoteRepository(pushUrl);
    if (!repository || !pushRepository || repository.host !== pushRepository.host
      || repository.owner.toLowerCase() !== pushRepository.owner.toLowerCase()
      || repository.repo.toLowerCase() !== pushRepository.repo.toLowerCase()) {
      throw new DomainError("EFFECT_UNKNOWN", "Origin fetch and push must address the same repository for delivery");
    }
    const identity = `${repository.host}/${repository.owner}/${repository.repo}`.toLowerCase();
    if (repository.host === GITHUB_HOST) {
      return { identity, remoteUrl: pushUrl, delivery: new GitHubDelivery({ command, repoPath: cwd, repoSlug: `${repository.owner}/${repository.repo}` }) };
    }
    const trustedOrigin = parseHttpsUrl(options.giteaOrigin ?? "");
    const fetchOrigin = parseHttpsUrl(fetchUrl);
    const pushOrigin = parseHttpsUrl(pushUrl);
    const validName = (value: string) => /^[a-z0-9_.-]+$/i.test(value) && value !== "." && value !== "..";
    if (!trustedOrigin || trustedOrigin.pathname !== "/" || fetchOrigin?.origin !== trustedOrigin.origin
      || pushOrigin?.origin !== trustedOrigin.origin || !validName(repository.owner) || !validName(repository.repo)
      || ![fetchOrigin, pushOrigin].every((url) => url.pathname === `/${repository.owner}/${repository.repo}` || url.pathname === `/${repository.owner}/${repository.repo}.git`)) {
      throw new DomainError("EFFECT_UNKNOWN", "Origin is not github.com or the host's configured Gitea HTTPS repository");
    }
    const delivery = new GiteaDelivery({ origin: trustedOrigin.origin, owner: repository.owner, repo: repository.repo, remoteUrl: pushUrl,
      repoPath: cwd, command, fetch: options.fetch ?? fetch });
    return { identity, remoteUrl: pushUrl, delivery };
  };

  const resolveBound = async (cwd?: string, expected?: string) => {
    const resolved = await resolve(cwd);
    if ((expected && resolved.identity !== expected) || (boundIdentity && resolved.identity !== boundIdentity)) {
      throw new DomainError("EFFECT_UNKNOWN", "Origin changed delivery repositories during this operation");
    }
    boundIdentity = resolved.identity;
    return resolved;
  };

  const resolveExecution = async (project: Awaited<ReturnType<typeof resolve>>, worktreePath?: string) => {
    if (!worktreePath || worktreePath === options.repoPath) return project;
    const execution = await resolve(worktreePath);
    if (execution.identity !== project.identity) {
      throw new DomainError("EFFECT_UNKNOWN", "The execution worktree and project use different delivery repositories");
    }
    return execution;
  };

  return {
    async bindRepository(expected, worktreePath) {
      const project = await resolveBound(undefined, expected);
      await resolveExecution(project, worktreePath);
      return project.identity;
    },
    async gitRemote(expected, worktreePath) {
      const project = await resolveBound(undefined, expected);
      return (await resolveExecution(project, worktreePath)).remoteUrl;
    },
    async preflight(workspace, worktreePath) {
      const project = await resolveBound(workspace.repoPath);
      const execution = await resolveExecution(project, worktreePath);
      if (project.delivery instanceof GiteaDelivery) await project.delivery.preflight();
      if (execution !== project && execution.delivery instanceof GiteaDelivery) await execution.delivery.preflight();
    },
    async createPr(input) { return (await resolveBound()).delivery.createPr(input); },
    async findPr(input) { return (await resolveBound()).delivery.findPr(input); },
    async inspectPr(number, repoPath, target) {
      const { delivery } = await resolveBound(repoPath);
      return delivery instanceof GiteaDelivery ? delivery.inspectPr(number, target) : delivery.inspectPr(number, repoPath);
    },
    async waitForChecks(input) { return (await resolveBound()).delivery.waitForChecks(input); },
    async canAutomaticallyMerge(workspace) { return (await resolveBound(workspace.repoPath)).delivery instanceof GitHubDelivery; },
    async merge(input) {
      const { delivery } = await resolveBound(input.workspace.repoPath);
      if (delivery instanceof GiteaDelivery) throw new DomainError("INVALID_TRANSITION", "Gitea pull requests require a person to merge");
      return delivery.merge(input);
    },
  };
}

function parseHttpsUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) return url;
  } catch {
    return undefined;
  }
}
