/**
 * Paseo API types, derived from the plugin SDK.
 *
 * Paseo's plugin compiler resolves every import of a server-reachable
 * module, type-only ones included, and only skips the SDK and the host's
 * own modules. `@getpaseo/client` is a dev dependency of the SDK, so a
 * managed install that ships no `node_modules` fails to resolve it with
 * "Could not resolve type dependency". The SDK server contract carries the
 * same API surface, so derive the aliases from it instead.
 */
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

export type PaseoApi = PluginHandlerContext["paseo"];
export type PaseoAgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
export type PaseoWorkspace = Awaited<
  ReturnType<PaseoApi["workspaces"]["list"]>
>["entries"][number];
