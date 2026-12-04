import { z } from "zod";
import type { ProjectConfig } from "../../shared/project";
import { DomainError } from "../errors";
import { formatPullRequestBody, type CheckInput, type ChecksResult, type CommandRunner, type CreatePrInput, type PullRequestSummary, type PullRequestTarget } from "./github";

const shaSchema = z.string().regex(/^[a-f0-9]{40}$/i);
const pullBranchSchema = z.object({
  ref: z.string(),
  sha: shaSchema,
  repo: z.object({ full_name: z.string() }).nullable(),
});
const pullSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
  merged: z.boolean(),
  merged_at: z.iso.datetime({ offset: true }).nullish(),
  merge_commit_sha: shaSchema.or(z.literal("")).nullish(),
  head: pullBranchSchema,
  base: pullBranchSchema,
});
const repositorySchema = z.object({
  full_name: z.string(),
  has_pull_requests: z.boolean(),
  permissions: z.object({ push: z.boolean() }),
});
const combinedStatusSchema = z.object({
  sha: shaSchema,
  state: z.string(),
  total_count: z.number().int().nonnegative(),
  statuses: z.array(z.object({ context: z.string(), status: z.string() })).nullable(),
});

type GiteaPull = z.infer<typeof pullSchema>;
type GiteaOptions = {
  origin: string;
  owner: string;
  repo: string;
  remoteUrl: string;
  repoPath: string;
  command: CommandRunner;
  fetch: typeof fetch;
};

export class GiteaDelivery {
  constructor(private options: GiteaOptions) {}

  private get repository() { return `${this.options.owner}/${this.options.repo}`; }

