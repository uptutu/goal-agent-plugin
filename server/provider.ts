import type { PaseoApi } from "./paseo-types";
import { DomainError } from "./errors";
import { automaticProvider } from "../shared/project";
import { stableStringify } from "./host-settings";

type CatalogModel = { id: string; label: string; isDefault?: boolean; isSelectable?: boolean; aliases?: string[] };
type CatalogEntry = { provider: string; label?: string; status: string; enabled: boolean; models?: CatalogModel[] };
type AgentProfile = {
  provider: string;
  model?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  options?: Record<string, unknown> | null;
  featureValues?: Record<string, unknown> | null;
  toolPolicy?: { preapproved?: Array<{ kind: "mcp"; server: string; tool: string }> } | null;
};

export type AgentChoice = { provider: string; model: string; value: string; label: string; modelLabel: string; isDefault: boolean; aliases: string[] };

/** Launch settings of a Paseo agent profile, in the field names of the installed SDK. */
export type AgentLaunchSettings = {
  modeId?: string;
  thinkingOptionId?: string;
  options?: Record<string, unknown>;
  toolPolicy?: { preapproved: Array<{ kind: "mcp"; server: string; tool: string }> };
};

/** What a Paseo agent launch needs: the `provider/model` pair plus the profile's launch settings. */
export type AgentLaunch = AgentLaunchSettings & { provider: string };

const catalogTimeoutMs = 15_000;

function choicesFrom(entries: CatalogEntry[]): AgentChoice[] {
  return entries
    .filter((entry) => entry.status === "ready" && entry.enabled)
    .flatMap((entry) => (entry.models ?? [])
      .filter((model) => model.isSelectable !== false)
      .map((model) => ({
        provider: entry.provider,
        model: model.id,
        value: `${entry.provider}/${model.id}`,
        label: entry.label ?? entry.provider,
        modelLabel: model.label,
        isDefault: model.isDefault === true,
        aliases: model.aliases ?? [],
      })));
}

/** An exact `provider/model` ID wins over an alias, so an alias never shadows a selected model. */
function findChoice(choices: AgentChoice[], requested: string): AgentChoice | undefined {
  const exact = choices.find((choice) => choice.value === requested);
  if (exact) return exact;
  const slash = requested.indexOf("/");
  if (slash < 0) return undefined;
  const provider = requested.slice(0, slash);
  const model = requested.slice(slash + 1);
  return choices.find((choice) => choice.provider === provider && choice.aliases.includes(model));
}

/** The current provider snapshot, or `null` when the host does not offer one. */
async function snapshotEntries(paseo: PaseoApi, cwd: string): Promise<CatalogEntry[] | null> {
  const snapshot = paseo.providers.snapshot;
  if (typeof snapshot !== "function") return null;
  try {
    const result = await snapshot.call(paseo.providers, { cwd });
    return ((result as { entries?: unknown } | undefined)?.entries ?? []) as CatalogEntry[];
  } catch {
    return null;
  }
}

/**
 * Reads the catalog. `complete` is false when the entries come from a snapshot, because a
 * snapshot may still be missing a provider that is being discovered.
 */
async function readCatalog(paseo: PaseoApi, cwd: string, satisfied: (choices: AgentChoice[]) => boolean): Promise<{ choices: AgentChoice[]; complete: boolean }> {
  const snapshot = await snapshotEntries(paseo, cwd);
  const snapshotChoices = choicesFrom(snapshot ?? []);
  if (snapshot && satisfied(snapshotChoices)) return { choices: snapshotChoices, complete: false };
  try {
    const waited = await paseo.providers.waitForReady({ cwd, timeoutMs: catalogTimeoutMs });
    return { choices: choicesFrom(((waited as { entries?: unknown } | undefined)?.entries ?? []) as CatalogEntry[]), complete: true };
  } catch (error) {
    if (snapshotChoices.length > 0) return { choices: snapshotChoices, complete: false };
    throw new DomainError("INVALID_INPUT", `Could not load Paseo agent providers: ${String(error)}`);
  }
}

export async function listAgentChoices(paseo: PaseoApi, cwd: string): Promise<AgentChoice[]> {
  return (await readCatalog(paseo, cwd, (choices) => choices.length > 0)).choices;
}

