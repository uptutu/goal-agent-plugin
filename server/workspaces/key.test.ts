import { describe, expect, it } from "vitest";
import { workspaceStateKey } from "./key";

describe("workspaceStateKey", () => {
  it("is deterministic, path-safe, and opaque", () => {
    const id = "wks/opaque:value";
    expect(workspaceStateKey(id)).toMatch(/^[a-f0-9]{64}$/);
    expect(workspaceStateKey(id)).not.toContain(id);
    expect(workspaceStateKey(id)).toBe(workspaceStateKey(id));
  });

  it("keeps distinct workspace ids distinct", () => {
    expect(workspaceStateKey("wks_a")).not.toBe(workspaceStateKey("wks_b"));
  });

  it("never turns traversal-shaped ids into paths", () => {
    for (const id of ["../secrets", "..", "a/b/c", "C:\\temp"]) {
      const key = workspaceStateKey(id);
      expect(key).toMatch(/^[a-f0-9]{64}$/);
      expect(key).not.toContain("/");
      expect(key).not.toContain("\\");
    }
  });

  it("rejects an empty workspace id", () => {
    let error: unknown;
    try {
      workspaceStateKey("");
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: "INVALID_INPUT" });
  });
});
