import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const AgentLanguagePreferenceSchema = z.enum(["auto", "en", "zh-CN", "zh-TW"]);

export const AppLocaleSchema = z.string().max(40).regex(/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i);

export const agentLanguageSyncRpc = defineRpc({
  name: "goal-agent.agent-language.sync",
  input: z.object({ locale: AppLocaleSchema }),
  output: z.object({}),
});
