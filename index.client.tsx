import type { PluginClientContext } from "@getpaseo/plugin/client";

import { GoalAgentScreen } from "./client/screen";
import { GoalAgentItem } from "./client/sidebar-item";
import { SettingsScreen } from "./client/settings-screen";
import { RsiScreen } from "./client/rsi-screen";

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "main", title: "Goal agent", Component: GoalAgentScreen });
  client.addScreen({ id: "settings", title: "Goal agent settings", Component: SettingsScreen });
  client.addScreen({ id: "rsi", title: "RSI workspace", Component: RsiScreen });
  client.addSidebarHeaderItem({ id: "main", title: "Goal agent", Component: GoalAgentItem });
  return () => {};
}
