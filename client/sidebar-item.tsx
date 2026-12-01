import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";

import { goalSnapshotRpc } from "../shared/snapshot";
import { isWaitingForPerson } from "./goal-view";

export function GoalAgentItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const snapshot = useRpc(goalSnapshotRpc);
  const query = useQuery({
    queryKey: ["goal-agent", "sidebar-count"],
    queryFn: () => snapshot({}),
    refetchInterval: 30_000,
  });

  const data = query.data;
  // The badge is the one number that matters: how much work is waiting for a
  // person. Everything else can wait for the screen.
  const waiting = data
    ? data.goals.filter((goal) => isWaitingForPerson(goal.status)).length +
      data.proposals.filter((proposal) => proposal.status === "pending-approval").length +
      data.approvals.length
    : 0;

  return (
    <SidebarRow
      icon="Target"
      label={waiting > 0 ? `Goals (${waiting})` : "Goals"}
      active={currentScreen?.screenId === "main"}
      onPress={() => openScreen({ screenId: "main" })}
    />
  );
}
