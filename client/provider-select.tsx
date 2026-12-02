import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { usePaseo } from "@getpaseo/plugin/client";
import { SettingsSelect } from "@getpaseo/plugin/client/ui";
import { automaticProvider } from "../shared/project";
import { useMessages } from "./messages";

type Choice = { value: string; label: string };
type CatalogModel = { id: string; label: string; isSelectable?: boolean };
type CatalogEntry = { provider: string; label?: string | null; status: string; enabled: boolean; models?: CatalogModel[] };

/** The provider surface the picker needs. */
export type ProviderCatalogApi = {
  providers: {
    snapshot?: (options?: { cwd?: string }) => Promise<unknown>;
    waitForReady: (options?: { cwd?: string; timeoutMs?: number }) => Promise<unknown>;
  };
};

/** The entries the picker can offer: ready, enabled providers that carry models. */
function usableEntries(entries: CatalogEntry[]): CatalogEntry[] {
  return entries.filter((entry) => entry.status === "ready" && entry.enabled && (entry.models ?? []).length > 0);
}

/**
 * Reads the provider catalog for the picker.
 *
 * `providers.waitForReady` settles only once every provider finished discovery, so one slow
 * provider used to hide the providers that were already ready. The snapshot is read first and the
 * blocking wait runs only when the snapshot has nothing usable to offer.
 */
export async function readProviderCatalog(paseo: ProviderCatalogApi, cwd?: string): Promise<CatalogEntry[]> {
  const snapshot = await readSnapshotEntries(paseo, cwd);
  if (usableEntries(snapshot).length > 0) return snapshot;
  return toEntries(await paseo.providers.waitForReady({ cwd, timeoutMs: 15_000 }));
}

/** The current snapshot, or an empty catalog when the host does not offer one. */
async function readSnapshotEntries(paseo: ProviderCatalogApi, cwd?: string): Promise<CatalogEntry[]> {
  const snapshot = paseo.providers.snapshot;
  if (typeof snapshot !== "function") return [];
  try {
    return toEntries(await snapshot({ cwd }));
  } catch {
    return [];
  }
}

/** The catalog entries of a provider payload. */
function toEntries(payload: unknown): CatalogEntry[] {
  const entries = (payload as { entries?: unknown } | undefined)?.entries;
  return Array.isArray(entries) ? (entries as CatalogEntry[]) : [];
}

export function ProviderSelect({ label, value, cwd, onValueChange, inherit = false, inheritLabel }: {
  label: string;
  value: string;
  cwd?: string;
  onValueChange: (value: string) => void;
  inherit?: boolean;
  inheritLabel?: string;
}) {
  const paseo = usePaseo();
  const client = useQueryClient();
  const { t } = useMessages();
  useEffect(() => paseo.providers.subscribe(() => {
    void client.invalidateQueries({ queryKey: ["goal-agent", "provider-catalog"] });
  }), [paseo, client]);
  const catalog = useQuery({
    queryKey: ["goal-agent", "provider-catalog", cwd ?? ""],
    queryFn: async () => ({ entries: await readProviderCatalog(paseo, cwd) }),
    staleTime: 30_000,
    refetchOnMount: "always",
  });
  const choices: Choice[] = (catalog.data?.entries ?? [])
    .filter((entry) => entry.status === "ready" && entry.enabled)
    .flatMap((entry) => (entry.models ?? [])
      .filter((model) => model.isSelectable !== false)
      .map((model) => ({ value: `${entry.provider}/${model.id}`, label: `${entry.label ?? entry.provider} · ${model.label}` })));
  const options: Choice[] = [
    ...(inherit ? [{ value: automaticProvider, label: inheritLabel ?? t("project.settings.providerAutomatic") }] : []),
    ...choices,
  ];
  if (value && value !== automaticProvider && !options.some((choice) => choice.value === value)) {
    options.push({ value, label: t("project.settings.providerUnavailable", { value }) });
  }
  if (catalog.isError) options.push({ value: "catalog-error", label: t("project.settings.providerCatalogError", { error: String(catalog.error) }) });
  if (choices.length === 0 && !catalog.isError) options.push({ value: "catalog-empty", label: t(catalog.isPending ? "project.settings.providerLoading" : "project.settings.providerEmpty") });
  return (
    <SettingsSelect
      label={label}
      value={value || (inherit ? automaticProvider : "")}
      options={options}
      onValueChange={(next) => {
        if (next !== "catalog-error" && next !== "catalog-empty") onValueChange(next);
      }}
    />
  );
}
