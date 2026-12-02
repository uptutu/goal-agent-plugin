import { describe, expect, it } from "vitest";

import { foldsToSingleColumn, layoutModeFor, usesBottomBar, usesIconRail } from "./responsive";

describe("container responsive modes", () => {
  it.each([
    [1440, "wide", false, false],
    [1081, "wide", false, false],
    [1080, "tablet", true, false],
    [1000, "tablet", true, false],
    [821, "tablet", true, false],
    [820, "compact", true, false],
    [621, "compact", true, false],
    [620, "mobile", false, true],
    [390, "mobile", false, true],
    [320, "mobile", false, true],
  ] as const)("maps %i px to %s navigation", (width, mode, iconRail, bottomBar) => {
    expect(layoutModeFor(width)).toBe(mode);
    expect(usesIconRail(mode)).toBe(iconRail);
    expect(usesBottomBar(mode)).toBe(bottomBar);
    expect(foldsToSingleColumn(mode)).toBe(width <= 820);
  });
});
