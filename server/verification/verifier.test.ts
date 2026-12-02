import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvidenceRecordSchema, WorkflowRunSchema, type AcceptanceCriterion } from "../../shared/model";
import * as commands from "../security/command";
import { Verifier } from "./verifier";

const NOW = "2026-12-02T00:00:00.000Z";
const HEAD_SHA = "b".repeat(40);

function run(overrides: Record<string, unknown> = {}) {
  return WorkflowRunSchema.parse({ schemaVersion: 1, id: "run_1", goalId: "goal_1", attempt: 1, status: "verifying", headSha: HEAD_SHA, agentIds: [], plan: [], startedAt: NOW, currentStep: "verify", ...overrides });
}

function criterion(overrides: Partial<AcceptanceCriterion> = {}): AcceptanceCriterion {
  return { id: "ac1", description: "the check", kind: "objective_gate", command: [], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true, ...overrides };
}

const node = process.execPath;
const allowed = (argv: string[]) => argv[0] === node;

describe("Verifier command criteria", () => {
  it("runs a red check with the expected exit code", async () => {
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const evidence = await verifier.verify({
      run: run(),
      cwd: "/tmp",
      criteria: [criterion({ id: "ac_red", kind: "red", command: [node, "-e", "process.exit(1)"], expectedExitCode: 1 })],
    });
    expect(evidence[0]).toMatchObject({ status: "passed", kind: "red", exitCode: 1, observedSha: HEAD_SHA });
  });

  it("fails a break check that exits with an unexpected code", async () => {
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const evidence = await verifier.verify({
      run: run(),
      cwd: "/tmp",
      criteria: [criterion({ id: "ac_break", kind: "break", command: [node, "-e", "process.exit(0)"], expectedExitCode: 1 })],
    });
    expect(evidence[0]).toMatchObject({ status: "failed", kind: "break", exitCode: 0 });
    expect(evidence[0].reason).toMatch(/expected 1/);
  });

  it("runs a real-use check when the argv is trusted", async () => {
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const evidence = await verifier.verify({
      run: run(),
      cwd: "/tmp",
      criteria: [criterion({ id: "ac_use", kind: "real_use", command: [node, "-e", "process.stdout.write('used')"] })],
    });
    expect(evidence[0]).toMatchObject({ status: "passed", kind: "real_use" });
    expect(evidence[0].summary).toContain("used");
  });

  it("keeps an untrusted command as a manual not_run", async () => {
    const verifier = new Verifier({ isCommandAllowed: () => false });
    const evidence = await verifier.verify({
      run: run(),
      cwd: "/tmp",
      criteria: [criterion({ id: "ac_red", kind: "red", command: [node, "-e", "process.exit(1)"], expectedExitCode: 1 })],
    });
    expect(evidence[0]).toMatchObject({ status: "not_run" });
    expect(evidence[0].reason).toMatch(/trusted/i);
  });

  it("keeps a check without a command as a manual not_run", async () => {
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const evidence = await verifier.verify({ run: run(), cwd: "/tmp", criteria: [criterion({ id: "ac_red", kind: "red" })] });
    expect(evidence[0]).toMatchObject({ status: "not_run" });
    expect(evidence[0].reason).toMatch(/no trusted command/i);
  });

  it("keeps an explicitly unavailable check as a manual not_run", async () => {
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const evidence = await verifier.verify({
      run: run(),
      cwd: "/tmp",
      criteria: [criterion({ id: "ac_use", kind: "real_use" })],
      unavailable: { ac_use: "No browser available" },
    });
    expect(evidence[0]).toMatchObject({ status: "not_run", reason: "No browser available" });
  });
});

