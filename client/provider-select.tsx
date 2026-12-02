import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { usePaseo } from "@getpaseo/plugin/client";
import { SettingsSelect } from "@getpaseo/plugin/client/ui";
import { automaticProvider } from "../shared/project";
import { useMessages } from "./messages";

type Choice = { value: string; label: string };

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
    queryFn: () => paseo.providers.waitForReady({ cwd, timeoutMs: 15_000 }),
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
