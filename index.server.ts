import type { PluginServerContext } from "@getpaseo/plugin/server";

import { readSnapshot } from "./server/snapshot";
import { stateSettings } from "./shared/settings";
import { goalSnapshotRpc } from "./shared/snapshot";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(stateSettings);

  // Read-only on purpose: the console renders state, the gates change it.
  server.handle(goalSnapshotRpc, async () => {
    const current = await settings.read();
    const stateDir = current.status === "ready" ? current.values.stateDir.trim() : "";
    return readSnapshot({ stateDir: stateDir || undefined });
  });

  return () => {};
}
