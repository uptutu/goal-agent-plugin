import { describe, expect, it } from "vitest";
import { goalCreateRpc, goalAnswerRpc, goalConfirmRpc, goalActionRpc, goalProposeRpc, riskApprovalRpc } from "./rpc";
import { settingsReadRpc, settingsSaveRpc } from "./settings-rpc";

describe("RPC contracts", () => {
  it("uses SDK-valid lowercase RPC names", () => {
    for (const rpc of [goalCreateRpc, goalAnswerRpc, goalConfirmRpc, goalActionRpc, goalProposeRpc, riskApprovalRpc, settingsReadRpc, settingsSaveRpc]) {
      expect(rpc.name).toMatch(/^[a-z][a-z0-9._-]*$/);
    }
  });
});
