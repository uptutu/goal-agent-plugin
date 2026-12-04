import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ReactNode } from "react";

import { GoalAgentScreen } from "./client/screen";
import { GoalAgentItem } from "./client/sidebar-item";
import { SettingsScreen } from "./client/settings-screen";
import { RsiScreen } from "./client/rsi-screen";
import { messages } from "./client/messages";
import { useAgentLanguageSync } from "./client/use-agent-language-sync";

function AgentLanguageSync({ hostId, children }: { hostId: string; children: ReactNode }) {
  useAgentLanguageSync(hostId);
  return children;
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "main",
    title: messages.message("host.main"),
    Component: (props) => <AgentLanguageSync hostId={props.host.id}><GoalAgentScreen {...props} i18n={client.i18n} /></AgentLanguageSync>,
  });
  client.addScreen({
    id: "settings",
    title: messages.message("host.settings"),
    Component: (props) => <AgentLanguageSync hostId={props.host.id}><SettingsScreen {...props} i18n={client.i18n} /></AgentLanguageSync>,
  });
  client.addScreen({
    id: "rsi", title: messages.message("host.rsi"),
    Component: (props) => <AgentLanguageSync hostId={props.host.id}><RsiScreen {...props} /></AgentLanguageSync>,
  });
  client.addSidebarHeaderItem({
    id: "main", title: messages.message("host.main"),
    Component: (props) => <AgentLanguageSync hostId={props.host.id}><GoalAgentItem {...props} /></AgentLanguageSync>,
  });
  return () => {};
}
