import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

// Where the loop keeps its state. It is not always the daemon's own home: the
// loop can run against a checkout's dev home while the daemon serves a packaged
// home. Deployments widen this with `paseo plugin settings` rather than editing
// the plugin.
export const stateSettings = defineSettings({
  id: "state",
  scope: "host",
  version: 1,
  schema: z.object({
    stateDir: z.string().default(""),
  }),
});
