import { DomainError } from "../errors";

/**
 * How a clarification failure is described without leaking anything.
 *
 * A clarification run talks to a model, so its failures arrive in two shapes:
 *
 - A **domain failure**: the answer did not satisfy the protocol the plugin enforces. The message
   is written by this plugin and says what to fix, so it is kept.
 - An **external failure**: the provider, the transport or the agent itself failed. Its text is
   arbitrary — it can carry a request header, a token, the Goal text or a fragment of the model's
   answer. None of that text is stored on the Goal and none of it is written to the plugin log.
 *
 * The Goal record keeps a safe, actionable reason. The plugin log keeps the identifiers a person
 * needs to find the Goal plus a stable code and the error type.
 */

/** The code an external failure is recorded under. */
export const EXTERNAL_CLARIFICATION_CODE = "PROVIDER_ERROR";

/**
 * The reason an external failure is recorded with.
 *
 * It names what happened and what a person can do about it, and it carries no text from the
 * failure itself.
 */
export const EXTERNAL_CLARIFICATION_REASON =
  "Clarification stopped before the agent answered. The provider's own error is not stored in the Goal record. Retry the clarification with another agent or model.";

/** The longest reason a Goal record keeps. */
const MAX_REASON_LENGTH = 300;

/** Error type names that carry no free text and are safe to log. */
const SAFE_ERROR_TYPES = new Set([
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError", "AggregateError",
]);

export type ClarificationFailure = {
  /** A stable code: the domain error code, or `PROVIDER_ERROR`. */
  code: string;
  /** The reason stored on the Goal. Safe to show to a person. */
  blockedReason: string;
  /** The safe detail written to the plugin log. */
  logDetail: string;
};

/** The type of an unknown error, reduced to a name that carries no free text. */
function safeErrorType(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  return SAFE_ERROR_TYPES.has(name) ? name : "Error";
}

/**
 * Describes a failure that happened outside the plugin's own protocol checks: the model call, the
 * provider, the transport. Only the type survives, never the message.
 */
export function externalClarificationFailure(error: unknown): ClarificationFailure {
  return {
    code: EXTERNAL_CLARIFICATION_CODE,
    blockedReason: EXTERNAL_CLARIFICATION_REASON,
    logDetail: `errorType=${safeErrorType(error)}`,
  };
}

/**
 * Describes a failure of the plugin's own protocol checks.
 *
 * A `DomainError` carries a message this plugin wrote, so the message is kept: it is what makes
 * the Goal actionable. Anything else is treated as external, because an error that did not come
 * from this plugin can carry anything.
 */
export function domainClarificationFailure(error: unknown): ClarificationFailure {
  if (!(error instanceof DomainError)) return externalClarificationFailure(error);
  const message = error.message.replace(/\s+/g, " ").trim();
  const reason = message.length > MAX_REASON_LENGTH ? `${message.slice(0, MAX_REASON_LENGTH)}…` : message;
  return { code: error.code, blockedReason: reason || "Clarification failed", logDetail: reason };
}
