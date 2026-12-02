import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * The state directory a fresh install should use.
 *
 * The plugin never picks a directory on its own: the operator confirms the path, because it decides
 * where Goals, RSI reports, and memory live. The suggestion only exists so the first-run form can
 * offer a concrete, writable location.
 */
export const setupSuggestRpc = defineRpc({
  name: "goal-agent.setup.suggest",
  input: z.object({}),
  output: z.object({ stateDir: z.string() }),
});
