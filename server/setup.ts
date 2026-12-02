import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The state directory a fresh install should use: inside the Paseo data directory, so it lives and
 * dies with the daemon home instead of scattering plugin state across the filesystem. The
 * operator confirms the path before the plugin uses it.
 */
export function suggestStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(home, "goal-agent-state");
}
