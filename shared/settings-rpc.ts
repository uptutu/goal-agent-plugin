import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { RsiPolicySchema } from "./rsi-model";

export const settingsReadRpc = defineRpc({ name: "goal-agent.settings.read", input: z.object({}), output: z.object({ revision: z.string(), values: z.record(z.string(), z.unknown()) }) });
export const settingsSaveRpc = defineRpc({
  name: "goal-agent.settings.save",
  input: z.object({ revision: z.string(), values: z.object({
    stateDir: z.string(), projectId: z.string().min(1), repoPath: z.string(), defaultBranch: z.string().min(1), provider: z.string().min(1),
    verificationProfile: z.string(), automationMode: z.enum(["observe", "propose", "auto-low-risk"]), nightlyTime: z.string(), timezone: z.string(),
    vetoWindowMinutes: z.number().int().nonnegative(), mergeMethod: z.enum(["squash", "merge", "rebase"]), rsiCooldownMinutes: z.number().int().positive(), paused: z.boolean(),
    globalMemoryDir: z.string().optional(), globalMemoryMode: z.enum(["off", "read-only", "propose"]).optional(), rsiPolicy: RsiPolicySchema.optional(),
    deepReviewIntervalDays: z.number().int().positive().optional(), weeklyMaintenanceDay: z.number().int().min(0).max(6).optional(), monthlyMaintenanceDay: z.number().int().min(1).max(28).optional(), dailySecurityScan: z.boolean().optional(), trustedVerificationCommands: z.array(z.array(z.string())).optional(),
  }) }),
  output: z.object({ revision: z.string(), values: z.record(z.string(), z.unknown()) }),
});
