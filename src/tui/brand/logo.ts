import { fg, StyledText } from "@opentui/core";
import type { TextChunk } from "@opentui/core";
import {
  AMADEUS_LOGO_MASK,
  computeSweepLogoCells,
  interpolateHexColor,
} from "../design/animation.ts";
import type { LogoCellColor } from "../design/animation.ts";
import { TUI_GLYPHS, TUI_MOTION } from "../design/tokens.ts";
import type { TuiThemeTokens } from "../design/tokens.ts";

export { AMADEUS_LOGO_MASK, computeSweepLogoCells, interpolateHexColor };
export type { LogoCellColor };

export type BrandRunTone = "idle" | "running" | "approval" | "error";

export interface FooterGlyphFrame {
  readonly glyph: string;
  readonly color: string;
}

function plainChunk(text: string): TextChunk {
  return { __isChunk: true, text };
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
