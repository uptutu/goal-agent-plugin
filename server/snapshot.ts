import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import type { GoalSnapshot, RunSummary } from "../shared/snapshot";

/**
 * The daemon sets PASEO_HOME for plugin processes, so the plugin reads the same
 * state the loop writes without a second copy. Read-only: the console must not
 * be able to mutate the queue behind the gates' back.
 */
// The skeleton reads the checkout's dev state, because that is where the loop
// writes today. A deployment overrides it with the plugin's `state` setting;
// once the loop owns a home under the daemon's own PASEO_HOME this constant
// disappears.
const SKELETON_STATE_DIR = "/root/projects/paseo/.dev/paseo-home";

function goalHome(override?: string): string {
  const explicit = override?.trim();
  if (explicit) return explicit;
  const env = process.env.GOAL_AGENT_STATE_DIR?.trim();
  if (env) return env;
  return SKELETON_STATE_DIR;
}

function readJsonDir<T>(dir: string): T[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      try {
        return [JSON.parse(readFileSync(join(dir, name), "utf8")) as T];
      } catch {
        // A half-written record must not take the whole screen down.
        return [];
      }
    });
}

type StoredGoal = {
  id: string;
  owner?: string | null;
  status: string;
  goalText?: string;
  source?: { kind?: string; number?: number };
  spec?: {
    goal?: string;
    acceptance_criteria?: Array<{
      id: string;
      criterion: string;
      verification?: { kind?: string; command?: string };
    }>;
    boundaries?: { allow_paths?: string[]; forbid_paths?: string[] };
  };
  mergedSha?: string | null;
  createdAt?: string;
};

type StoredProposal = {
  id: string;
  owner?: string | null;
  status: string;
  proposal: {
    title: string;
    risk: string;
    evidenceKind: string;
    evidence: string[];
    impact?: { surface?: string };
  };
};

type StoredEvidence = {
  goalId: string;
  gates?: Array<{ name?: string; command?: string; acId?: string; exitCode?: number; passed?: boolean }>;
  rounds?: Array<{ round: string; roundIndex?: number; output?: string }>;
  verdict?: {
    gatesPassed?: boolean;
    allRoundsPass?: boolean;
    stoppedBecause?: string;
  };
};

function toRunSummary(evidence: StoredEvidence): RunSummary {
  const gates = (evidence.gates ?? [])
    .filter((gate) => gate.name !== "diff")
    .map((gate) => ({
      label: gate.acId ?? gate.name ?? "gate",
      command: gate.command ?? gate.name ?? "",
      exitCode: gate.exitCode ?? -1,
      passed: gate.passed ?? false,
    }));
  const rounds = (evidence.rounds ?? [])
    .filter((round) => round.round === "verify")
    .map((round) => ({
      round: round.roundIndex ?? 0,
      passed: /结论\s*[:：]\s*PASS/.test(round.output ?? ""),
    }));
  return {
    goalId: evidence.goalId,
    gates,
    rounds,
    gatesPassed: evidence.verdict?.gatesPassed ?? false,
    allRoundsPass: evidence.verdict?.allRoundsPass ?? false,
    stoppedBecause: evidence.verdict?.stoppedBecause ?? null,
  };
}

export function readSnapshot(options: { stateDir?: string } = {}): GoalSnapshot {
  const home = goalHome(options.stateDir);

  const goals = readJsonDir<StoredGoal>(join(home, "goals")).map((goal) => ({
    id: goal.id,
    owner: goal.owner ?? null,
    status: goal.status,
    title: goal.spec?.goal ?? goal.goalText ?? goal.id,
    source: goal.source?.kind ? `${goal.source.kind}#${goal.source.number ?? "?"}` : null,
    acceptance: (goal.spec?.acceptance_criteria ?? []).map((criterion) => ({
      id: criterion.id,
      criterion: criterion.criterion,
      kind: criterion.verification?.kind === "llm_review" ? ("llm_review" as const) : ("objective_gate" as const),
      command: criterion.verification?.command ?? null,
    })),
    allowPaths: goal.spec?.boundaries?.allow_paths ?? [],
    forbidPaths: goal.spec?.boundaries?.forbid_paths ?? [],
    mergedSha: goal.mergedSha ?? null,
    createdAt: goal.createdAt ?? null,
  }));

  const proposals = readJsonDir<StoredProposal>(join(home, "proposals")).map((proposal) => ({
    id: proposal.id,
    owner: proposal.owner ?? null,
    status: proposal.status,
    title: proposal.proposal.title,
    evidenceKind: proposal.proposal.evidenceKind,
    surface: proposal.proposal.impact?.surface ?? "unknown",
    risk: proposal.proposal.risk,
    evidence: proposal.proposal.evidence ?? [],
  }));

  const runs = readdirSyncRuns(home).map((evidence) => toRunSummary(evidence));

  const loopStatePath = join(home, "loop", "state.json");
  const loopState = existsSync(loopStatePath)
    ? (JSON.parse(readFileSync(loopStatePath, "utf8")) as Record<string, unknown>)
    : {};
  const pidPath = join(home, "loop", "loop.pid");
  const pid = existsSync(pidPath) ? Number(readFileSync(pidPath, "utf8").trim()) || null : null;
  const running = (() => {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  })();

  return {
    home,
    goals,
    proposals,
    runs,
    loop: {
      running,
      pid,
      lastTickAt: (loopState.lastTickAt as string) ?? null,
      lastIntakeAt: (loopState.lastIntakeAt as string) ?? null,
      lastRsiAt: (loopState.lastRsiAt as string) ?? null,
      builds: Number(loopState.builds ?? 0),
      merges: Number(loopState.merges ?? 0),
      proposals: Number(loopState.proposals ?? 0),
    },
    readAt: new Date().toISOString(),
  };
}

function readdirSyncRuns(home: string): StoredEvidence[] {
  const dir = join(home, "goal-runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const path = join(dir, entry.name, "evidence.json");
      if (!existsSync(path)) return [];
      try {
        return [JSON.parse(readFileSync(path, "utf8")) as StoredEvidence];
      } catch {
        return [];
      }
    });
}
