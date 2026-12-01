export function canConfirm(goal: { status: string }): boolean {
  return goal.status === "awaiting-confirmation";
}

export function formatEvidenceStatus(status: string): string {
  return status === "not_run" ? "Not run" : status;
}
