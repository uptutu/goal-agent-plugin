import type { PluginClientContext } from "@getpaseo/plugin/client";

import { GoalAgentScreen } from "./client/screen";
import { GoalAgentItem } from "./client/sidebar-item";

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "main", title: "Goal agent", Component: GoalAgentScreen });
  client.addSidebarHeaderItem({ id: "main", title: "Goal agent", Component: GoalAgentItem });
  return () => {};
}
