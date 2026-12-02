// @ts-nocheck
import React from "react";
import { createPortal } from "react-dom";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";

export { ScrollView, TextInput };

export function Icon({ name, size = 16, color }: { name: string; size?: number; color?: string }) {
  const common = { fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  const glyphs: Record<string, React.ReactNode> = {
    LayoutDashboard: <><rect x="3" y="3" width="8" height="8" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="11" width="7" height="10" rx="1.5" /><rect x="3" y="14" width="8" height="7" rx="1.5" /></>,
    Target: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="5" /><circle cx="12" cy="12" r="1" /></>,
    SquareTerminal: <><rect x="3" y="3" width="18" height="18" rx="2" /><path d="m7 8 4 4-4 4M13 16h4" /></>,
    ShieldCheck: <><path d="M12 3 4.5 6v5.5c0 4.4 3.2 7.7 7.5 9.5 4.3-1.8 7.5-5.1 7.5-9.5V6z" /><path d="m8.5 12 2.3 2.3 4.8-5" /></>,
    MoonStar: <><path d="M20 13a8 8 0 1 1-9-9 6.5 6.5 0 0 0 9 9Z" /><path d="m17 3 .7 1.5L19 5l-1.3.5L17 7l-.7-1.5L15 5l1.3-.5z" /></>,
    Settings: <><circle cx="12" cy="12" r="3" /><path d="m19.4 15 .1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-2.9 1.3v.2h-4v-.2a1.7 1.7 0 0 0-2.9-1.3l-.1.1-2.8-2.8.1-.1A1.7 1.7 0 0 0 3 12.1H2.8v-4H3a1.7 1.7 0 0 0 1.3-2.9l-.1-.1L7 2.3l.1.1A1.7 1.7 0 0 0 10 1.1V1h4v.1a1.7 1.7 0 0 0 2.9 1.3l.1-.1 2.8 2.8-.1.1a1.7 1.7 0 0 0 1.3 2.9h.2v4H21a1.7 1.7 0 0 0-1.6 2.9Z" transform="translate(0 2)" /></>,
    FolderGit2: <><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H10l2 2h7.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" /><path d="M8 12h.01M8 16h.01M8 12h3a2 2 0 0 1 2 2v2h2" /></>,
    ChevronDown: <path d="m6 9 6 6 6-6" />,
    ChevronRight: <path d="m9 18 6-6-6-6" />,
    TriangleAlert: <><path d="m10.3 3.9-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3.1l-8-14a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4m0 4h.01" /></>,
    GitBranch: <><circle cx="6" cy="3" r="2" /><circle cx="6" cy="21" r="2" /><circle cx="18" cy="6" r="2" /><path d="M6 5v14m0-7a6 6 0 0 0 6-6V6a6 6 0 0 1 6 0" /></>,
    Check: <path d="m5 12 4 4L19 6" />,
    Circle: <circle cx="12" cy="12" r="9" />,
    CircleCheck: <><circle cx="12" cy="12" r="9" /><path d="m8 12 2.5 2.5L16 9" /></>,
    CircleX: <><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6m0-6-6 6" /></>,
    CircleAlert: <><circle cx="12" cy="12" r="9" /><path d="M12 8v4m0 4h.01" /></>,
    Plus: <path d="M12 5v14m-7-7h14" />,
    Inbox: <><path d="M4 4h16v13h-5l-2 3h-2l-2-3H4z" /><path d="M4 13h5l2 2h2l2-2h5" /></>,
  };
  return <svg aria-hidden width={size} height={size} viewBox="0 0 24 24" style={{ flexShrink: 0, color }} {...common}>{glyphs[name] ?? <circle cx="12" cy="12" r="8" />}</svg>;
}

export function Loading() {
  return <Text accessibilityRole="progressbar">Loading</Text>;
}

export function useToast() {
  return { show: (message: string) => console.info(message), error: (message: string) => console.error(message) };
}

export function SettingsInput({ label, initialValue, onChangeText, disabled }: any) {
  return <View style={{ gap: 4, minWidth: 220, flex: 1 }}><Text>{label}</Text><TextInput accessibilityLabel={label} defaultValue={initialValue} editable={!disabled} onChangeText={onChangeText} style={{ borderWidth: 1, padding: 8, minHeight: 40 }} /></View>;
}

export function SettingsSelect({ label, value, options, onValueChange }: any) {
  return <View style={{ gap: 4, minWidth: 220, flex: 1 }}><Text>{label}</Text><View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>{options.map((option: any) => <Pressable key={option.value} accessibilityRole="button" accessibilityLabel={`${label}: ${option.label}`} onPress={() => onValueChange(option.value)} style={{ borderWidth: 1, padding: 8, minHeight: 40, backgroundColor: value === option.value ? "#dbeafe" : "transparent" }}><Text>{option.label}</Text></Pressable>)}</View></View>;
}

export function SettingsSection({ title, children }: any) {
  return <View style={{ gap: 10, padding: 12, borderWidth: 1 }}><Text style={{ fontWeight: "700" }}>{title}</Text>{children}</View>;
}

export function SettingsAction({ label, actionLabel, onPress }: any) {
  return <Pressable accessibilityRole="button" accessibilityLabel={`${label} ${actionLabel}`} onPress={onPress} style={{ minHeight: 44, justifyContent: "center" }}><Text>{actionLabel}</Text></Pressable>;
}

export function Modal({ open, onOpenChange, title, children }: any) {
  if (!open) return null;
  return createPortal(<View accessibilityRole="dialog" accessibilityLabel={title} style={{ position: "fixed", zIndex: 50, top: 0, left: 0, right: 0, bottom: 0, backgroundColor: "rgba(0,0,0,.4)", alignItems: "center", justifyContent: "center", padding: 20 }}><View style={{ width: "100%", maxWidth: 560, maxHeight: "90%", backgroundColor: "white", padding: 20, gap: 12 }}><View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}><Text style={{ fontSize: 20, fontWeight: "700" }}>{title}</Text><Pressable accessibilityRole="button" accessibilityLabel="Close dialog" onPress={() => onOpenChange(false)}><Text>×</Text></Pressable></View><View style={{ gap: 12 }}>{children}</View></View></View>, document.body);
}

Modal.Content = function ModalContent({ children }: any) {
  return <>{children}</>;
};

void React;