describe("Verifier RSI behavioral proof", () => {
  const marker = "Empty input assertion failed";
  const command = [node, "-e", `
    const fs = require("node:fs");
    if (fs.existsSync("live-only.txt") || fs.existsSync("scratch.txt")) process.exit(3);
    fs.writeFileSync("scratch.txt", "made during check");
    const state = fs.readFileSync("result.txt", "utf8");
    if (state === "fixed") process.exit(0);
    if (state === "setup") {
      console.error("Dependency is missing");
      process.exit(1);
    }
    console.error(${JSON.stringify(marker)});
    if (state === "dirty") fs.writeFileSync("result.txt", "fixed");
    if (state === "signal") process.kill(process.pid, "SIGTERM");
    if (state === "timeout") setTimeout(() => process.exit(1), 10000);
    else process.exit(1);
  `];
  const behavioralCheck = criterion({
    kind: "red", command, baselineExpectedExitCode: 1, baselineExpectedOutput: marker,
    requiredArtifacts: ["scratch.txt"],
  });
  const commandRunner = commands.runCommand;
  let root: string;

  function git(...argv: string[]): string {
    return execFileSync("git", argv, { cwd: root, encoding: "utf8" }).trim();
  }

  async function commit(state: string): Promise<string> {
    await writeFile(join(root, "result.txt"), state);
    git("add", "result.txt");
    git("commit", "--quiet", "--allow-empty", "-m", state);
    return git("rev-parse", "HEAD");
  }

  async function verify(baseSha: string, headSha: string, overrides: Partial<AcceptanceCriterion> = {}) {
    const verifier = new Verifier({ isCommandAllowed: argv => JSON.stringify(argv) === JSON.stringify(command) });
    const [evidence] = await verifier.verify({
      goalKind: "rsi", run: run({ baseSha, headSha }), cwd: root, criteria: [{ ...behavioralCheck, ...overrides }],
    });
    return evidence;
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "goal-rsi-proof-test-"));
    git("init", "--quiet");
    git("config", "user.name", "Verification Test");
    git("config", "user.email", "verification@example.test");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it.each(["red", "break"] as const)("proves %s on the recorded commits with separate worktrees", async kind => {
    const baseSha = await commit("broken");
    const headSha = await commit("fixed");
    await writeFile(join(root, "live-only.txt"), "ignored by isolated checkouts");
    const worktreesBefore = git("worktree", "list", "--porcelain");
    const evidence = await verify(baseSha, headSha, { kind });
    expect(EvidenceRecordSchema.parse(evidence)).toMatchObject({
      status: "passed", kind, exitCode: 0, observedSha: headSha, artifactPath: "scratch.txt",
      baselineProof: { sha: baseSha, exitCode: 1, matchedOutput: marker },
    });
    expect(evidence.summary).toContain(marker);
    expect(git("worktree", "list", "--porcelain")).toBe(worktreesBefore);
    expect(await readdir(root)).not.toContain("scratch.txt");
  });

  it("rejects a flat Red criterion expecting failure only on the candidate", async () => {
    const baseSha = await commit("broken");
    const headSha = await commit("broken");
    expect(await verify(baseSha, headSha, { expectedExitCode: 1, baselineExpectedExitCode: undefined, baselineExpectedOutput: undefined }))
      .toMatchObject({ status: "failed", reason: expect.stringMatching(/requires.*baseline/i) });
  });

  it.each([
    ["fixed", "fixed", /baseline.*exited with 0/i],
    ["setup", "fixed", /output did not contain/i],
    ["broken", "broken", /candidate.*exited with 1/i],
    ["dirty", "fixed", /tracked worktree/i],
    ["broken", "dirty", /tracked worktree/i],
    ["signal", "fixed", /did not exit normally/i],
  ] as const)("rejects a %s baseline and %s candidate when the proof fails", async (base, head, reason) => {
    const baseSha = await commit(base);
    const headSha = await commit(head);
    const worktreesBefore = git("worktree", "list", "--porcelain");
    expect(await verify(baseSha, headSha)).toMatchObject({ status: "failed", reason: expect.stringMatching(reason) });
    expect(git("worktree", "list", "--porcelain")).toBe(worktreesBefore);
  });

  it("rejects a dirty execution index even with matching working files", async () => {
    const baseSha = await commit("broken");
    const headSha = await commit("fixed");
    await writeFile(join(root, "result.txt"), "staged change");
    git("add", "result.txt");
    await writeFile(join(root, "result.txt"), "fixed");
    expect(await verify(baseSha, headSha)).toMatchObject({ status: "failed", reason: expect.stringMatching(/tracked worktree/i) });
  });

  it.each([["timeout", "fixed"], ["broken", "timeout"]])("rejects a timeout on either revision (%s to %s)", async (base, head) => {
    const baseSha = await commit(base);
    const headSha = await commit(head);
    vi.spyOn(commands, "runCommand").mockImplementation((argv, options) =>
      commandRunner(argv, argv[0] === node ? { ...options, timeoutMs: 1000 } : options));
    expect(await verify(baseSha, headSha)).toMatchObject({ status: "failed", reason: expect.stringMatching(/timed out/i) });
  });
});

describe("Verifier required artifacts", () => {
  it("records the artifact as proof for the verified run", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-proof-"));
    await writeFile(join(root, "proof.txt"), "proof", "utf8");
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const evidence = await verifier.verify({
      run: run(),
      cwd: root,
      criteria: [criterion({ id: "ac1", command: [node, "-e", "process.exit(0)"], requiredArtifacts: ["proof.txt"] })],
    });
    expect(evidence[0]).toMatchObject({ status: "passed", artifactPath: "proof.txt", observedSha: HEAD_SHA });
    expect(evidence[0].summary).toContain(HEAD_SHA);
  });

  it("accepts an artifact that the verification command itself produces", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-proof-"));
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const command = [node, "-e", "require('node:fs').writeFileSync('proof.txt', 'proof')"];
    const evidence = await verifier.verify({
      run: run(),
      cwd: root,
      criteria: [criterion({ id: "ac1", command, requiredArtifacts: ["proof.txt"] })],
    });
    expect(evidence[0]).toMatchObject({ status: "passed", artifactPath: "proof.txt" });
  });

  it("fails a criterion whose artifact is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-proof-"));
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const evidence = await verifier.verify({
      run: run(),
      cwd: root,
      criteria: [criterion({ id: "ac1", command: [node, "-e", "process.exit(0)"], requiredArtifacts: ["missing.txt"] })],
    });
    expect(evidence[0].status).toBe("failed");
    expect(evidence[0].reason).toMatch(/missing/i);
  });

  it("fails a criterion whose artifact escapes the worktree", async () => {
    const root = await mkdtemp(join(tmpdir(), "goal-proof-"));
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const evidence = await verifier.verify({
      run: run(),
      cwd: root,
      criteria: [criterion({ id: "ac1", command: [node, "-e", "process.exit(0)"], requiredArtifacts: ["../outside.txt"] })],
    });
    expect(evidence[0].status).toBe("failed");
    expect(evidence[0].reason).toMatch(/escapes the worktree/i);
  });
});

