import { describe, expect, it } from "vitest";

import {
  PROJECT_SCOPE_PREFIX,
  ProjectScopeSchema,
  isProjectScope,
  normalizeProjectScope,
  parseProjectScope,
  projectScope,
} from "./project";

describe("Project scope", () => {
  it("wraps a host Project id in a scope that cannot be mistaken for a Workspace id", () => {
    const scope = projectScope("proj_a");
    expect(scope).toBe(`${PROJECT_SCOPE_PREFIX}proj_a`);
    expect(scope.startsWith("wks")).toBe(false);
    expect(parseProjectScope(scope)).toBe("proj_a");
  });

  it("rejects a real Paseo Workspace id as a management scope", () => {
    expect(ProjectScopeSchema.safeParse("wks_a").success).toBe(false);
    expect(parseProjectScope("wks_a")).toBeNull();
    expect(isProjectScope("wks_a")).toBe(false);
    expect(isProjectScope("wks/opaque:id")).toBe(false);
  });

  it("rejects an empty or prefix-only scope", () => {
    expect(ProjectScopeSchema.safeParse("").success).toBe(false);
    expect(ProjectScopeSchema.safeParse(PROJECT_SCOPE_PREFIX).success).toBe(false);
    expect(parseProjectScope(PROJECT_SCOPE_PREFIX)).toBeNull();
  });

  it("is deterministic and round-trips even for ids that already carry the prefix", () => {
    expect(projectScope("proj_a")).toBe(projectScope("proj_a"));
    const doubled = projectScope(`${PROJECT_SCOPE_PREFIX}proj_a`);
    expect(parseProjectScope(doubled)).toBe(`${PROJECT_SCOPE_PREFIX}proj_a`);
  });

  it("normalizes a bare Project id and a scope to the same value", () => {
    expect(normalizeProjectScope("proj_a")).toBe(projectScope("proj_a"));
    expect(normalizeProjectScope(projectScope("proj_a"))).toBe(projectScope("proj_a"));
    expect(normalizeProjectScope("  proj_a  ")).toBe(projectScope("proj_a"));
  });

  it("rejects an empty Project id", () => {
    expect(() => projectScope("")).toThrow();
    expect(() => projectScope("   ")).toThrow();
  });
});
