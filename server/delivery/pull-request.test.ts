import { describe, expect, it, vi } from "vitest";
import { GoalRecordSchema, WorkflowRunSchema } from "../../shared/model";
import { ProjectConfigSchema, projectScope } from "../../shared/project";
import type { CommandOptions } from "../security/command";
import { createPullRequestDelivery } from "./pull-request";

const origin = "https://gitea.example";
const remote = `${origin}/acme/widgets.git`;
const repoPath = "/project";
const headSha = "a".repeat(40);
const mergedSha = "b".repeat(40);
const createdAt = "2026-12-04T00:00:00Z";
const branch = "goal/g1";
const baseBranch = "feat/current";
const workspace = ProjectConfigSchema.parse({
  schemaVersion: 3, scope: projectScope("wks_1"), projectId: "paseo_1", repoPath, baseBranch,
  boundAt: createdAt, lastSeenAt: createdAt,
});
const goal = GoalRecordSchema.parse({
  schemaVersion: 1, id: "g1", projectId: "p1", kind: "product", status: "approved", rawInput: "Test",
  acceptance: [], boundaries: { allowPaths: [], forbidPaths: [] }, riskLevel: "low", createdBy: "paseo-client", createdAt,
});
const run = WorkflowRunSchema.parse({
  schemaVersion: 1, id: "r1", goalId: goal.id, attempt: 1, status: "running", agentIds: [], startedAt: createdAt,
});
const createInput = { workspace, goal, run, evidence: [], branch, headSha };
const pr = {
  number: 7, state: "open", merged: false,
  head: { ref: branch, sha: headSha, repo: { full_name: "acme/widgets" } },
  base: { ref: baseBranch, sha: "c".repeat(40), repo: { full_name: "acme/widgets" } },
};

function setup(answer: (path: string, init?: RequestInit) => Response, remoteFor = (_argv: string[], _options?: CommandOptions) => remote) {
  const command = vi.fn(async (argv: string[], options?: CommandOptions) => ({
    exitCode: 0, stderr: "", timedOut: false, durationMs: 1,
    stdout: argv[1] === "remote" ? `${remoteFor(argv, options)}\n` : "username=bot\npassword=test:password\n",
  }));
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(origin);
    expect(init).toMatchObject({
      redirect: "error", headers: { Authorization: `Basic ${Buffer.from("bot:test:password").toString("base64")}` },
    });
    return answer(url.pathname.replace("/api/v1/repos/acme/widgets", "") + url.search, init);
  });
  return { command, fetcher, delivery: createPullRequestDelivery({ repoPath, giteaOrigin: origin, command, fetch: fetcher }) };
}