/**
 * Resolves a requested provider/model to the agent that will be launched.
 *
 * An explicit request is matched by exact ID first and by alias second. `automatic` follows the
 * configured Paseo agent profile and otherwise needs the complete catalog, so a provider that is
 * still loading never hands the work to an unrelated ready model.
 */
export async function resolveAgentLaunch(paseo: PaseoApi, cwd: string, requested: string): Promise<AgentLaunch> {
  if (requested !== automaticProvider) {
    const { choices } = await readCatalog(paseo, cwd, (available) => findChoice(available, requested) !== undefined);
    const choice = findChoice(choices, requested);
    if (!choice) throw new DomainError("INVALID_INPUT", `Selected Paseo agent is unavailable: ${requested}`);
    return { provider: choice.value };
  }

  const profiles = await readProfiles(paseo);
  const { choices, complete } = await readCatalog(paseo, cwd, (available) => namedProfiles(available, profiles).length === 1);
  const named = namedProfiles(choices, profiles);
  if (named.length === 1) {
    const group = named[0]!;
    if (!group.agree) throw new DomainError("INVALID_INPUT", `The configured Paseo agent profiles disagree about the launch settings for ${group.value}; select a provider and model explicitly`);
    return { provider: group.value, ...group.settings };
  }
  if (!complete) throw new DomainError("INVALID_INPUT", "The selected Paseo agent is still loading; wait for Paseo to finish provider discovery");
  const defaults = choices.filter((choice) => choice.isDefault);
  if (defaults.length === 1) return { provider: defaults[0]!.value };
  if (choices.length === 1) return { provider: choices[0]!.value };
  throw new DomainError("INVALID_INPUT", "Choose an available Paseo agent and model in Goal Agent settings");
}

/** The provider/model a request names, without the profile's launch settings. */
export async function resolveAgentChoice(paseo: PaseoApi, cwd: string, requested: string): Promise<string> {
  return (await resolveAgentLaunch(paseo, cwd, requested)).provider;
}

async function readProfiles(paseo: PaseoApi): Promise<AgentProfile[]> {
  try {
    const config = await paseo.config.get();
    return (config.config.agentProfiles ?? []) as AgentProfile[];
  } catch {
    // The live provider catalog remains authoritative when config profiles are unavailable.
    return [];
  }
}

/**
 * The models the configured profiles name, grouped by model.
 *
 * `agree` is false when two profiles name the same model with different launch settings: the
 * choice would then depend on which profile is read first, and one of them would silently
 * decide the agent's mode, options, or preapproved permissions.
 */
function namedProfiles(choices: AgentChoice[], profiles: AgentProfile[]): Array<{ value: string; settings: AgentLaunchSettings; agree: boolean }> {
  const groups = new Map<string, AgentLaunchSettings[]>();
  for (const profile of profiles) {
    const choice = profileChoice(profile, choices);
    if (!choice) continue;
    groups.set(choice.value, [...(groups.get(choice.value) ?? []), launchSettings(profile)]);
  }
  return [...groups.entries()].map(([value, settings]) => ({
    value,
    settings: settings[0]!,
    agree: settings.every((item) => stableStringify(item) === stableStringify(settings[0])),
  }));
}

/** The catalog choice a configured agent profile points at, if that choice is available. */
function profileChoice(profile: AgentProfile, choices: AgentChoice[]): AgentChoice | undefined {
  if (!profile.model) {
    const available = choices.filter((choice) => choice.provider === profile.provider || choice.value === profile.provider);
    const defaultModel = available.filter((choice) => choice.isDefault);
    if (defaultModel.length === 1) return defaultModel[0];
    return available.length === 1 ? available[0] : undefined;
  }
  const candidate = choices.some((choice) => choice.value === profile.provider) ? profile.provider : `${profile.provider}/${profile.model}`;
  return findChoice(choices, candidate);
}

/** The launch settings a configured agent profile carries, in the SDK's field names. */
function launchSettings(profile: AgentProfile): AgentLaunchSettings {
  const options = profile.options ?? (profile.featureValues ? { ...profile.featureValues } : undefined);
  const preapproved = profile.toolPolicy?.preapproved;
  return {
    ...(profile.modeId ? { modeId: profile.modeId } : {}),
    ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
    ...(options && Object.keys(options).length > 0 ? { options } : {}),
    ...(preapproved && preapproved.length > 0 ? { toolPolicy: { preapproved } } : {}),
  };
}
