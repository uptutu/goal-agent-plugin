import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcceptanceCriterion, EvidenceRecord, GoalRecord, WorkflowRun } from "../../shared/model";
import { GitDelivery } from "../delivery/github";
import { hasRsiBaselineExpectation, isRequiredRsiBehavioralCheck } from "../rsi/policy";
import { redact, runCommand } from "../security/command";
import { checkRequiredArtifacts } from "./artifacts";
import { evaluateReview } from "./review";

export type VerifyInput = {
  run: WorkflowRun; criteria: AcceptanceCriterion[]; cwd?: string; goalKind?: GoalRecord["kind"];
  assertVerifiedTree?: () => Promise<void>;
  unavailable?: Record<string, string>; reviewer?: (input: { run: WorkflowRun; cwd?: string }) => Promise<string>;
};

type EvidenceKind = EvidenceRecord["kind"];

const COMMAND_KINDS: AcceptanceCriterion["kind"][] = ["objective_gate", "red", "break", "real_use"];
const COMMIT_SHA = /^[a-f0-9]{40}$/;

const REPORT_COMMAND_EXIT = `
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const [exitFile, command, ...args] = process.argv.slice(1);
const result = spawnSync(command, args, { stdio: "inherit" });
if (result.error) throw result.error;
if (result.status === null) {
  console.error("Command terminated by signal " + result.signal);
  process.exitCode = 1;
} else {
  writeFileSync(exitFile, String(result.status));
}
`;

function evidenceKind(criterion: AcceptanceCriterion): EvidenceKind {
  if (criterion.kind === "objective_gate") return "command";
  if (criterion.kind === "independent_review") return "review";
  return criterion.kind;
}

export class Verifier {
  private isCommandAllowed: (argv: string[]) => boolean;
  constructor(options: { isCommandAllowed?: (argv: string[]) => boolean } = {}) {
    this.isCommandAllowed = options.isCommandAllowed ?? (() => false);
  }

  async verify(input: VerifyInput): Promise<EvidenceRecord[]> {
    const evidence: EvidenceRecord[] = [];
    const reviewCriteria = input.criteria.filter((criterion) => criterion.kind === "independent_review");
    let review: Awaited<ReturnType<Verifier["runReviewer"]>> | undefined;
    const objectiveCriteria = input.criteria.filter(criterion => criterion.kind !== "independent_review");
    for (const criterion of [...objectiveCriteria, ...reviewCriteria]) {
      const base: Omit<EvidenceRecord, "status"> = {
        schemaVersion: 1 as const, id: randomUUID(), goalId: input.run.goalId, runId: input.run.id,
        kind: evidenceKind(criterion), label: criterion.description, criterionId: criterion.id,
        command: criterion.command?.length ? criterion.command : undefined, required: criterion.required,
        observedSha: input.run.headSha, createdAt: new Date().toISOString(), summary: criterion.description,
      };
      if (input.unavailable?.[criterion.id]) {
        evidence.push({ ...base, status: "not_run", reason: input.unavailable[criterion.id] });
        continue;
      }
      if (COMMAND_KINDS.includes(criterion.kind)) {
        if (!criterion.command?.length || !input.cwd) {
          evidence.push({ ...base, status: "not_run", reason: "No trusted command or worktree configured" });
        } else if (!this.isCommandAllowed(criterion.command)) {
          evidence.push({ ...base, status: "not_run", reason: "Command is not in the trusted verification profile" });
        } else if (input.goalKind === "rsi" && isRequiredRsiBehavioralCheck(criterion)) {
          evidence.push({ ...base, ...await this.verifyRsiBehavior(criterion, criterion.command, input.cwd, input.run) });
        } else {
          try {
            await input.assertVerifiedTree?.();
            const result = await runCommand(criterion.command, { cwd: input.cwd });
            await input.assertVerifiedTree?.();
            const output = `${result.stdout}\n${result.stderr}`.slice(-4000) || `Exit ${result.exitCode}`;
            // Required artifacts are checked after the command ran: a verification command may
            // itself produce the artifact that proves the criterion.
            const artifacts = await this.checkArtifacts(criterion, input.cwd);
            if (!artifacts.ok) {
              evidence.push({ ...base, status: artifacts.status, exitCode: result.exitCode, summary: `${output}\n${artifacts.reason}`, reason: artifacts.reason });
              continue;
            }
            const expected = criterion.expectedExitCode;
            const passed = !result.timedOut && result.exitCode === expected;
            evidence.push({
              ...base,
              status: passed ? "passed" : "failed",
              exitCode: result.exitCode,
              summary: `${output}\n${this.artifactSummary(artifacts.artifacts, input.run.headSha)}`,
              artifactPath: artifacts.artifacts[0],
              reason: passed ? undefined : result.timedOut ? "Verification command timed out" : `Command exited with ${result.exitCode}, expected ${expected}`,
            });
          } catch (error) {
            evidence.push({ ...base, status: "failed", summary: String(error) });
          }
        }
      } else if (criterion.kind === "independent_review") {
        if (evidence.some(item => item.kind !== "review" && item.required && item.status !== "passed")) {
          evidence.push({ ...base, status: "not_run", reason: "Required checks must pass before independent review" });
          continue;
        }
        review ??= await this.runReviewer(input, reviewCriteria);
        const result = review.results.get(criterion.id);
        if (!review.available) {
          evidence.push({ ...base, status: "not_run", reason: review.reason ?? "Independent reviewer unavailable" });
        } else {
          const artifacts = await this.checkArtifacts(criterion, input.cwd);
          if (!artifacts.ok) {
            evidence.push({ ...base, status: artifacts.status, summary: `${criterion.description}\n${artifacts.reason}`, reason: artifacts.reason });
            continue;
          }
          if (!result) {
            evidence.push({ ...base, status: "not_run", reason: review.reason ?? "Independent review reported no result for this criterion" });
          } else if (result.status === "passed") {
            evidence.push({ ...base, status: "passed", summary: `${criterion.description}\n${result.evidence}\n${this.artifactSummary(artifacts.artifacts, input.run.headSha)}`, artifactPath: artifacts.artifacts[0] });
          } else if (result.status === "failed") {
            evidence.push({ ...base, status: "failed", summary: `${criterion.description}\n${result.evidence || review.reason || "Independent review failed"}`, reason: result.reason ?? review.reason, artifactPath: artifacts.artifacts[0] });
          } else {
            evidence.push({ ...base, status: "not_run", summary: `${criterion.description}\n${result.evidence || result.reason || "Independent review was blocked"}`, reason: result.reason ?? "Independent review was blocked", artifactPath: artifacts.artifacts[0] });
          }
        }
      } else {
        evidence.push({ ...base, status: "not_run", reason: "Manual evidence not supplied" });
      }
    }
    return evidence;
  }

