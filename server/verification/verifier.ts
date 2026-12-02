import { randomUUID } from "node:crypto";
import type { AcceptanceCriterion, EvidenceRecord, WorkflowRun } from "../../shared/model";
import { runCommand } from "../security/command";
import { checkRequiredArtifacts } from "./artifacts";
import { evaluateReview } from "./review";

export type VerifyInput = {
  run: WorkflowRun; criteria: AcceptanceCriterion[]; cwd?: string;
  assertVerifiedTree?: () => Promise<void>;
  unavailable?: Record<string, string>; reviewer?: (input: { run: WorkflowRun; cwd?: string }) => Promise<string>;
};

type EvidenceKind = EvidenceRecord["kind"];

const COMMAND_KINDS: AcceptanceCriterion["kind"][] = ["objective_gate", "red", "break", "real_use"];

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
