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
