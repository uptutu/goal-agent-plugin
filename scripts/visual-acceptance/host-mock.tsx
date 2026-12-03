// @ts-nocheck
import React, { createContext, useContext } from "react";
import { Text } from "react-native";

export const HostContext = createContext({ locale: "zh-CN" });
export const defineTranslations = (input: any) => input;

function resolve(resources: any, key: string): any {
  return key.split(".").reduce((value, part) => value?.[part], resources);
}

export function useTranslation(bundle: any) {
  const { locale } = useContext(HostContext);
  const language = locale === "en" ? "en" : "zh-CN";
  const resources = bundle.resources[language];
  return {
    locale: language,
    t: (key: string, values?: Record<string, unknown>) => {
      let template = resolve(resources, key);
      if (typeof template !== "string") {
        const count = Number(values?.count ?? 0);
        template = resolve(resources, `${key}_${count === 1 ? "one" : "other"}`);
      }
      if (typeof template !== "string") return key;
      return template.replace(/\{\{([^}]+)\}\}/g, (_: string, name: string) => String(values?.[name] ?? `{{${name}}}`));
    },
  };
}

export function useRpc(definition: { name: string }) {
  return (input: any) => (globalThis as any).__visualRpc(definition.name, input);
}

export function useSettings() {
  return {
    status: "ready",
    values: { stateDir: "/tmp/goal-agent-visual/state" },
    revision: "fixture-settings-r1",
    save: async () => true,
    saveError: null,
  };
}

export function usePaseo() {
  return {
    providers: {
      snapshot: async () => ({ entries: [] }),
      waitForReady: async () => ({ entries: [] }),
      subscribe: () => () => undefined,
    },
  };
}

export const clientMocks = { HostContext, defineTranslations, useTranslation, useRpc, useSettings, usePaseo };
void React;
void Text;
