import { fg, StyledText } from "@opentui/core";
import type { TextChunk } from "@opentui/core";
import { estimateDisplayWidth, truncateToDisplayColumns } from "../state/sanitize.ts";
import { TUI_MOTION } from "./tokens.ts";
import type { TuiThemeTokens } from "./tokens.ts";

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

export interface LogoCellColor {
  readonly row: number;
  readonly col: number;
  readonly ch: string;
  readonly color: string | null;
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

export function computeSweepLogoCells(
  theme: TuiThemeTokens,
  elapsedMs: number,
  reducedMotion: boolean,
): readonly LogoCellColor[] {
  const totalCycleMs = TUI_MOTION.sweepActiveMs + TUI_MOTION.sweepPauseMs;
  const cycleMs = reducedMotion
    ? TUI_MOTION.sweepActiveMs
    : ((elapsedMs % totalCycleMs) + totalCycleMs) % totalCycleMs;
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

export const BRAILLE_SPINNER_FRAMES: readonly string[] = [
  "⠋",
  "⠙",
  "⠹",
  "⠸",
  "⠼",
  "⠴",
  "⠦",
  "⠧",
  "⠇",
  "⠏",
];

export const PARTICLE_CANVAS_ROWS = 14;
export const PARTICLE_CANVAS_COLS = 36;
const LOGO_OFFSET_ROW = 2;
const LOGO_OFFSET_COL = 6;

const WORDMARK_LETTERS: readonly string[] = ["A", "M", "A", "D", "E", "U", "S"];

export interface ParticleCanvasCell {
  readonly row: number;
  readonly col: number;
  readonly ch: string;
  readonly color: string | null;
}

export interface ProgressTrackCell {
  readonly index: number;
  readonly ch: string;
  readonly color: string;
}

export interface WordmarkLetterFrame {
  readonly letter: string;
  readonly visible: boolean;
  readonly color: string;
}

interface LogoParticleSeed {
  readonly targetRow: number;
  readonly targetCol: number;
  readonly targetCh: string;
  readonly originRow: number;
  readonly originCol: number;
  readonly exitRow: number;
  readonly exitCol: number;
  readonly stagger: number;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function easeOutCubic(t: number): number {
  const inv = 1 - clamp01(t);
  return 1 - inv * inv * inv;
}

function easeInQuad(t: number): number {
  const x = clamp01(t);
  return x * x;
}

function plainChunk(text: string): TextChunk {
  return { __isChunk: true, text };
}

function hashSeed(row: number, col: number, salt: number): number {
  let h = (Math.imul(row + 17, 73856093) ^ Math.imul(col + 31, 19349663) ^ Math.imul(salt + 13, 83492791)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 3266489917) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

function buildLogoParticleSeeds(): readonly LogoParticleSeed[] {
  const centerRow = (PARTICLE_CANVAS_ROWS - 1) / 2;
  const centerCol = (PARTICLE_CANVAS_COLS - 1) / 2;
  const seeds: LogoParticleSeed[] = [];

  for (let row = 0; row < AMADEUS_LOGO_MASK.length; row++) {
    const line = AMADEUS_LOGO_MASK[row] ?? "";
    for (let col = 0; col < line.length; col++) {
      const ch = line[col] ?? " ";
      if (ch === " ") continue;
      const targetRow = row + LOGO_OFFSET_ROW;
      const targetCol = col + LOGO_OFFSET_COL;
      const h1 = hashSeed(row, col, 1);
      const h2 = hashSeed(row, col, 2);
      const h3 = hashSeed(row, col, 3);

      const angle = ((h1 % 3600) / 3600) * Math.PI * 2;
      const radiusCol = 7.5 + ((h2 % 1000) / 1000) * 13.5;
      const radiusRow = 3.2 + ((h3 % 1000) / 1000) * 5.2;
      const originRow = Math.max(
        0,
        Math.min(PARTICLE_CANVAS_ROWS - 1, targetRow + Math.sin(angle) * radiusRow),
      );
      const originCol = Math.max(
        0,
        Math.min(PARTICLE_CANVAS_COLS - 1, targetCol + Math.cos(angle) * radiusCol),
      );

      const dRow = targetRow - centerRow;
      const dCol = targetCol - centerCol;
      const dirAngle = Math.atan2(dRow, dCol) + (((h1 % 100) / 100) - 0.5) * 0.65;
      const exitCol = targetCol + Math.cos(dirAngle) * (8 + ((h2 % 1000) / 1000) * 12);
      const exitRow = targetRow + Math.sin(dirAngle) * (3.2 + ((h3 % 1000) / 1000) * 5.2);

      const stagger = ((h2 % 1000) / 1000) * 0.28;
      seeds.push({
        targetRow,
        targetCol,
        targetCh: ch,
        originRow,
        originCol,
        exitRow,
        exitCol,
        stagger,
      });
    }
  }
  return seeds;
}

const LOGO_PARTICLE_SEEDS = buildLogoParticleSeeds();

export function computeSpinnerGlyph(elapsedMs: number, reducedMotion: boolean): string {
  if (reducedMotion) return BRAILLE_SPINNER_FRAMES[0] ?? "⠋";
  const safeMs = Math.max(0, elapsedMs);
  const idx = Math.floor(safeMs / TUI_MOTION.spinnerFrameMs) % BRAILLE_SPINNER_FRAMES.length;
  return BRAILLE_SPINNER_FRAMES[idx] ?? "⠋";
}

export function computeFineProgressTrackCells(params: {
  readonly theme: TuiThemeTokens;
  readonly width?: number;
  readonly completedUnits: number;
  readonly totalUnits: number;
  readonly elapsedMs: number;
  readonly reducedMotion: boolean;
}): readonly ProgressTrackCell[] {
  const width = Math.max(4, params.width ?? 16);
  const { theme, completedUnits, totalUnits, elapsedMs, reducedMotion } = params;
  const cells: ProgressTrackCell[] = [];

  const isDeterminate = totalUnits > 1 && completedUnits > 0;
  if (!isDeterminate) {
    if (reducedMotion) {
      for (let i = 0; i < width; i++) {
        cells.push({
          index: i,
          ch: i < 4 ? "━" : "─",
          color: i < 4 ? theme.accent : theme.hairline,
        });
      }
      return cells;
    }
    const cycleMs = 1400;
    const phase = (((elapsedMs % cycleMs) + cycleMs) % cycleMs) / cycleMs;
    const center = phase * (width + 4) - 2;
    const halfSpan = 2.2;
    for (let i = 0; i < width; i++) {
      const dist = Math.abs(i - center);
      if (dist <= halfSpan) {
        const strength = 1 - dist / halfSpan;
        cells.push({
          index: i,
          ch: "━",
          color: interpolateHexColor(theme.accent, theme.accentBright, strength),
        });
      } else {
        cells.push({ index: i, ch: "─", color: theme.hairline });
      }
    }
    return cells;
  }

  const ratio = clamp01(completedUnits / totalUnits);
  const filled =
    completedUnits >= totalUnits
      ? width
      : Math.max(1, Math.min(width - 1, Math.round(ratio * width)));
  const shimmerPhase = reducedMotion
    ? 0.5
    : (Math.sin((((elapsedMs % 900) + 900) % 900) / 900 * Math.PI * 2) + 1) / 2;
  const leadColor = interpolateHexColor(theme.accent, theme.accentBright, 0.35 + shimmerPhase * 0.65);

  for (let i = 0; i < width; i++) {
    if (i < filled - 1) {
      cells.push({ index: i, ch: "━", color: theme.accent });
    } else if (i === filled - 1) {
      cells.push({ index: i, ch: "━", color: leadColor });
    } else {
      cells.push({ index: i, ch: "─", color: theme.hairline });
    }
  }
  return cells;
}

export function renderFineProgressTrackChunks(params: {
  readonly theme: TuiThemeTokens;
  readonly width?: number;
  readonly completedUnits: number;
  readonly totalUnits: number;
  readonly elapsedMs: number;
  readonly reducedMotion: boolean;
}): readonly TextChunk[] {
  const cells = computeFineProgressTrackCells(params);
  return cells.map((cell) => fg(cell.color)(cell.ch));
}

function renderParticleGridToStyledText(cells: readonly ParticleCanvasCell[]): StyledText {
  const chunks: TextChunk[] = [];
  for (let row = 0; row < PARTICLE_CANVAS_ROWS; row++) {
    for (let col = 0; col < PARTICLE_CANVAS_COLS; col++) {
      const cell = cells[row * PARTICLE_CANVAS_COLS + col];
      if (!cell || cell.color === null || cell.ch === " ") {
        chunks.push(plainChunk(" "));
      } else {
        chunks.push(fg(cell.color)(cell.ch));
      }
    }
    if (row < PARTICLE_CANVAS_ROWS - 1) {
      chunks.push(plainChunk("\n"));
    }
  }
  return new StyledText(chunks);
}

function createEmptyCanvas(): { ch: string; color: string | null; priority: number }[] {
  const grid: { ch: string; color: string | null; priority: number }[] = [];
  for (let i = 0; i < PARTICLE_CANVAS_ROWS * PARTICLE_CANVAS_COLS; i++) {
    grid.push({ ch: " ", color: null, priority: -1 });
  }
  return grid;
}

function mapGridToCells(
  grid: readonly { ch: string; color: string | null; priority: number }[],
): readonly ParticleCanvasCell[] {
  const out: ParticleCanvasCell[] = [];
  for (let row = 0; row < PARTICLE_CANVAS_ROWS; row++) {
    for (let col = 0; col < PARTICLE_CANVAS_COLS; col++) {
      const slot = grid[row * PARTICLE_CANVAS_COLS + col];
      out.push({
        row,
        col,
        ch: slot?.ch ?? " ",
        color: slot?.color ?? null,
      });
    }
  }
  return out;
}

export function computeSteadyLogoCanvasCells(
  theme: TuiThemeTokens,
  elapsedMs: number,
  reducedMotion: boolean,
): readonly ParticleCanvasCell[] {
  const grid = createEmptyCanvas();
  const logoCells = computeSweepLogoCells(theme, elapsedMs, reducedMotion);
  const logoCols = AMADEUS_LOGO_MASK[0]?.length ?? 24;
  for (let row = 0; row < AMADEUS_LOGO_MASK.length; row++) {
    for (let col = 0; col < logoCols; col++) {
      const cell = logoCells[row * logoCols + col];
      if (!cell || cell.color === null) continue;
      const idx = (row + LOGO_OFFSET_ROW) * PARTICLE_CANVAS_COLS + (col + LOGO_OFFSET_COL);
      grid[idx] = { ch: cell.ch, color: cell.color, priority: 10 };
    }
  }
  return mapGridToCells(grid);
}

export function computeBootParticleCells(
  theme: TuiThemeTokens,
  elapsedMs: number,
  reducedMotion: boolean,
): readonly ParticleCanvasCell[] {
  if (reducedMotion) {
    return computeSteadyLogoCanvasCells(theme, 0, true);
  }
  const safeMs = Math.max(0, elapsedMs);
  const convergeMs = TUI_MOTION.bootConvergeMs;
  const flashMs = TUI_MOTION.bootFlashMs;
  const holdMs = TUI_MOTION.bootHoldMs;

  if (safeMs < convergeMs) {
    const grid = createEmptyCanvas();
    const globalT = safeMs / convergeMs;
    for (const seed of LOGO_PARTICLE_SEEDS) {
      const localT = clamp01((globalT - seed.stagger) / Math.max(0.1, 1 - seed.stagger));
      if (localT <= 0.02) continue;
      const eased = easeOutCubic(localT);
      const r = Math.round(seed.originRow + (seed.targetRow - seed.originRow) * eased);
      const c = Math.round(seed.originCol + (seed.targetCol - seed.originCol) * eased);
      if (r < 0 || r >= PARTICLE_CANVAS_ROWS || c < 0 || c >= PARTICLE_CANVAS_COLS) continue;
      const ch = localT > 0.72 ? seed.targetCh : localT > 0.42 ? "▪" : localT > 0.18 ? "•" : "·";
      const color =
        localT < 0.35
          ? interpolateHexColor(theme.canvas, theme.accentBright, localT / 0.35)
          : localT < 0.78
            ? interpolateHexColor(theme.accentBright, theme.accent, (localT - 0.35) / 0.43)
            : interpolateHexColor(theme.accent, theme.ink, (localT - 0.78) / 0.22);
      const priority = localT > 0.72 ? 3 + localT : 1 + localT;
      const idx = r * PARTICLE_CANVAS_COLS + c;
      const prev = grid[idx];
      if (!prev || priority >= prev.priority) {
        grid[idx] = { ch, color, priority };
      }
    }
    return mapGridToCells(grid);
  }

  if (safeMs < convergeMs + flashMs) {
    const grid = createEmptyCanvas();
    const flashT = (safeMs - convergeMs) / flashMs;
    const maxDiag = 24 + 10 * 1.4;
    const bandCenter = flashT * (maxDiag + 12) - 6;
    const bandHalfWidth = 5.2;
    for (let row = 0; row < AMADEUS_LOGO_MASK.length; row++) {
      const line = AMADEUS_LOGO_MASK[row] ?? "";
      for (let col = 0; col < line.length; col++) {
        const ch = line[col] ?? " ";
        if (ch === " ") continue;
        const diag = col + (AMADEUS_LOGO_MASK.length - 1 - row) * 1.4;
        const dist = Math.abs(diag - bandCenter);
        let color = theme.ink;
        if (dist <= bandHalfWidth) {
          const strength = 1 - dist / bandHalfWidth;
          color = interpolateHexColor(theme.accent, theme.accentBright, strength);
        }
        const idx = (row + LOGO_OFFSET_ROW) * PARTICLE_CANVAS_COLS + (col + LOGO_OFFSET_COL);
        grid[idx] = { ch, color, priority: 10 };
      }
    }
    return mapGridToCells(grid);
  }

  if (safeMs < convergeMs + flashMs + holdMs) {
    return computeSteadyLogoCanvasCells(theme, 0, true);
  }

  return computeSteadyLogoCanvasCells(theme, safeMs - (convergeMs + flashMs + holdMs), false);
}

export function computeExitParticleCells(
  theme: TuiThemeTokens,
  elapsedMs: number,
  reducedMotion: boolean,
): readonly ParticleCanvasCell[] {
  const grid = createEmptyCanvas();
  if (reducedMotion) {
    return mapGridToCells(grid);
  }
  const safeMs = Math.max(0, elapsedMs);
  const dissolveMs = TUI_MOTION.exitDissolveMs;
  const globalT = clamp01(safeMs / dissolveMs);
  if (globalT >= 1) {
    return mapGridToCells(grid);
  }

  for (const seed of LOGO_PARTICLE_SEEDS) {
    const localT = clamp01((globalT - seed.stagger * 0.55) / Math.max(0.2, 1 - seed.stagger * 0.55));
    if (localT >= 0.98) continue;
    const eased = easeInQuad(localT);
    const r = Math.round(seed.targetRow + (seed.exitRow - seed.targetRow) * eased);
    const c = Math.round(seed.targetCol + (seed.exitCol - seed.targetCol) * eased);
    if (r < 0 || r >= PARTICLE_CANVAS_ROWS || c < 0 || c >= PARTICLE_CANVAS_COLS) continue;
    const ch = localT < 0.25 ? seed.targetCh : localT < 0.52 ? "▪" : localT < 0.78 ? "•" : "·";
    const color =
      localT < 0.32
        ? interpolateHexColor(theme.ink, theme.accent, localT / 0.32)
        : interpolateHexColor(theme.accent, theme.canvas, (localT - 0.32) / 0.68);
    const priority = 2 - localT;
    const idx = r * PARTICLE_CANVAS_COLS + c;
    const prev = grid[idx];
    if (!prev || priority >= prev.priority) {
      grid[idx] = { ch, color, priority };
    }
  }
  return mapGridToCells(grid);
}

export function renderSteadyLogoCanvasStyledText(
  theme: TuiThemeTokens,
  elapsedMs: number,
  reducedMotion: boolean,
): StyledText {
  return renderParticleGridToStyledText(computeSteadyLogoCanvasCells(theme, elapsedMs, reducedMotion));
}

export function renderBootLogoStyledText(
  theme: TuiThemeTokens,
  elapsedMs: number,
  reducedMotion: boolean,
): StyledText {
  return renderParticleGridToStyledText(computeBootParticleCells(theme, elapsedMs, reducedMotion));
}

export function renderExitLogoStyledText(
  theme: TuiThemeTokens,
  elapsedMs: number,
  reducedMotion: boolean,
): StyledText {
  return renderParticleGridToStyledText(computeExitParticleCells(theme, elapsedMs, reducedMotion));
}

export function computeWordmarkFrames(
  theme: TuiThemeTokens,
  stage: "booting" | "ready" | "exiting",
  elapsedMs: number,
  reducedMotion: boolean,
): readonly WordmarkLetterFrame[] {
  if (reducedMotion || stage === "ready") {
    return WORDMARK_LETTERS.map((letter) => ({
      letter,
      visible: true,
      color: theme.inkSecondary,
    }));
  }

  if (stage === "exiting") {
    const p = clamp01(Math.max(0, elapsedMs) / TUI_MOTION.exitDissolveMs);
    if (p >= 0.82) {
      return WORDMARK_LETTERS.map((letter) => ({
        letter,
        visible: false,
        color: theme.canvas,
      }));
    }
    const color = interpolateHexColor(theme.inkSecondary, theme.canvas, p / 0.82);
    return WORDMARK_LETTERS.map((letter) => ({
      letter,
      visible: true,
      color,
    }));
  }

  const safeMs = Math.max(0, elapsedMs);
  const startMs = TUI_MOTION.wordmarkRevealStartMs;
  const stepMs = Math.round(TUI_MOTION.wordmarkRevealDurationMs / WORDMARK_LETTERS.length);
  const fadeWindowMs = 220;

  return WORDMARK_LETTERS.map((letter, idx) => {
    const letterStart = startMs + idx * stepMs;
    if (safeMs < letterStart) {
      return { letter, visible: false, color: theme.canvas };
    }
    const t = clamp01((safeMs - letterStart) / fadeWindowMs);
    const color =
      t < 0.45
        ? interpolateHexColor(theme.canvas, theme.accentBright, t / 0.45)
        : interpolateHexColor(theme.accent, theme.inkSecondary, (t - 0.45) / 0.55);
    return { letter, visible: true, color };
  });
}

export function renderWordmarkStyledText(
  theme: TuiThemeTokens,
  stage: "booting" | "ready" | "exiting",
  elapsedMs: number,
  reducedMotion: boolean,
): StyledText {
  const frames = computeWordmarkFrames(theme, stage, elapsedMs, reducedMotion);
  const chunks: TextChunk[] = [];
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (!frame) continue;
    if (i > 0) chunks.push(plainChunk(" "));
    if (frame.visible) {
      chunks.push(fg(frame.color)(frame.letter));
    } else {
      chunks.push(plainChunk(" "));
    }
  }
  return new StyledText(chunks);
}

export interface ThinkingShimmerCharCell {
  readonly ch: string;
  readonly color: string;
}

export function computeThinkingShimmerCells(params: {
  readonly theme: TuiThemeTokens;
  readonly label?: string;
  readonly elapsedMs: number;
  readonly reducedMotion: boolean;
}): readonly ThinkingShimmerCharCell[] {
  const chars = Array.from(params.label ?? "思考中");
  const { theme, elapsedMs, reducedMotion } = params;
  if (reducedMotion || chars.length === 0) {
    return chars.map((ch) => ({ ch, color: theme.inkSecondary }));
  }
  const cycleMs = 1400;
  const phase = (((elapsedMs % cycleMs) + cycleMs) % cycleMs) / cycleMs;
  const center = phase * (chars.length + 2.4) - 1.2;
  const halfWidth = 1.35;
  return chars.map((ch, idx) => {
    const dist = Math.abs(idx - center);
    if (dist > halfWidth) {
      return { ch, color: theme.inkSecondary };
    }
    const strength = Math.cos((dist / halfWidth) * (Math.PI / 2));
    const color =
      strength > 0.55
        ? interpolateHexColor(theme.accent, theme.accentBright, (strength - 0.55) / 0.45)
        : interpolateHexColor(theme.inkSecondary, theme.accent, strength / 0.55);
    return { ch, color };
  });
}

export function renderThinkingLineStyledText(params: {
  readonly theme: TuiThemeTokens;
  readonly label?: string;
  readonly summary: string | null;
  readonly elapsedMs: number;
  readonly durationSec?: number | null;
  readonly reducedMotion: boolean;
  readonly maxWidth?: number;
}): StyledText {
  const { theme, summary, elapsedMs, durationSec, reducedMotion, maxWidth } = params;
  const label = params.label && params.label.trim().length > 0 ? params.label.trim() : "思考中";
  const spinner = computeSpinnerGlyph(elapsedMs, reducedMotion);
  const shimmerCells = computeThinkingShimmerCells({
    theme,
    label,
    elapsedMs,
    reducedMotion,
  });
  const chunks: TextChunk[] = [
    fg(theme.accent)(spinner),
    plainChunk(" "),
    ...shimmerCells.map((cell) => fg(cell.color)(cell.ch)),
  ];
  let prefixPlain = `${spinner} ${label}`;
  if (durationSec !== undefined && durationSec !== null) {
    const safeSec = Math.max(0, Math.floor(durationSec));
    const secText = `${safeSec}s`;
    chunks.push(plainChunk(" · "), fg(theme.inkMuted)(secText));
    prefixPlain += ` · ${secText}`;
  }
  if (summary && summary.length > 0) {
    let displaySummary = summary;
    if (maxWidth !== undefined) {
      const prefixWidth = estimateDisplayWidth(`${prefixPlain} · `);
      const budget = maxWidth - prefixWidth;
      displaySummary = budget >= 4 ? truncateToDisplayColumns(summary, budget) : "";
    }
    if (displaySummary.length > 0) {
      chunks.push(plainChunk(" · "), fg(theme.inkMuted)(displaySummary));
    }
  }
  return new StyledText(chunks);
}

export function computeAutoscrollStep(anchorY: number, currentY: number): number {
  const delta = currentY - anchorY;
  const absDelta = Math.abs(delta);
  if (absDelta <= 1) return 0;
  const magnitude = Math.min(12, Math.max(1, Math.round(Math.pow(absDelta - 1, 1.35) * 0.6)));
  return delta > 0 ? magnitude : -magnitude;
}
