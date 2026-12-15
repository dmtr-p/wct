import { RGBA } from "@opentui/core";

// OpenTUI color names are fixed CSS values. Keep the terminal's default and
// ANSI slots, with Catppuccin Latte snapshots for RGB rendering.
export const colors = {
  text: RGBA.defaultForeground("#4c4f69"),
  red: RGBA.fromIndex(1, "#d20f39"),
  green: RGBA.fromIndex(2, "#40a02b"),
  yellow: RGBA.fromIndex(3, "#df8e1d"),
  accent: RGBA.fromIndex(6, "#179299"),
  muted: RGBA.fromIndex(8, "#6c6f85"),
  mauve: "#8839ef",
} as const;