describe("Gitea pull request delivery", () => {
  it("checks repository permissions and refuses a mismatched push remote before loading credentials", async () => {
    const allowed = setup(() => Response.json({ full_name: "acme/widgets", has_pull_requests: true, permissions: { push: true } }));
    await allowed.delivery.preflight!(workspace, "/worktree");
    expect(allowed.command).toHaveBeenCalledWith(["git", "-c", "credential.interactive=false", "credential", "fill"],
      expect.objectContaining({ cwd: "/worktree", input: `url=${remote}\n\n`, exactStdout: true }));

    const mismatched = setup(() => Response.error(), (argv, options) =>
      argv.includes("--push") && options?.cwd === "/worktree" ? `${origin}/acme/other.git` : remote);
    await expect(mismatched.delivery.preflight!(workspace, "/worktree")).rejects.toThrow(/same repository/);
    expect(mismatched.fetcher).not.toHaveBeenCalled();
    expect(mismatched.command.mock.calls.every(([argv]) => argv[1] === "remote")).toBe(true);
  });

  it("rejects a different worktree repository and a different HTTPS origin without loading credentials", async () => {
    const mismatched = setup(() => Response.error(), (_argv, options) =>
      options?.cwd === "/worktree" ? `${origin}/acme/other.git` : remote);
    await expect(mismatched.delivery.preflight!(workspace, "/worktree")).rejects.toThrow(/different delivery repositories/);
    const untrusted = setup(() => Response.error(), () => "https://untrusted.example/acme/widgets.git");
    await expect(untrusted.delivery.preflight!(workspace)).rejects.toThrow(/configured Gitea/);
    expect(mismatched.fetcher).not.toHaveBeenCalled();
    expect(untrusted.fetcher).not.toHaveBeenCalled();
    expect(untrusted.command.mock.calls.every(([argv]) => argv[1] === "remote")).toBe(true);
  });

  it("blocks delivery if the Git credential cannot push to the repository", async () => {
    const { delivery } = setup(() => Response.json({ full_name: "acme/widgets", has_pull_requests: true, permissions: { push: false } }));
    await expect(delivery.preflight!(workspace)).rejects.toThrow(/push permission/);
  });

  it("rejects a repository change between preflight and PR creation", async () => {
    let configuredRemote = remote;
    const { delivery, fetcher } = setup(
      () => Response.json({ full_name: "acme/widgets", has_pull_requests: true, permissions: { push: true } }),
      () => configuredRemote,
    );
    await delivery.preflight!(workspace);
    configuredRemote = `${origin}/acme/other.git`;
    await expect(delivery.createPr(createInput)).rejects.toThrow(/changed delivery repositories/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("ignores a same-named branch from a fork and confirms the created PR against the reviewed commit", async () => {
    const { delivery } = setup((path, init) => {
      if (path.includes("page=1")) return Response.json([{ ...pr, number: 2, head: { ...pr.head, repo: { full_name: "other/widgets" } } }]);
      if (path.includes("page=2")) return Response.json([]);
      if (path === "/pulls" && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toMatchObject({ head: branch, base: baseBranch, body: expect.stringContaining("## Goal g1") });
        return Response.json(pr, { status: 201 });
      }
      expect(path).toBe("/pulls/7");
      return Response.json(pr);
    });
    await expect(delivery.createPr(createInput)).resolves.toEqual({ number: 7, url: `${origin}/acme/widgets/pulls/7`, headSha });
  });

  it("reuses a matching PR and refuses to open another against a diverged branch", async () => {
    const { delivery, fetcher } = setup((path) => Response.json(path === "/pulls/7" ? pr : path.includes("page=1") ? [pr] : []));
    await expect(delivery.createPr(createInput)).resolves.toMatchObject({ number: 7, headSha });
    await expect(delivery.createPr({ ...createInput, headSha: mergedSha })).rejects.toThrow(/reconciliation/);
    expect(fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("runs the live delivery gate after the existing PR query and before POST", async () => {
    let projectPaused = false;
    const { delivery, fetcher } = setup(() => {
      projectPaused = true;
      return Response.json([]);
    });
    await expect(delivery.createPr({
      ...createInput, beforeWrite: async () => {
        if (projectPaused) throw new Error("Project paused");
      },
    })).rejects.toThrow("Project paused");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0][1]?.method).toBe("GET");
  });

  it.each([
    ["pending", [], 0, "pending"],
    ["success", [{ context: "CI", status: "success" }], 2, "pending"],
    ["failure", [{ context: "CI", status: "failure" }], 1, "failed"],
    ["success", [{ context: "CI", status: "success" }], 1, "passed"],
  ])("translates combined status %s with the reported check count", async (state, statuses, count, outcome) => {
    const { delivery } = setup(path => Response.json(path === "/pulls/7" ? pr : { sha: headSha, state, statuses, total_count: count }));
    await expect(delivery.waitForChecks({ workspace, prNumber: 7, headSha, branch })).resolves.toMatchObject({ outcome });
  });

  it("leaves Gitea merges to the maintainer", async () => {
    const { delivery, fetcher } = setup(() => Response.error());
    await expect(delivery.canAutomaticallyMerge!(workspace)).resolves.toBe(false);
    await expect(delivery.merge({ workspace, prNumber: 7, reviewedSha: headSha, remoteHeadSha: headSha }))
      .rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not accept a retargeted PR with the same head SHA during reconciliation or checks", async () => {
    const { delivery, fetcher } = setup(() => Response.json({ ...pr, base: { ...pr.base, ref: "other-base" } }));
    await expect(delivery.inspectPr(7, repoPath, { branch, base: baseBranch })).rejects.toMatchObject({ code: "EFFECT_UNKNOWN" });
    await expect(delivery.waitForChecks({ workspace, prNumber: 7, headSha, branch })).resolves.toMatchObject({ outcome: "pending" });
    expect(fetcher.mock.calls.every(([input]) => String(input).endsWith("/pulls/7"))).toBe(true);
  });

  it("fails reconciliation and opening when the same goal branch already has a PR on another base", async () => {
    const { delivery, fetcher } = setup(path => {
      expect(new URLSearchParams(path.split("?")[1]).has("base_branch")).toBe(false);
      return Response.json([{ ...pr, base: { ...pr.base, ref: "other-base" } }]);
    });
    await expect(delivery.findPr({ branch, base: baseBranch })).rejects.toThrow(/different base/);
    await expect(delivery.createPr(createInput)).rejects.toThrow(/different base/);
    expect(fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("rejects a previously pinned repository on a fresh adapter when origin has moved", async () => {
    const { delivery, fetcher } = setup(() => Response.error(), () => `${origin}/acme/other.git`);
    await expect(delivery.gitRemote!("gitea.example/acme/widgets", "/worktree")).rejects.toThrow(/changed delivery repositories/);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
