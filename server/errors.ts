export type ErrorCode =
  | "STATE_DIR_REQUIRED" | "STATE_CORRUPT" | "INVALID_STATE_KEY" | "INVALID_TRANSITION"
  | "INVALID_SPEC" | "INVALID_INPUT" | "INVALID_QUESTIONNAIRE" | "INVALID_ANSWERS" | "BOUNDARY_VIOLATION" | "VERIFICATION_FAILED"
  | "HEAD_CHANGED" | "CHECKS_FAILED" | "EFFECT_UNKNOWN" | "NOT_FOUND" | "PERMISSION_REQUIRED" | "GOAL_CHANGED" | "WORKFLOW_NOT_READY";

export class DomainError extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
    this.name = "DomainError";
  }
}
