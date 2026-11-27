import { fg, StyledText } from "@opentui/core";
import type { TextChunk } from "@opentui/core";
import { TUI_GLYPHS, TUI_MOTION } from "../design/tokens.ts";
import type { TuiThemeTokens } from "../design/tokens.ts";

export const AMADEUS_LOGO_MASK: readonly string[] = [
  "           ▄███         ",
  "          ██████        ",
  "        ▄████▀███       ",
  "       ▄███▀  ▀███      ",
  "     ▄████     ████     ",
  "    ▄███▀ ▄▄▄▄▄▄████▄▄▄▄",
  "  ▄███▀  ▀▀▀▀▀▀▀██████▀▀",
  " ▄████▄▄▄▄▄▄▄▄   ███▀   ",
  "███████▀▀▀▀▀    ██▀     ",
  "▀▀▀▀           █▀       ",
];

export type BrandRunTone = "idle" | "running" | "approval" | "error";

export interface LogoCellColor {
  readonly row: number;
  readonly col: number;
  readonly ch: string;
  readonly color: string | null;
}

export interface FooterGlyphFrame {
  readonly glyph: string;
  readonly color: string;
}

function parseHexRgb(hex: string): readonly [number, number, number] {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  const r = Number.parseInt(clean.slice(0, 2), 16) || 0;
  const g = Number.parseInt(clean.slice(2, 4), 16) || 0;
  const b = Number.parseInt(clean.slice(4, 6), 16) || 0;
  return [r, g, b];
}

function formatHexRgb(r: number, g: number, b: number): string {
  const clamp = (n: number): string =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, "0");
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

export function interpolateHexColor(fromHex: string, toHex: string, ratio: number): string {
  const t = Math.max(0, Math.min(1, ratio));
  const [r1, g1, b1] = parseHexRgb(fromHex);
  const [r2, g2, b2] = parseHexRgb(toHex);
  return formatHexRgb(r1 + (r2 - r1) * t, g1 + (g2 - g1) * t, b1 + (b2 - b1) * t);
}

function plainChunk(text: string): TextChunk {
  return { __isChunk: true, text };
}

export function computeSweepLogoCells(
  theme: TuiThemeTokens,
  elapsedMs: number,
  reducedMotion: boolean,
): readonly LogoCellColor[] {
  const totalCycleMs = TUI_MOTION.sweepActiveMs + TUI_MOTION.sweepPauseMs;
  const cycleMs = reducedMotion ? TUI_MOTION.sweepActiveMs : ((elapsedMs % totalCycleMs) + totalCycleMs) % totalCycleMs;
  const inSweep = !reducedMotion && cycleMs < TUI_MOTION.sweepActiveMs;
  const progress = inSweep ? cycleMs / TUI_MOTION.sweepActiveMs : -1;
  const maxDiag = 24 + 10 * 1.4;
  const bandCenter = progress * (maxDiag + 10) - 5;
  const bandHalfWidth = 3.6;

  const cells: LogoCellColor[] = [];
  for (let row = 0; row < AMADEUS_LOGO_MASK.length; row++) {
    const line = AMADEUS_LOGO_MASK[row] ?? "";
    for (let col = 0; col < line.length; col++) {
      const ch = line[col] ?? " ";
      if (ch === " ") {
        cells.push({ row, col, ch, color: null });
        continue;
      }
      if (!inSweep) {
        cells.push({ row, col, ch, color: theme.ink });
        continue;
      }
      const diag = col + (AMADEUS_LOGO_MASK.length - 1 - row) * 1.4;
      const dist = Math.abs(diag - bandCenter);
      if (dist <= bandHalfWidth) {
        const strength = 1 - dist / bandHalfWidth;
        const color = interpolateHexColor(theme.accent, theme.accentBright, strength);
        cells.push({ row, col, ch, color });
      } else {
        cells.push({ row, col, ch, color: theme.ink });
      }
    }
  }
  return cells;
}

export function renderSweepLogoStyledText(
  theme: TuiThemeTokens,
  elapsedMs: number,
  reducedMotion: boolean,
): StyledText {
  const cells = computeSweepLogoCells(theme, elapsedMs, reducedMotion);
  const chunks: TextChunk[] = [];
  const cols = AMADEUS_LOGO_MASK[0]?.length ?? 24;
  const totalRows = AMADEUS_LOGO_MASK.length;

  for (let row = 0; row < totalRows; row++) {
    for (let col = 0; col < cols; col++) {
      const cell = cells[row * cols + col];
      if (!cell || cell.color === null) {
        chunks.push(plainChunk(" "));
      } else {
        chunks.push(fg(cell.color)(cell.ch));
      }
    }
    if (row < totalRows - 1) {
      chunks.push(plainChunk("\n"));
    }
  }
  return new StyledText(chunks);
}

export function computeFooterGlyphFrame(
  theme: TuiThemeTokens,
  tone: BrandRunTone,
  elapsedMs: number,
  reducedMotion: boolean,
): FooterGlyphFrame {
  if (tone === "approval") {
    return { glyph: TUI_GLYPHS.brand, color: theme.warning };
  }
  if (tone === "error") {
    return { glyph: TUI_GLYPHS.brand, color: theme.danger };
  }
  if (tone === "idle") {
    return { glyph: TUI_GLYPHS.brand, color: theme.inkMuted };
  }
  if (reducedMotion) {
    return { glyph: TUI_GLYPHS.brand, color: theme.accent };
  }
  const phase = ((elapsedMs % TUI_MOTION.breathCycleMs) / TUI_MOTION.breathCycleMs) * Math.PI * 2;
  const ratio = (Math.sin(phase) + 1) / 2;
  return {
    glyph: TUI_GLYPHS.brand,
    color: interpolateHexColor(theme.inkMuted, theme.accent, ratio),
  };
}

export function computeRunningToolGlyphColor(
  theme: TuiThemeTokens,
  elapsedMs: number,
  reducedMotion: boolean,
): string {
  if (reducedMotion) return theme.accent;
  const phase = ((elapsedMs % TUI_MOTION.breathCycleMs) / TUI_MOTION.breathCycleMs) * Math.PI * 2;
  const ratio = (Math.sin(phase) + 1) / 2;
  return interpolateHexColor(theme.inkMuted, theme.accent, ratio);
}
