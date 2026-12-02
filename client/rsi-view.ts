import { en } from "./locales/project";
import type { Translate } from "./messages";

function hasKey<Value extends object>(value: Value, key: string): key is keyof Value & string {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function formatRsiStatus(status: string | null | undefined, t: Translate): string {
  const value = status ?? "idle";
  return hasKey(en.rsiStatus, value) ? t(`project.rsiStatus.${value}`) : value;
}

export function formatOpportunityStatus(status: string, t?: Translate): string {
  if (t) return formatRsiStatus(status, t);
  return hasKey(en.rsiStatus, status) ? en.rsiStatus[status] : titleCase(status);
}

export function canDecideOpportunity(status: string): boolean {
  return status === "proposed" || status === "deferred" || status === "approved";
}

export function formatMemoryScope(scope: string, t?: Translate): string {
  if (hasKey(en.memoryScope, scope)) {
    return t ? t(`project.memoryScope.${scope}`) : en.memoryScope[scope];
  }
  return t ? scope : titleCase(scope);
}

function titleCase(value: string): string {
  return value.replace(/-/g, " ").replace(/^\w/, (letter) => letter.toUpperCase());
}

export function formatMaintenancePeriod(dateKey: string, locale: string, t: Translate): string {
  const week = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/.exec(dateKey);
  if (week) return t("project.rsi.maintenanceWeek", { year: week[1], week: Number(week[2]) });
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(dateKey)) {
    return new Date(`${dateKey}-01T00:00:00Z`).toLocaleDateString(locale, { year: "numeric", month: "long", timeZone: "UTC" });
  }
  return dateKey;
}

/** The Project fields the RSI/Goal gating reads; a subset of `ProjectSummary`. */
export type GatingProject = {
  status: string;
  paused: boolean;
  available: boolean;
};

/**
 * Whether new work (a manual scan, an opportunity approval, a new Goal) may start in this scope.
 * Mirrors the server's `requireActiveProject` gate so a blocked action is visible before the
 * click; the server remains authoritative.
 */
export function canStartProjectWork(scope: string | null, project: GatingProject | null): boolean {
  if (!scope) return false;
  if (!project) return true;
  return !project.paused && project.available;
}

/**
 * Why new work is blocked, branched by cause:
 * - paused is a deliberate local choice, so the copy names the pause;
 * - `inaccessible` means Paseo could not be reached (or the directory is gone), so the copy asks
 *   for an active Paseo connection — a manual scan may auto-execute low-risk opportunities and
 *   must not run against an unverifiable Project;
 * - `archived` / `missing` are definite Project states, so the copy names the state instead of
 *   implying a connection problem the user could fix by reconnecting.
 */
export function projectBlockedReason(project: GatingProject | null, t?: Translate): string | null {
  if (!project) return null;
  if (!project.paused && project.available) return null;
  const cause = project.paused ? "paused"
    : project.status === "archived" || project.status === "missing" ? project.status
    : "inaccessible";
  return t ? t(`project.blocked.${cause}`) : en.blocked[cause];
}

/**
 * The freshest Project summary for gating: the scoped snapshot echoes a summary resolved on every
 * read, so it reflects a pause or an outage that happened after selection. The select-time summary
 * is only the fallback for the window before the first scoped snapshot lands.
 */
export function freshestProject<T>(snapshotProject: T | null | undefined, selectionProject: T | null | undefined): T | null {
  return snapshotProject ?? selectionProject ?? null;
}
