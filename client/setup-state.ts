/**
 * The first-run decision.
 *
 * The plugin serves Projects only after a state directory exists: without one there is no store,
 * so every Project-scoped read fails. The state directory is native-authoritative, so the native
 * document decides — never the plugin's own settings overlay.
 */
export interface SetupState {
  /** The state directory is missing, so the plugin cannot serve anything yet. */
  needsStateDir: boolean;
  /** The state directory the plugin runs with, when it has one. */
  stateDir: string;
}

export function setupState(state: { status: string; values?: Record<string, unknown> } | undefined): SetupState {
  const values = state?.status === "ready" ? state.values ?? {} : {};
  const stateDir = String(values.stateDir ?? "").trim();
  // A document that is still loading, or failed to load, gives no verdict: the plugin shows its
  // normal state until the document arrives.
  return { needsStateDir: state?.status === "ready" && stateDir.length === 0, stateDir };
}
