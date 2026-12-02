import { describe, expect, it } from "vitest";
import { setupState } from "./setup-state";

describe("setupState", () => {
  it("asks for a state directory when the native document has none", () => {
    expect(setupState({ status: "ready", values: { stateDir: "" } })).toEqual({
      needsStateDir: true,
      stateDir: "",
    });
  });

  it("treats a whitespace-only state directory as missing", () => {
    expect(setupState({ status: "ready", values: { stateDir: "  " } })).toMatchObject({
      needsStateDir: true,
    });
  });

  it("stays quiet once the state directory is set", () => {
    expect(setupState({ status: "ready", values: { stateDir: "/srv/paseo/home/goal-agent-state" } })).toEqual({
      needsStateDir: false,
      stateDir: "/srv/paseo/home/goal-agent-state",
    });
  });

  it("gives no verdict while the native document is still loading", () => {
    expect(setupState({ status: "loading" })).toEqual({ needsStateDir: false, stateDir: "" });
  });
});
