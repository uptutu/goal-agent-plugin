import { describe, expect, it } from "vitest";
import { runCommand } from "./command";
import { Verifier } from "../verification/verifier";
import type { AcceptanceCriterion, WorkflowRun } from "../../shared/model";
import { WorkflowRunSchema } from "../../shared/model";

const run: WorkflowRun = WorkflowRunSchema.parse({ schemaVersion: 1, id: "run1", goalId: "goal1", attempt: 1, status: "running", headSha: "a".repeat(40), agentIds: [], plan: [], startedAt: "2026-12-01T00:00:00.000Z", currentStep: "verify" });
const criteria: AcceptanceCriterion[] = [{ id: "ac1", description: "tests", kind: "objective_gate", command: [process.execPath, "-e", "process.exit(1)"], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true }];

describe("command execution", () => {
  it("preserves machine-readable paths and refuses incomplete output", async () => {
    const command = [process.execPath, "-e", "process.stdout.write('token=fixture\\0private.txt\\0')"];
    expect((await runCommand(command, { exactStdout: true })).stdout.split("\0")).toEqual(["token=fixture", "private.txt", ""]);
    await expect(runCommand(command, { exactStdout: true, maxOutputBytes: 8 })).rejects.toThrow(/exceeded the limit/);
  });
  it("uses argv without a shell", async () => {
    const result = await runCommand([process.execPath, "-e", "process.stdout.write('ok')"]);
    expect(result).toMatchObject({ exitCode: 0, stdout: "ok" });
  });
  it("kills timed out process groups", async () => {
    const result = await runCommand([process.execPath, "-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 30 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  });
  it("redacts credentials", async () => {
    const result = await runCommand([process.execPath, "-e", "console.log('token=secret password=hunter2')"]);
    expect(result.stdout).not.toContain("secret");
    expect(result.stdout).not.toContain("hunter2");
  });
});

describe("Verifier", () => {
  it("does not execute model-authored commands outside the trusted profile", async () => {
    const evidence = await new Verifier({ isCommandAllowed: () => false }).verify({ run, criteria, cwd: "/tmp" });
    expect(evidence[0]).toMatchObject({ status: "not_run", reason: expect.stringMatching(/trusted/i) });
  });
  it("binds failed evidence to the observed head", async () => {
    const evidence = await new Verifier({ isCommandAllowed: (argv) => argv[0] === process.execPath }).verify({ run, criteria, cwd: "/tmp" });
    expect(evidence[0]).toMatchObject({ status: "failed", observedSha: run.headSha, required: true });
  });
  it("records unavailable checks as not_run with a reason", async () => {
    const evidence = await new Verifier({ isCommandAllowed: (argv) => argv[0] === process.execPath }).verify({ run, criteria: [{ ...criteria[0], id: "ac2", kind: "real_use", command: [] }], unavailable: { ac2: "No browser" } });
    expect(evidence[0]).toMatchObject({ status: "not_run", reason: "No browser" });
  });
  it("treats malformed independent review as failure", async () => {
    const evidence = await new Verifier({ isCommandAllowed: (argv) => argv[0] === process.execPath }).verify({ run, criteria: [{ ...criteria[0], kind: "independent_review", command: [] }], reviewer: async () => "looks fine" });
    expect(evidence[0].status).toBe("failed");
  });
  it("does not accept a negated review verdict", async () => {
    const evidence = await new Verifier({ isCommandAllowed: (argv) => argv[0] === process.execPath }).verify({ run, criteria: [{ ...criteria[0], kind: "independent_review", command: [] }], reviewer: async () => "This is not PASS" });
    expect(evidence[0].status).toBe("failed");
  });
});
