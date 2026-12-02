import type { PaseoApi } from "./paseo-types";
import { DomainError } from "./errors";
import { automaticProvider } from "../shared/project";

type CatalogEntry = {
  provider: string;
  label?: string;
  status: string;
  enabled: boolean;
  models?: Array<{ id: string; label: string; isDefault?: boolean; isSelectable?: boolean; aliases?: string[] }>;
};

export type AgentChoice = { provider: string; model: string; value: string; label: string; modelLabel: string; isDefault: boolean; aliases: string[] };

export async function listAgentChoices(paseo: PaseoApi, cwd: string): Promise<AgentChoice[]> {
  let snapshot: { entries: CatalogEntry[] };
  try {
    snapshot = await paseo.providers.waitForReady({ cwd, timeoutMs: 15_000 });
  } catch (error) {
    throw new DomainError("INVALID_INPUT", `Could not load Paseo agent providers: ${String(error)}`);
  }
  return snapshot.entries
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

export async function resolveAgentChoice(paseo: PaseoApi, cwd: string, requested: string): Promise<string> {
  const choices = await listAgentChoices(paseo, cwd);
  if (requested !== automaticProvider) {
    const slash = requested.indexOf("/");
    const requestedProvider = slash < 0 ? requested : requested.slice(0, slash);
    const requestedModel = slash < 0 ? "" : requested.slice(slash + 1);
    const choice = choices.find((item) =>
      item.value === requested || (item.provider === requestedProvider && item.aliases.includes(requestedModel)));
    if (!choice) throw new DomainError("INVALID_INPUT", `Selected Paseo agent is unavailable: ${requested}`);
    return choice.value;
  }

  let profiles: Array<{ provider: string; model?: string | null }> = [];
  try {
    const config = await paseo.config.get();
    profiles = config.config.agentProfiles ?? [];
  } catch {
    // The live provider catalog remains authoritative when config profiles are unavailable.
  }
  const profileChoices = profiles.flatMap((profile) => {
    if (!profile.model) {
      const available = choices.filter((choice) => choice.provider === profile.provider || choice.value === profile.provider);
      const defaultModel = available.filter((choice) => choice.isDefault);
      return defaultModel.length === 1 ? defaultModel : available.length === 1 ? available : [];
    }
    const candidate = choices.some((choice) => choice.value === profile.provider)
      ? profile.provider
      : `${profile.provider}/${profile.model}`;
    const match = choices.find((choice) => choice.value === candidate || (choice.provider === profile.provider && choice.aliases.includes(profile.model!)));
    return match ? [match] : [];
  });
  const uniqueProfileChoices = [...new Map(profileChoices.map((choice) => [choice.value, choice])).values()];
  if (uniqueProfileChoices.length === 1) return uniqueProfileChoices[0]!.value;
  const defaults = choices.filter((choice) => choice.isDefault);
  if (defaults.length === 1) return defaults[0]!.value;
  if (choices.length === 1) return choices[0]!.value;
  throw new DomainError("INVALID_INPUT", "Choose an available Paseo agent and model in Goal Agent settings");
}
