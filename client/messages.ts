import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";

import { en as consoleEn, zhCN as consoleZh } from "./locales/console";
import { en as goalsEn, zhCN as goalsZh } from "./locales/goals";
import { en as workspacesEn, zhCN as workspacesZh } from "./locales/workspaces";

export const messages = defineTranslations({
  resources: {
    en: { ...consoleEn, goals: goalsEn, workspaces: workspacesEn },
    "zh-CN": { ...consoleZh, goals: goalsZh, workspaces: workspacesZh },
  },
});

export function useMessages() {
  return useTranslation(messages);
}

export type Translate = ReturnType<typeof useMessages>["t"];

export function formatDateTime(value: string, locale: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(locale);
}
