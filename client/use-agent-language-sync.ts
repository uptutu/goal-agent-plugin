import { useHosts, useRpc } from "@getpaseo/plugin/client";
import { useEffect } from "react";
import { agentLanguageSyncRpc, AppLocaleSchema } from "../shared/agent-language";
import { useMessages } from "./messages";

export function useAgentLanguageSync(hostId: string) {
  const { locale } = useMessages();
  const status = useHosts().find(host => host.serverId === hostId)?.status;
  const sync = useRpc(agentLanguageSyncRpc);
  useEffect(() => {
    const parsed = AppLocaleSchema.safeParse(locale);
    if (status === "online" && parsed.success) void sync({ locale: parsed.data }).catch(() => undefined);
  }, [locale, status, sync]);
}
