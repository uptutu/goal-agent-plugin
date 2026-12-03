import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The title of a Goal is cut at 35 characters, so the segmentation has to stop at the character
 * that decides the cut. A Goal description can be a megabyte long and the console reads the title
 * of every Goal in every snapshot, so a whole-string segmentation turns a cheap read into a
 * hundred-millisecond one.
 *
 * The test counts the segments the module actually asks for, with a segmenter that reports every
 * segment it produces.
 */
describe("goal title segmentation budget", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("segments only as far as the display budget", async () => {
    let produced = 0;
    class CountingSegmenter {
      constructor(_locale: string, _options: unknown) {}
      segment(text: string): { [Symbol.iterator]: () => Iterator<{ segment: string }> } {
        const points = Array.from(text);
        let index = 0;
        return {
          [Symbol.iterator]: () => ({
            next: () => {
              if (index >= points.length) return { done: true, value: undefined };
              const value = { segment: points[index++]! };
              produced += 1;
              return { done: false, value };
            },
          }),
        };
      }
    }
    vi.stubGlobal("Intl", { ...Intl, Segmenter: CountingSegmenter });
    vi.resetModules();
    const { truncateGoalTitle } = await import("./goal-title");

    const title = truncateGoalTitle("标".repeat(500_000));

    expect(title).toBe(`${"标".repeat(34)}…`);
    // One segment past the budget is enough to know that the title has to be shortened.
    expect(produced).toBe(36);
  });
});