  private async request<T>(path: string, schema: z.ZodType<T>, body?: object, allowMissing = false, beforeWrite?: () => Promise<void>): Promise<T | null> {
    const { origin, owner, repo, remoteUrl, repoPath, command } = this.options;
    const credential = await command(["git", "-c", "credential.interactive=false", "credential", "fill"], {
      cwd: repoPath, input: `url=${remoteUrl}\n\n`, exactStdout: true, timeoutMs: 5_000, maxOutputBytes: 16_384,
    });
    const username = credential.stdout.match(/^username=(.+)$/m)?.[1];
    const password = credential.stdout.match(/^password=(.+)$/m)?.[1];
    if (credential.exitCode !== 0 || !username || !password) {
      throw new DomainError("EFFECT_UNKNOWN", "No Git HTTPS credentials are available for Gitea");
    }
    const authorization = `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
    const url = `${origin}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${path}`;
    await beforeWrite?.();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await this.options.fetch(url, {
        method: body ? "POST" : "GET",
        headers: { Accept: "application/json", Authorization: authorization, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: controller.signal,
      }).catch(() => {
        throw new DomainError("EFFECT_UNKNOWN", "Gitea API request could not be completed");
      });
      if (response.status === 404 && allowMissing) return null;
      if (!response.ok) throw new DomainError("EFFECT_UNKNOWN", `Gitea API request failed (HTTP ${response.status})`);
      const value = response.status === 204 ? undefined : await response.json().catch(() => undefined);
      const parsed = schema.safeParse(value);
      if (!parsed.success) throw new DomainError("EFFECT_UNKNOWN", "Gitea API returned an invalid response");
      return parsed.data;
    } finally {
      clearTimeout(timeout);
    }
  }

  async preflight(): Promise<void> {
    const repo = await this.request("", repositorySchema);
    if (repo?.full_name.toLowerCase() !== this.repository.toLowerCase() || !repo.has_pull_requests || !repo.permissions.push) {
      throw new DomainError("EFFECT_UNKNOWN", "Gitea delivery requires pull requests and push permission on the configured repository");
    }
  }

  private state(pr: GiteaPull): string {
    return pr.merged ? "MERGED" : pr.state.toUpperCase();
  }

  private matchesTarget(pr: GiteaPull, { branch, base }: PullRequestTarget): boolean {
    return (!branch || pr.head.ref === branch) && (!base || pr.base.ref === base)
      && pr.head.repo?.full_name.toLowerCase() === this.repository.toLowerCase()
      && pr.base.repo?.full_name.toLowerCase() === this.repository.toLowerCase();
  }

  private prUrl(number: number): string {
    return `${this.options.origin}/${encodeURIComponent(this.options.owner)}/${encodeURIComponent(this.options.repo)}/pulls/${number}`;
  }

  async findPr({ branch, base, workspace }: { branch: string; base?: string; workspace?: ProjectConfig }): Promise<PullRequestSummary[]> {
    const baseBranch = base ?? workspace?.baseBranch;
    const matches: PullRequestSummary[] = [];
    const query = new URLSearchParams({ state: "all", limit: "50" });
    const seen = new Set<number>();
    for (let page = 1; ; page++) {
      query.set("page", String(page));
      const pulls = await this.request(`/pulls?${query}`, z.array(pullSchema));
      if (!pulls?.length) return matches;
      for (const pr of pulls) {
        if (seen.has(pr.number)) throw new DomainError("EFFECT_UNKNOWN", "Gitea pull request listing changed during pagination");
        seen.add(pr.number);
        if (this.matchesTarget(pr, { branch })) {
          if (baseBranch && pr.base.ref !== baseBranch) {
            throw new DomainError("EFFECT_UNKNOWN", "A Gitea pull request on the goal branch targets a different base");
          }
          matches.push({ number: pr.number, url: this.prUrl(pr.number), headSha: pr.head.sha, state: this.state(pr) });
        }
      }
    }
  }

  async createPr(input: CreatePrInput): Promise<{ number: number; url: string; headSha: string }> {
    const { branch, headSha, workspace, goal } = input;
    const existing = await this.findPr({ branch, workspace });
    const match = existing.length === 1 && existing[0].headSha === headSha && existing[0].state === "OPEN" ? existing[0] : undefined;
    if (!match && existing.length) throw new DomainError("EFFECT_UNKNOWN", "An existing Gitea pull request needs reconciliation before delivery");
    const created = match ?? await this.request("/pulls", pullSchema, {
      head: branch, base: workspace.baseBranch, title: goal.spec?.title ?? goal.id, body: formatPullRequestBody(input),
    }, false, input.beforeWrite);
    if (!created) throw new DomainError("EFFECT_UNKNOWN", "Gitea did not confirm pull request creation");
    const confirmed = await this.request(`/pulls/${created.number}`, pullSchema);
    if (!confirmed || confirmed.number !== created.number || this.state(confirmed) !== "OPEN"
      || !this.matchesTarget(confirmed, { branch, base: workspace.baseBranch }) || confirmed.head.sha !== headSha) {
      throw new DomainError("HEAD_CHANGED", "The Gitea pull request does not carry the reviewed commit on the expected branches");
    }
    return { number: confirmed.number, url: this.prUrl(confirmed.number), headSha };
  }

  async inspectPr(number: number, target: PullRequestTarget = {}) {
    const pr = await this.request(`/pulls/${number}`, pullSchema, undefined, true);
    if (!pr) return { exists: false, state: "UNKNOWN" };
    if (pr.number !== number || !this.matchesTarget(pr, target)) {
      throw new DomainError("EFFECT_UNKNOWN", "The Gitea pull request does not match the expected repository or branches");
    }
    return { exists: true, state: this.state(pr), headSha: pr.head.sha, mergedSha: pr.merge_commit_sha || undefined, mergedAt: pr.merged_at ?? undefined };
  }

  async waitForChecks(input: CheckInput): Promise<ChecksResult> {
    const pending: ChecksResult = { outcome: "pending", passed: false, checks: [] };
    if (!input.branch) return pending;
    try {
      const pr = await this.inspectPr(input.prNumber, { branch: input.branch, base: input.workspace.baseBranch });
      if (!pr.exists || pr.state !== "OPEN" || pr.headSha !== input.headSha) return pending;
      const status = await this.request(`/commits/${encodeURIComponent(input.headSha)}/status`, combinedStatusSchema);
      if (!status || status.sha !== input.headSha) return pending;
      const checks = (status.statuses ?? []).map((item) => ({ name: item.context, status: item.status }));
      const failed = (state: string) => ["failure", "error"].includes(state);
      if (failed(status.state) || checks.some((item) => failed(item.status))) return { outcome: "failed", passed: false, checks };
      if (status.state === "success" && checks.length > 0 && checks.length === status.total_count && checks.every((item) => item.status === "success")) {
        return { outcome: "passed", passed: true, checks };
      }
      return { ...pending, checks };
    } catch {
      return pending;
    }
  }
}