  private async verifyRsiBehavior(
    criterion: AcceptanceCriterion, command: string[], cwd: string, run: WorkflowRun,
  ): Promise<Pick<EvidenceRecord, "status" | "reason" | "summary" | "exitCode" | "artifactPath" | "baselineProof">> {
    const { baseSha, headSha } = run;
    const fail = (reason: string, output = "", exitCode?: number) => ({
      status: "failed" as const, reason, summary: `${reason}\n${output}`, exitCode,
    });
    if (!hasRsiBaselineExpectation(criterion)) {
      return fail("RSI Red or Break requires an expected nonzero baseline exit code, a baseline output substring, and a zero candidate exit code");
    }
    if (!baseSha || !headSha || !COMMIT_SHA.test(baseSha) || !COMMIT_SHA.test(headSha) || baseSha === headSha) {
      return fail("RSI Red or Break requires distinct recorded base and candidate commits");
    }
    try {
      await assertTrackedTree(cwd, headSha);
      const baseline = await this.verifyRsiRevision(cwd, baseSha, command, "Recorded baseline");
      const baselineSummary = `Recorded baseline ${baseSha} exited with ${baseline.exitCode}\n${baseline.output}`;
      if (baseline.exitCode !== criterion.baselineExpectedExitCode) {
        return fail(`Recorded baseline command exited with ${baseline.exitCode}, expected ${criterion.baselineExpectedExitCode}`, baselineSummary);
      }
      if (!baseline.stdout.includes(criterion.baselineExpectedOutput) && !baseline.stderr.includes(criterion.baselineExpectedOutput)) {
        return fail("Recorded baseline command output did not contain the expected substring", baselineSummary);
      }
      const candidate = await this.verifyRsiRevision(cwd, headSha, command, "Candidate", criterion);
      const summary = `${baselineSummary}\nCandidate ${headSha} exited with ${candidate.exitCode}\n${candidate.output}`;
      if (candidate.exitCode !== 0) return fail(`Candidate command exited with ${candidate.exitCode}, expected 0`, summary, candidate.exitCode);
      const artifacts = candidate.artifacts;
      if (!artifacts.ok) return fail(artifacts.reason, summary, candidate.exitCode);
      await assertTrackedTree(cwd, headSha);
      return {
        status: "passed", exitCode: candidate.exitCode, summary: `${summary}\n${this.artifactSummary(artifacts.artifacts, headSha)}`,
        artifactPath: artifacts.artifacts[0],
        baselineProof: { sha: baseSha, exitCode: baseline.exitCode, matchedOutput: criterion.baselineExpectedOutput },
      };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  private async verifyRsiRevision(source: string, sha: string, command: string[], phase: string, criterion?: AcceptanceCriterion) {
    const root = await mkdtemp(join(tmpdir(), "goal-rsi-proof-"));
    const cwd = join(root, "worktree");
    const exitFile = join(root, "exit-code");
    try {
      const add = await runCommand(["git", "-c", `core.hooksPath=${join(root, "hooks")}`, "worktree", "add", "--detach", cwd, sha], { cwd: source });
      if (add.timedOut || add.exitCode !== 0) {
        await runCommand(["git", "worktree", "remove", "--force", cwd], { cwd: source });
        throw new Error(`${phase} checkout of ${sha} failed: ${add.stderr}`);
      }
      try {
        await assertTrackedTree(cwd, sha);
        const result = await runCommand([process.execPath, "--input-type=commonjs", "--eval", REPORT_COMMAND_EXIT, "--", exitFile, ...command], { cwd, exactStdout: true });
        await assertTrackedTree(cwd, sha);
        if (result.timedOut) throw new Error(`${phase} verification command timed out`);
        if (result.exitCode !== 0) throw new Error(`${phase} verification command did not exit normally: ${result.stderr.slice(-4000)}`);
        const exitCode = Number(await readFile(exitFile, "utf8"));
        const stdout = redact(result.stdout);
        const { stderr } = result;
        const artifacts = criterion && exitCode === 0 ? await this.checkArtifacts(criterion, cwd) : { ok: true as const, artifacts: [] };
        return { exitCode, stdout, stderr, output: `${stdout}\n${stderr}`.slice(-4000), artifacts };
      } finally {
        const remove = await runCommand(["git", "worktree", "remove", "--force", cwd], { cwd: source });
        if (remove.timedOut || remove.exitCode !== 0) throw new Error(`${phase} verification worktree cleanup failed: ${remove.stderr}`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  private artifactSummary(artifacts: string[], headSha?: string): string {
    if (!artifacts.length) return "";
    return `Artifacts verified against HEAD ${headSha ?? "unknown"}: ${artifacts.join(", ")}`;
  }

  private async checkArtifacts(criterion: AcceptanceCriterion, cwd?: string): Promise<{ ok: true; artifacts: string[] } | { ok: false; status: "failed" | "not_run"; reason: string }> {
    if (!criterion.requiredArtifacts.length) return { ok: true, artifacts: [] };
    if (!cwd) return { ok: false, status: "not_run", reason: "No worktree configured to check required artifacts" };
    const result = await checkRequiredArtifacts(cwd, criterion.requiredArtifacts);
    return result.ok ? result : { ok: false, status: "failed", reason: result.reason };
  }

  private async runReviewer(input: VerifyInput, criteria: AcceptanceCriterion[]): Promise<{ available: boolean; results: Map<string, { status: "passed" | "failed" | "blocked"; evidence: string; reason?: string }>; reason?: string }> {
    const empty = new Map<string, { status: "passed" | "failed" | "blocked"; evidence: string; reason?: string }>();
    if (!criteria.length) return { available: true, results: empty };
    if (!input.reviewer) {
      return { available: false, results: empty, reason: "Independent reviewer unavailable" };
    }
    try {
      const raw = await input.reviewer({ run: input.run, cwd: input.cwd });
      const evaluation = evaluateReview(raw, criteria);
      return { available: true, results: evaluation.results, reason: evaluation.reason };
    } catch (error) {
      for (const criterion of criteria) empty.set(criterion.id, { status: "failed", evidence: "", reason: String(error) });
      return { available: true, results: empty, reason: String(error) };
    }
  }
}

async function assertTrackedTree(cwd: string, sha: string): Promise<void> {
  const head = await new GitDelivery({ cwd }).headSha();
  const status = await runCommand(["git", "status", "--porcelain", "--untracked-files=no", "--ignore-submodules=none"], { cwd });
  if (status.timedOut || status.exitCode !== 0) throw new Error(`Cannot inspect tracked worktree at ${sha}: ${status.stderr}`);
  if (head !== sha || status.stdout) throw new Error(`Tracked worktree does not match recorded commit ${sha}`);
}
