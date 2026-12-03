export type ClarificationPhase = "idle" | "generating" | "answering" | "understanding" | "ready" | "blocked";

export type ClarificationStateInput = {
  status: string;
  clarificationPhase?: ClarificationPhase;
  questionnaire?: unknown;
  clarificationQuestions?: string[];
  restatement?: string | null;
  resumeStatus?: string | null;
};

export type ClarificationState = {
  phase: ClarificationPhase;
  busy: boolean;
} | null;

const terminalStatuses = new Set(["canceled", "rejected", "merged"]);

export function clarificationState(goal: ClarificationStateInput): ClarificationState {
  if (terminalStatuses.has(goal.status)) return null;
  if (goal.status === "awaiting-confirmation") return { phase: "ready", busy: false };
  if (goal.status === "blocked" && goal.clarificationPhase === "blocked") {
    return { phase: "blocked", busy: false };
  }
  if (goal.status !== "clarifying") return null;

  const phase = goal.clarificationPhase ?? "idle";
  const legacyHasQuestions = Boolean(goal.questionnaire) || Boolean(goal.clarificationQuestions?.length);
  const effectivePhase = phase === "idle" && (legacyHasQuestions || Boolean(goal.restatement?.trim())) ? "answering" : phase;
  return { phase: effectivePhase, busy: effectivePhase === "generating" || effectivePhase === "understanding" };
}

export function clarificationPollInterval(goals: Array<Pick<ClarificationStateInput, "status" | "clarificationPhase" | "questionnaire" | "clarificationQuestions" | "restatement">>): number {
  return goals.some((goal) =>
    goal.status === "clarifying" &&
    ["generating", "understanding"].includes(clarificationState(goal)?.phase ?? ""),
  ) ? 2_000 : 15_000;
}
