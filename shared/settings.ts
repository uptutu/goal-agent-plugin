import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const stateSettings = defineSettings({
  id: "state",
  scope: "host",
  version: 2,
  schema: z.object({
    stateDir: z.string().default(""),
    projectId: z.string().regex(/^[a-zA-Z0-9_-]+$/).default("project_1"),
    repoPath: z.string().default(""),
    defaultBranch: z.string().default("main"),
    provider: z.string().default("codex/gpt-5.4"),
    verificationProfile: z.string().default("default"),
    automationMode: z.enum(["observe", "propose", "auto-low-risk"]).default("auto-low-risk"),
    nightlyTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("03:00"),
    timezone: z.string().default("UTC"),
    vetoWindowMinutes: z.number().int().nonnegative().max(10080).default(60),
    mergeMethod: z.enum(["squash", "merge", "rebase"]).default("squash"),
    rsiCooldownMinutes: z.number().int().positive().max(1440).default(60),
    paused: z.boolean().default(false),
  }),
});
