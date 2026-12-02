import { createHash } from "node:crypto";
import { DomainError } from "../errors";

/**
 * Storage key for a Workspace record. Paseo Workspace IDs are opaque strings that may contain
 * path-like characters, so persisted files always use the SHA-256 hex digest and the record itself
 * keeps the original ID.
 */
export function workspaceStateKey(workspaceId: string): string {
  if (!workspaceId) throw new DomainError("INVALID_INPUT", "Workspace id is required");
  return createHash("sha256").update(workspaceId).digest("hex");
}
