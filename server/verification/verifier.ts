import { randomUUID } from "node:crypto";
import type { AcceptanceCriterion, EvidenceRecord, WorkflowRun } from "../../shared/model";
import { runCommand } from "../security/command";

export type VerifyInput = {
  run: WorkflowRun; criteria: AcceptanceCriterion[]; cwd?: string;
  unavailable?: Record<string, string>; reviewer?: (input: { run: WorkflowRun; cwd?: string }) => Promise<string>;
};

export class Verifier {
  private isCommandAllowed: (argv: string[]) => boolean;
  constructor(options: { isCommandAllowed?: (argv: string[]) => boolean } = {}) {
    this.isCommandAllowed = options.isCommandAllowed ?? (() => false);
  }

  async verify(input: VerifyInput): Promise<EvidenceRecord[]> {
    const evidence: EvidenceRecord[] = [];
    for (const criterion of input.criteria) {
      const base: Omit<EvidenceRecord, "status"> = {
        schemaVersion: 1 as const, id: randomUUID(), goalId: input.run.goalId, runId: input.run.id,
        kind: criterion.kind === "objective_gate" ? "command" : criterion.kind === "independent_review" ? "review" : criterion.kind, label: criterion.description,
        command: criterion.command?.length ? criterion.command : undefined, required: criterion.required,
        observedSha: input.run.headSha, createdAt: new Date().toISOString(), summary: criterion.description,
      };
      if (input.unavailable?.[criterion.id]) {
        evidence.push({ ...base, status: "not_run", reason: input.unavailable[criterion.id] });
      } else if (criterion.kind === "objective_gate") {
        if (!criterion.command?.length || !input.cwd) {
          evidence.push({ ...base, status: "not_run", reason: "No trusted command or worktree configured" });
        } else if (!this.isCommandAllowed(criterion.command)) {
          evidence.push({ ...base, status: "not_run", reason: "Command is not in the trusted verification profile" });
        } else {
          try {
            const result = await runCommand(criterion.command, { cwd: input.cwd });
            evidence.push({ ...base, status: result.exitCode === criterion.expectedExitCode ? "passed" : "failed", exitCode: result.exitCode, summary: `${result.stdout}\n${result.stderr}`.slice(-4000) || `Exit ${result.exitCode}`, artifactPath: undefined });
          } catch (error) {
            evidence.push({ ...base, status: "failed", summary: String(error) });
          }
        }
      } else if (criterion.kind === "independent_review") {
        if (!input.reviewer) evidence.push({ ...base, status: "not_run", reason: "Independent reviewer unavailable" });
        else {
          try {
            const result = await input.reviewer({ run: input.run, cwd: input.cwd });
            const verdict = result.match(/^\s*(PASS|FAIL|BLOCKED)\b/)?.[1];
            evidence.push({ ...base, status: verdict === "PASS" ? "passed" : "failed", summary: verdict ? result.slice(-4000) : "Unparseable independent review" });
          } catch (error) {
            evidence.push({ ...base, status: "failed", summary: String(error) });
          }
        }
      } else {
        evidence.push({ ...base, status: "not_run", reason: "Manual evidence not supplied" });
      }
    }
    return evidence;
  }
}
