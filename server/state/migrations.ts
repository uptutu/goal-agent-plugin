import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { GoalRecordSchema, type GoalRecord } from "../../shared/model";
import { StateStore } from "./store";

export type MigrationReport = { goals: number; proposals: number; runs: number };

async function files(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  return (await readdir(dir)).filter((name) => name.endsWith(".json"));
}

export async function migrateLegacyState(root: string): Promise<MigrationReport> {
  const store = new StateStore(root);
  const report: MigrationReport = { goals: 0, proposals: 0, runs: 0 };
  for (const name of await files(join(root, "goals"))) {
    const legacy = JSON.parse(await readFile(join(root, "goals", name), "utf8"));
    const id = String(legacy.id ?? name.slice(0, -5));
    if (await store.read("goals", id)) continue;
    const spec = legacy.spec;
    const record: GoalRecord = GoalRecordSchema.parse({
      schemaVersion: 1, id, projectId: legacy.projectId ?? `legacy_${id}`, kind: legacy.kind ?? "maintenance",
      status: legacy.status === "pending-approval" ? "awaiting-confirmation" : legacy.status === "done" ? "merged" : legacy.status ?? "draft",
      rawInput: legacy.goalText ?? legacy.rawInput ?? spec?.goal ?? id, specRevision: legacy.spec ? 1 : 0,
      acceptance: spec?.acceptance_criteria?.map((item: { id: string; criterion: string; verification?: { command?: string } }) => ({
        id: item.id, description: item.criterion, kind: "objective_gate", command: item.verification?.command?.split(/\s+/) ?? [], expectedExitCode: 0, requiredArtifacts: [], appliesToPaths: [], required: true,
      })) ?? [],
      boundaries: { allowPaths: spec?.boundaries?.allow_paths ?? [], forbidPaths: spec?.boundaries?.forbid_paths ?? [] },
      riskLevel: legacy.riskLevel ?? "low", createdAt: legacy.createdAt ?? new Date(0).toISOString(),
      mergedSha: legacy.mergedSha ?? undefined,
    });
    await store.write("goals", id, record);
    report.goals++;
  }
  for (const name of await files(join(root, "proposals"))) {
    const id = name.slice(0, -5);
    if (!(await store.read("proposals", id))) {
      await store.write("proposals", id, JSON.parse(await readFile(join(root, "proposals", name), "utf8")));
      report.proposals++;
    }
  }
  const runsDir = join(root, "goal-runs");
  if (existsSync(runsDir)) {
    for (const entry of await readdir(runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(runsDir, entry.name, "evidence.json");
      if (!existsSync(path) || await store.read("legacy-runs", entry.name)) continue;
      await store.write("legacy-runs", entry.name, JSON.parse(await readFile(path, "utf8")));
      report.runs++;
    }
  }
  await store.write("meta", "schema", { schemaVersion: 1, migratedAt: new Date().toISOString(), ...report });
  return report;
}
