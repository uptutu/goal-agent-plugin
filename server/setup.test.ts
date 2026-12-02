import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { suggestStateDir } from "./setup";

describe("suggestStateDir", () => {
  it("uses the Paseo home when the daemon sets one", () => {
    expect(suggestStateDir({ PASEO_HOME: "/srv/paseo/home" })).toBe("/srv/paseo/home/goal-agent-state");
  });

  it("falls back to the default Paseo home", () => {
    expect(suggestStateDir({})).toBe(join(homedir(), ".paseo", "goal-agent-state"));
  });
});
