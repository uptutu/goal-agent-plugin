import { useCallback, useState } from "react";
import type { LayoutChangeEvent, ViewStyle } from "react-native";

/**
 * Container-driven layout modes.
 *
 * The prototype lays the console out inside a container and switches on that container's width,
 * not on the browser window and not on a two-valued `compact` flag. The plugin is hosted in a
 * Paseo panel whose width the host controls, and the panel can be narrow inside a wide window and
 * wide inside a narrow one, so only the measured container width is a truthful input.
 *
 * The three breakpoints are the prototype's own:
 *
 * - **≤1080** — the 240px sidebar collapses into a 68px icon rail, and the status strip folds
     from four columns into two.
 * - **≤820** — the two-column page grids (dashboard, goals, execution, learning, settings) fold
     into one column, and the goal list drops its progress column.
 * - **≤620** — the sidebar is replaced by a six-item bottom bar.
 */
export const BREAKPOINT_TABLET = 1080;
export const BREAKPOINT_COMPACT = 820;
export const BREAKPOINT_MOBILE = 620;

export type LayoutMode = "wide" | "tablet" | "compact" | "mobile";

/** The layout mode for a measured container width. */
export function layoutModeFor(width: number): LayoutMode {
  if (width <= 0) return "wide";
  if (width <= BREAKPOINT_MOBILE) return "mobile";
  if (width <= BREAKPOINT_COMPACT) return "compact";
  if (width <= BREAKPOINT_TABLET) return "tablet";
  return "wide";
}

/**
 * Measures a container and reports its layout mode.
 *
 * `onLayout` is the only signal that is true inside the host: the plugin does not know the host
 * panel's width, and the host's `compact` flag is a two-state approximation that cannot express
 * the three prototype breakpoints.
 */
export function useContainerLayout(): {
  width: number;
  mode: LayoutMode;
  onLayout: (event: LayoutChangeEvent) => void;
  containerStyle: ViewStyle;
} {
  const [width, setWidth] = useState(0);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.width);
    setWidth((current) => (current === next ? current : next));
  }, []);
  return { width, mode: layoutModeFor(width), onLayout, containerStyle: { flex: 1 } };
}

/** Whether the sidebar is replaced by the icon rail or the bottom bar. */
export function usesIconRail(mode: LayoutMode): boolean {
  return mode === "tablet" || mode === "compact";
}

/** Whether the sidebar is replaced by the bottom navigation bar. */
export function usesBottomBar(mode: LayoutMode): boolean {
  return mode === "mobile";
}

/** Whether a two-column page grid folds into one column. */
export function foldsToSingleColumn(mode: LayoutMode): boolean {
  return mode === "compact" || mode === "mobile";
}
