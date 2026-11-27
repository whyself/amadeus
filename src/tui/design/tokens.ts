import { SyntaxStyle } from "@opentui/core";
import type { NativeResourceOwner } from "@opentui/core";

export type TuiThemeId = "paper" | "cobalt" | "obsidian";

export interface TuiThemeTokens {
  readonly id: TuiThemeId;
  readonly label: string;
  readonly canvas: string;
  readonly surface: string;
  readonly human: string;
  readonly code: string;
  readonly ink: string;
  readonly inkSecondary: string;
  readonly inkMuted: string;
  readonly accent: string;
  readonly accentBright: string;
  readonly success: string;
  readonly warning: string;
  readonly warningSoft: string;
  readonly danger: string;
  readonly hairline: string;
  readonly hairlineSoft: string;
  readonly selectionBg: string;
  readonly selectionFg: string;
  readonly syntaxKeyword: string;
  readonly syntaxString: string;
  readonly syntaxNumber: string;
  readonly syntaxType: string;
  readonly syntaxFunction: string;
}

export const DEFAULT_TUI_THEME_ID: TuiThemeId = "paper";

export const TUI_THEME_IDS: readonly TuiThemeId[] = ["paper", "cobalt", "obsidian"];

export const TUI_THEMES: Readonly<Record<TuiThemeId, TuiThemeTokens>> = {
  paper: {
    id: "paper",
    label: "浅墨晨纸",
    canvas: "#F7F6F2",
    surface: "#ECEAE2",
    human: "#E5EBF7",
    code: "#EFECE5",
    ink: "#1B1F24",
    inkSecondary: "#555E6B",
    inkMuted: "#858E9B",
    accent: "#265CFF",
    accentBright: "#6E95FF",
    success: "#1F8A5B",
    warning: "#B87314",
    warningSoft: "#F3EAD8",
    danger: "#C93B3B",
    hairline: "#D5D2C8",
    hairlineSoft: "#E2DFD6",
    selectionBg: "#C9DBFF",
    selectionFg: "#11161F",
    syntaxKeyword: "#3B59B5",
    syntaxString: "#2F7A57",
    syntaxNumber: "#9E661F",
    syntaxType: "#7551A3",
    syntaxFunction: "#32649E",
  },
  cobalt: {
    id: "cobalt",
    label: "钴蓝夜幕",
    canvas: "#0F1420",
    surface: "#161D2C",
    human: "#1A2540",
    code: "#131A27",
    ink: "#E6E9EF",
    inkSecondary: "#A3ACBA",
    inkMuted: "#6B7586",
    accent: "#5B8CFF",
    accentBright: "#A8C3FF",
    success: "#3FB27F",
    warning: "#E0A84A",
    warningSoft: "#2E2615",
    danger: "#F06A6A",
    hairline: "#232B3B",
    hairlineSoft: "#1C2433",
    selectionBg: "#2E4C8C",
    selectionFg: "#F4F7FF",
    syntaxKeyword: "#7D9CE6",
    syntaxString: "#63B08E",
    syntaxNumber: "#CFA463",
    syntaxType: "#A68FD9",
    syntaxFunction: "#76A8DE",
  },
  obsidian: {
    id: "obsidian",
    label: "暖墨炭纸",
    canvas: "#1A1917",
    surface: "#23221F",
    human: "#262A33",
    code: "#201F1C",
    ink: "#ECE8E1",
    inkSecondary: "#B0AA9F",
    inkMuted: "#7D776D",
    accent: "#6E93FF",
    accentBright: "#B4C9FF",
    success: "#4CAF7D",
    warning: "#D99A3D",
    warningSoft: "#33291A",
    danger: "#E06464",
    hairline: "#34322D",
    hairlineSoft: "#2B2925",
    selectionBg: "#334A78",
    selectionFg: "#F6F3EC",
    syntaxKeyword: "#87A0DB",
    syntaxString: "#6DB08D",
    syntaxNumber: "#CC9C59",
    syntaxType: "#AE95CE",
    syntaxFunction: "#7EA8D4",
  },
};

export const TUI_GLYPHS = {
  brand: "▲",
  running: "◌",
  incomplete: "○",
  success: "✓",
  failure: "✕",
  queued: "⋯",
  approvalBar: "▍",
  trigger: "◷",
  notice: "●",
  prompt: "›",
  scrollDown: "↓",
} as const;

export const TUI_LAYOUT = {
  leftGutter: 2,
  maxProseColumns: 100,
  minOverlayColumns: 60,
  overlayWidthPercent: 82,
  overlayMaxHeightPercent: 80,
  longPasteLineThreshold: 12,
  longPasteCharThreshold: 2000,
  maxInputHistory: 500,
  mainHistoryInitialWindow: 30,
  mainHistoryLoadBatch: 30,
  approvalPreviewLines: 3,
  linkConfirmWindowMs: 3000,
  exitConfirmWindowMs: 1500,
} as const;

export const TUI_MOTION = {
  splashMaxFps: 15,
  particleMaxFps: 20,
  activeMaxFps: 12,
  footerMaxFps: 4,
  streamMaxFps: 30,
  spinnerFrameMs: 90,
  sweepActiveMs: 2400,
  sweepPauseMs: 1600,
  breathCycleMs: 1200,
  splashFadeMs: 300,
  bootConvergeMs: 1400,
  bootFlashMs: 1100,
  bootHoldMs: 500,
  bootTotalMs: 3000,
  wordmarkRevealStartMs: 750,
  wordmarkRevealDurationMs: 750,
  exitDissolveMs: 850,
} as const;

export function isTuiThemeId(raw: string): raw is TuiThemeId {
  return raw === "paper" || raw === "cobalt" || raw === "obsidian";
}

export function getTuiTheme(id: TuiThemeId): TuiThemeTokens {
  return TUI_THEMES[id];
}

export function createTuiMarkdownSyntaxStyle(
  theme: TuiThemeTokens,
  owner: NativeResourceOwner,
): SyntaxStyle {
  return SyntaxStyle.fromStyles(
    {
      default: { fg: theme.ink },
      "markup.heading": { fg: theme.ink, bold: true },
      "markup.heading.1": { fg: theme.ink, bold: true },
      "markup.heading.2": { fg: theme.ink, bold: true },
      "markup.heading.3": { fg: theme.ink, bold: true },
      "markup.strong": { fg: theme.ink, bold: true },
      "markup.italic": { fg: theme.ink, italic: true },
      "markup.strikethrough": { fg: theme.inkMuted, strikethrough: true },
      "markup.raw": { fg: theme.syntaxKeyword, bg: theme.code },
      "markup.raw.block": { fg: theme.inkSecondary, bg: theme.code },
      "markup.link": { fg: theme.accent, underline: true },
      "markup.link.label": { fg: theme.accent, underline: true },
      "markup.link.url": { fg: theme.accent, underline: true },
      "markup.quote": { fg: theme.inkSecondary, italic: true },
      "markup.list": { fg: theme.accent },
      conceal: { fg: theme.inkMuted },
      keyword: { fg: theme.syntaxKeyword },
      string: { fg: theme.syntaxString },
      number: { fg: theme.syntaxNumber },
      comment: { fg: theme.inkMuted, italic: true },
      function: { fg: theme.syntaxFunction },
      type: { fg: theme.syntaxType },
      operator: { fg: theme.inkSecondary },
      punctuation: { fg: theme.inkMuted },
    },
    owner,
  );
}
