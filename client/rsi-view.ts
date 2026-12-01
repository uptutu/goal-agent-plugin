export function formatOpportunityStatus(status: string): string {
  return status === "not_run" ? "Not run" : status.replace(/-/g, " ").replace(/^\w/, (letter) => letter.toUpperCase());
}

export function canDecideOpportunity(status: string): boolean {
  return status === "proposed" || status === "deferred" || status === "approved";
}

export function formatMemoryScope(scope: string): string {
  return scope.replace(/-/g, " ").replace(/^\w/, (letter) => letter.toUpperCase());
}
