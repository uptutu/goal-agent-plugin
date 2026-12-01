import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { RsiPolicySchema } from "./rsi-model";

export const stateSettings = defineSettings({
  id: "state",
  scope: "host",
  version: 3,
  migrate: (values) => ({ ...(values as Record<string, unknown>) }),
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
    globalMemoryDir: z.string().default(""),
    globalMemoryMode: z.enum(["off", "read-only", "propose"]).default("read-only"),
    rsiPolicy: RsiPolicySchema.default(RsiPolicySchema.parse({})),
    deepReviewIntervalDays: z.number().int().positive().max(30).default(7),
    weeklyMaintenanceDay: z.number().int().min(0).max(6).default(0),
    monthlyMaintenanceDay: z.number().int().min(1).max(28).default(1),
    dailySecurityScan: z.boolean().default(true),
    trustedVerificationCommands: z.array(z.array(z.string())).default([]),
    paused: z.boolean().default(false),
  }),
});
