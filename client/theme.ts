import type { PluginScreenProps } from "@getpaseo/plugin/client";

export type GoalAgentTheme = ReturnType<typeof createGoalAgentTheme>;

export function createGoalAgentTheme(theme: PluginScreenProps["theme"]) {
  const colors = theme.colors;
  return {
    colors: {
      background: colors.surface0,
      surface: colors.surface1,
      control: colors.surface2,
      border: colors.border,
      text: colors.foreground,
      muted: colors.foregroundMuted,
      accent: colors.accent,
      onAccent: colors.accentForeground,
      success: colors.statusSuccess,
      warning: colors.statusWarning,
      danger: colors.statusDanger,
      info: colors.accent,
    },
    space: {
      xs: 4,
      sm: 8,
      md: 12,
      lg: 16,
      xl: 24,
      xxl: 32,
    },
    radius: {
      sm: 8,
      md: 12,
      lg: 16,
    },
    font: {
      title: 24,
      section: 16,
      body: 14,
      label: 12,
      meta: 11,
    },
  };
}