describe("Verifier independent review", () => {
  const reviewCriterion = criterion({ id: "ac_review", kind: "independent_review" });

  it("passes a criterion the reviewer reported as passed", async () => {
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const evidence = await verifier.verify({
      run: run(),
      cwd: "/tmp",
      criteria: [reviewCriterion],
      reviewer: async () => 'PASS\n{"criteria":[{"id":"ac_review","status":"passed","evidence":"the diff matches the spec"}]}',
    });
    expect(evidence[0]).toMatchObject({ status: "passed", kind: "review", observedSha: HEAD_SHA });
    expect(evidence[0].summary).toContain("the diff matches the spec");
  });

  it("fails a criterion the reviewer reported as failed", async () => {
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const evidence = await verifier.verify({
      run: run(),
      cwd: "/tmp",
      criteria: [reviewCriterion],
      reviewer: async () => 'FAIL\n{"criteria":[{"id":"ac_review","status":"failed","evidence":"the diff is incomplete"}]}',
    });
    expect(evidence[0].status).toBe("failed");
    expect(evidence[0].summary).toContain("the diff is incomplete");
  });

  it("keeps a criterion the reviewer never reported as not_run", async () => {
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const evidence = await verifier.verify({
      run: run(),
      cwd: "/tmp",
      criteria: [reviewCriterion],
      reviewer: async () => 'PASS\n{"criteria":[]}',
    });
    expect(evidence[0]).toMatchObject({ status: "not_run" });
    expect(evidence[0].reason).toMatch(/did not report/i);
  });

  it("fails the review when it answers a different goal", async () => {
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const evidence = await verifier.verify({
      run: run(),
      cwd: "/tmp",
      criteria: [reviewCriterion],
      reviewer: async () => 'PASS\n{"criteria":[{"id":"ac_of_another_goal","status":"passed","evidence":"x"}]}',
    });
    expect(evidence[0].status).not.toBe("passed");
    expect(evidence[0].reason).toMatch(/do not belong to this goal/i);
  });

  it("keeps an unavailable reviewer as a manual not_run", async () => {
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const evidence = await verifier.verify({ run: run(), cwd: "/tmp", criteria: [reviewCriterion] });
    expect(evidence[0]).toMatchObject({ status: "not_run" });
    expect(evidence[0].reason).toMatch(/reviewer unavailable/i);
  });

  it("runs the reviewer once for every review criterion of a goal", async () => {
    let calls = 0;
    const verifier = new Verifier({ isCommandAllowed: allowed });
    await verifier.verify({
      run: run(),
      cwd: "/tmp",
      criteria: [criterion({ id: "ac_review_1", kind: "independent_review" }), criterion({ id: "ac_review_2", kind: "independent_review" })],
      reviewer: async () => {
        calls += 1;
        return 'PASS\n{"criteria":[{"id":"ac_review_1","status":"passed","evidence":"one"},{"id":"ac_review_2","status":"passed","evidence":"two"}]}';
      },
    });
    expect(calls).toBe(1);
  });

  it("keeps two goals apart when each is reviewed on its own criteria", async () => {
    const verifier = new Verifier({ isCommandAllowed: allowed });
    const goalOne = await verifier.verify({
      run: run({ id: "run_a", goalId: "goal_a" }),
      cwd: "/tmp",
      criteria: [criterion({ id: "ac_a", kind: "independent_review" })],
      reviewer: async () => 'PASS\n{"criteria":[{"id":"ac_a","status":"passed","evidence":"goal a"}]}',
    });
    const goalTwo = await verifier.verify({
      run: run({ id: "run_b", goalId: "goal_b" }),
      cwd: "/tmp",
      criteria: [criterion({ id: "ac_b", kind: "independent_review" })],
      reviewer: async () => 'PASS\n{"criteria":[{"id":"ac_a","status":"passed","evidence":"goal a"}]}',
    });
    expect(goalOne[0]).toMatchObject({ status: "passed", goalId: "goal_a", runId: "run_a" });
    expect(goalTwo[0].status).not.toBe("passed");
    expect(goalTwo[0]).toMatchObject({ goalId: "goal_b", runId: "run_b" });
  });
});
