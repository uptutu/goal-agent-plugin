import { describe, expect, it } from "vitest";

import { clarificationPollInterval, clarificationState } from "./clarification-state";

describe("clarification state", () => {
  it("keeps terminal status ahead of a stale in-progress phase", () => {
    expect(clarificationState({ status: "canceled", clarificationPhase: "generating" })).toBeNull();
    expect(clarificationState({ status: "rejected", clarificationPhase: "understanding" })).toBeNull();
    expect(clarificationState({ status: "merged", clarificationPhase: "ready" })).toBeNull();
  });

  it("treats questions on legacy idle records as answerable", () => {
    expect(clarificationState({ status: "clarifying", clarificationPhase: "idle", clarificationQuestions: ["Which format?"] }))
      .toEqual({ phase: "answering", busy: false });
    expect(clarificationState({ status: "clarifying", questionnaire: { questions: [] } }))
      .toEqual({ phase: "answering", busy: false });
  });

  it("treats a legacy idle rework with a restatement as answerable", () => {
    expect(clarificationState({ status: "clarifying", clarificationPhase: "idle", restatement: "Revise the proposal" }))
      .toEqual({ phase: "answering", busy: false });
    expect(clarificationState({ status: "clarifying", clarificationPhase: "idle" }))
      .toEqual({ phase: "idle", busy: false });
  });

  it("shows ready only when the goal awaits confirmation", () => {
    expect(clarificationState({ status: "awaiting-confirmation", clarificationPhase: "ready" }))
      .toEqual({ phase: "ready", busy: false });
    expect(clarificationState({ status: "running", clarificationPhase: "ready" })).toBeNull();
  });

  it("shows clarification failures only for clarification-blocked goals", () => {
    expect(clarificationState({ status: "blocked", clarificationPhase: "blocked" }))
      .toEqual({ phase: "blocked", busy: false });
    expect(clarificationState({ status: "blocked", clarificationPhase: "answering", resumeStatus: "clarifying" })).toBeNull();
    expect(clarificationState({ status: "blocked", clarificationPhase: "answering" })).toBeNull();
  });
});

describe("clarification polling interval", () => {
  it.each(["generating", "understanding"] as const)("polls every two seconds during %s", (clarificationPhase) => {
    expect(clarificationPollInterval([{ status: "clarifying", clarificationPhase }])).toBe(2_000);
  });

  it("keeps the normal interval when no clarification is in progress", () => {
    expect(clarificationPollInterval([{ status: "clarifying", clarificationPhase: "answering" }])).toBe(15_000);
    expect(clarificationPollInterval([{ status: "clarifying", clarificationPhase: "idle" }])).toBe(15_000);
    expect(clarificationPollInterval([{ status: "awaiting-confirmation", clarificationPhase: "ready" }])).toBe(15_000);
    expect(clarificationPollInterval([{ status: "canceled", clarificationPhase: "generating" }])).toBe(15_000);
    expect(clarificationPollInterval([])).toBe(15_000);
  });
});
