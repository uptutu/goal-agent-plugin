import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RsiOpportunitySchema, type RsiOpportunity } from "../shared/rsi-model";
import { StateStore } from "./state/store";
import { OpportunityService } from "./rsi/opportunities";
import { opportunityDecision } from "./rsi-api";

let store: StateStore;
const now = "2026-12-01T00:00:00.000Z";
const opportunity = RsiOpportunitySchema.parse({ schemaVersion: 1, id: "o1", projectId: "p1", dimension: "logic", type: "logic", title: "Fix", summary: "Bug", status: "proposed", evidence: [{ kind: "test", ref: "t", summary: "repro" }], paths: ["src/x.ts"], risk: "low", confidence: 0.8, value: 0.8, urgency: 0.5, effort: 0.3, goalAlignment: 0.8, evidenceAt: now, fingerprint: "fp", createdAt: now, updatedAt: now });
beforeEach(async () => { store = new StateStore(await mkdtemp(join(tmpdir(), "rsi-api-"))); });

describe("RSI API decisions", () => {
  it("requires a reason for opportunity rejection", async () => {
    await store.write("opportunities", opportunity.id, opportunity);
    await expect(opportunityDecision({ store, opportunities: new OpportunityService({ store, now: () => now }), opportunityId: "o1", decision: "reject", reason: "" })).rejects.toThrow(/reason/i);
  });
  it("hands an approved opportunity to execution", async () => {
    await store.write("opportunities", opportunity.id, opportunity);
    const executeOpportunity = vi.fn().mockResolvedValue({ id: "goal_1" });
    await opportunityDecision({ store, opportunities: new OpportunityService({ store, now: () => now }), opportunityId: "o1", decision: "approve", reason: "aligned", executeOpportunity });
    expect(executeOpportunity).toHaveBeenCalledWith(expect.objectContaining({ id: "o1", status: "approved" }));
  });
  it("records manual decisions as paseo-client", async () => {
    await store.write("opportunities", opportunity.id, opportunity);
    await opportunityDecision({ store, opportunities: new OpportunityService({ store, now: () => now }), opportunityId: "o1", decision: "approve", reason: "aligned" });
    expect((await store.list<{ actor: string; action: string }>("events")).find((event) => event.action === "rsi.opportunity.decision")).toMatchObject({ actor: "paseo-client", action: "rsi.opportunity.decision" });
  });
});
