import { createHash } from "node:crypto";

/**
 * Host settings composition.
 *
 * The Host settings form cannot write the native Paseo settings document — that document is owned
 * by the host and its schema still carries the deprecated single-project policy the form must never
 * touch. Plugin-authored Host values therefore live in a separate *overlay* record layered over the
 * native values.
 *
 * An overlay that is only ever written would shadow the native document forever: once the form
 * saved `defaultBranch`, a later change made through the native settings surface could never be
 * seen again. `reconcileOverlay` prevents that by remembering the native values the overlay was
 * written against and dropping any overlay key whose native counterpart has since changed — the
 * native edit is the newer intent, so it wins. Keys the native change did not touch keep their
 * plugin-authored values.
 *
 * Invariant — `stateDir` is never overlay-authored. The state directory selects the StateStore root
 * (and therefore where the overlay itself lives), so an overlay copy could describe a directory
 * other than the one it is stored in. `OVERLAY_EXCLUDED_KEYS` strips it on write and
 * `composeHostSettings` always reads it from the native values, keeping
 * `state.values.stateDir` authoritative for `boot()`, the store root, and the displayed value alike.
 */

export const HOST_SETTINGS_COLLECTION = "host-settings";
export const HOST_SETTINGS_ID = "host";

/** Keys the Host form may submit but must never persist into the overlay (see the stateDir invariant). */
export const OVERLAY_EXCLUDED_KEYS = ["stateDir"] as const;

export type HostSettingsValues = Record<string, unknown>;

/**
 * Persisted overlay record: the plugin-authored values plus the native values they were written
 * against, which is what makes "has the native field changed since?" answerable after a restart.
 */
export type HostSettingsOverlay = {
  schemaVersion: 1;
  values: HostSettingsValues;
  /** Native settings values observed when the overlay was last written or reconciled. */
  nativeSeen: HostSettingsValues;
};

export const emptyOverlay = (nativeSeen: HostSettingsValues = {}): HostSettingsOverlay => ({
  schemaVersion: 1,
  values: {},
  nativeSeen: { ...nativeSeen },
});

/**
 * Reads a persisted overlay, tolerating the absent record and any pre-structured shape by treating
 * an unrecognised record as having no plugin-authored values.
 */
export function normalizeOverlay(record: unknown, nativeSeen: HostSettingsValues = {}): HostSettingsOverlay {
  if (!record || typeof record !== "object" || Array.isArray(record)) return emptyOverlay(nativeSeen);
  const candidate = record as Partial<HostSettingsOverlay>;
  if (!candidate.values || typeof candidate.values !== "object") return emptyOverlay(nativeSeen);
  return {
    schemaVersion: 1,
    values: { ...candidate.values },
    nativeSeen: candidate.nativeSeen && typeof candidate.nativeSeen === "object" ? { ...candidate.nativeSeen } : { ...nativeSeen },
  };
}

/** Deterministic JSON with object keys sorted at every depth, so a revision never depends on key order. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(",")}}`;
}

/**
 * Optimistic revision over the composed Host settings. Key-sorted so an identical settings document
 * always hashes identically, whatever order the native host or a merge happened to produce.
 */
export function hostSettingsRevision(values: HostSettingsValues): string {
  return createHash("sha256").update(stableStringify(values)).digest("hex").slice(0, 16);
}

const sameValue = (a: unknown, b: unknown): boolean => stableStringify(a) === stableStringify(b);

/**
 * Merges plugin-authored values into the overlay instead of replacing it, so a form that submits a
 * subset of the Host surface never silently discards the keys it did not send. The native snapshot
 * is refreshed at the same time: everything in `values` is now intentionally plugin-owned relative
 * to the native document as it stands right now.
 */
export function mergeOverlay(overlay: HostSettingsOverlay, values: HostSettingsValues, native: HostSettingsValues): HostSettingsOverlay {
  const merged: HostSettingsValues = { ...overlay.values };
  for (const [key, value] of Object.entries(values)) {
    if ((OVERLAY_EXCLUDED_KEYS as readonly string[]).includes(key)) continue;
    merged[key] = value;
  }
  return { schemaVersion: 1, values: merged, nativeSeen: { ...native } };
}

/**
 * Drops every overlay key whose native value changed since the overlay was written, so the newer
 * native edit wins and is no longer shadowed. Keys untouched by the native change keep their
 * plugin-authored values. Returns `changed: false` when nothing was evicted, so the caller can skip
 * a pointless write.
 */
export function reconcileOverlay(overlay: HostSettingsOverlay, native: HostSettingsValues): { overlay: HostSettingsOverlay; changed: boolean; evicted: string[] } {
  const evicted: string[] = [];
  const values: HostSettingsValues = {};
  for (const [key, value] of Object.entries(overlay.values)) {
    if (sameValue(overlay.nativeSeen[key], native[key])) values[key] = value;
    else evicted.push(key);
  }
  const nativeMoved = !sameValue(overlay.nativeSeen, native);
  return {
    overlay: { schemaVersion: 1, values, nativeSeen: { ...native } },
    changed: evicted.length > 0 || nativeMoved,
    evicted,
  };
}

/**
 * The Host settings document as the form sees it: native values with the plugin-authored overlay
 * applied. `stateDir` is always the native value (see the invariant above).
 */
export function composeHostSettings(native: HostSettingsValues, overlay: HostSettingsOverlay): HostSettingsValues {
  return { ...native, ...overlay.values, stateDir: native.stateDir ?? "" };
}
