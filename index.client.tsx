import type { PluginClientContext } from "@getpaseo/plugin/client";

import { GoalAgentScreen } from "./client/screen";
import { GoalAgentItem } from "./client/sidebar-item";
import { SettingsScreen } from "./client/settings-screen";
import { RsiScreen } from "./client/rsi-screen";
import { messages } from "./client/messages";

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "main",
    title: messages.message("host.main"),
    Component: (props) => <GoalAgentScreen {...props} i18n={client.i18n} />,
  });
  client.addScreen({
    id: "settings",
    title: messages.message("host.settings"),
    Component: (props) => <SettingsScreen {...props} i18n={client.i18n} />,
  });
  client.addScreen({ id: "rsi", title: messages.message("host.rsi"), Component: RsiScreen });
  client.addSidebarHeaderItem({ id: "main", title: messages.message("host.main"), Component: GoalAgentItem });
  return () => {};
}
