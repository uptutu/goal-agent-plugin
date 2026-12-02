import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";

import { goalSidebarCountRpc } from "../shared/sidebar";
import { useMessages } from "./messages";
import { sidebarBadgeCount } from "./sidebar-count";

export function GoalAgentItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const { t } = useMessages();
  const countRpc = useRpc(goalSidebarCountRpc);
  // The badge remains a Host-level aggregate. Its dedicated read-only RPC avoids resurrecting an
  // unscoped snapshot, and its own query key cannot merge with any Workspace snapshot observer.
  const query = useQuery({
    queryKey: ["goal-agent", "sidebar-count"],
    queryFn: () => countRpc({}),
    refetchInterval: 30_000,
  });

  const waiting = sidebarBadgeCount(query.data);

  return (
    <SidebarRow
      icon="Target"
      label={waiting > 0 ? t("shell.sidebarCount", { count: waiting }) : t("nav.goals")}
      active={currentScreen?.screenId === "main"}
      onPress={() => openScreen({ screenId: "main" })}
    />
  );
}
