import {
  bold,
  BoxRenderable,
  fg,
  italic,
  link,
  StyledText,
  TextRenderable,
  underline,
} from "@opentui/core";
import type { MouseEvent, RenderContext, TextChunk } from "@opentui/core";
import { TUI_GLYPHS, TUI_LAYOUT } from "../design/tokens.ts";
import type { TuiThemeTokens } from "../design/tokens.ts";
import { estimateDisplayWidth, truncateToDisplayColumns } from "../state/sanitize.ts";

export function plainChunk(text: string): TextChunk {
  return { __isChunk: true, text };
}

export function styledLine(chunks: readonly TextChunk[]): StyledText {
  return new StyledText([...chunks]);
}

export function createLinkChunk(theme: TuiThemeTokens, label: string, url: string): TextChunk {
  return link(url)(underline(fg(theme.accent)(label)));
}

export function createClickableLinkText(params: {
  readonly ctx: RenderContext;
  readonly id: string;
  readonly theme: TuiThemeTokens;
  readonly label: string;
  readonly url: string;
  readonly onCtrlClick: (displayText: string, url: string) => void;
}): TextRenderable {
  return new TextRenderable(params.ctx, {
    id: params.id,
    content: styledLine([createLinkChunk(params.theme, params.label, params.url)]),
    onMouseDown(event: MouseEvent) {
      if (event.button === 0 && event.modifiers.ctrl) {
        event.preventDefault();
        event.stopPropagation();
        params.onCtrlClick(params.label, params.url);
      }
    },
  });
}

export function createHumanMessageBlock(params: {
  readonly ctx: RenderContext;
  readonly id: string;
  readonly theme: TuiThemeTokens;
  readonly text: string;
  readonly attachmentLabels: readonly string[];
  readonly maxWidth: number;
}): BoxRenderable {
  const box = new BoxRenderable(params.ctx, {
    id: params.id,
    backgroundColor: params.theme.human,
    paddingLeft: 1,
    paddingRight: 1,
    maxWidth: params.maxWidth,
    flexDirection: "column",
  });
  const chunks: TextChunk[] = [bold(fg(params.theme.ink)(params.text))];
  if (params.attachmentLabels.length > 0) {
    chunks.push(plainChunk("\n"));
    for (let i = 0; i < params.attachmentLabels.length; i++) {
      if (i > 0) chunks.push(plainChunk(" "));
      chunks.push(fg(params.theme.inkSecondary)(`[${params.attachmentLabels[i]}]`));
    }
  }
  box.add(
    new TextRenderable(params.ctx, {
      id: `${params.id}-text`,
      content: styledLine(chunks),
      wrapMode: "word",
    }),
  );
  return box;
}

export function createToolLineBlock(params: {
  readonly ctx: RenderContext;
  readonly id: string;
  readonly theme: TuiThemeTokens;
  readonly name: string;
  readonly status: "running" | "success" | "error";
  readonly runningColor: string;
  readonly errorLine?: string;
}): BoxRenderable {
  const box = new BoxRenderable(params.ctx, {
    id: params.id,
    flexDirection: "column",
  });
  updateToolLineBlock(box, params);
  return box;
}

export function updateToolLineBlock(
  box: BoxRenderable,
  params: {
    readonly ctx: RenderContext;
    readonly id: string;
    readonly theme: TuiThemeTokens;
    readonly name: string;
    readonly status: "running" | "success" | "error";
    readonly runningColor: string;
    readonly errorLine?: string;
  },
): void {
  const glyph =
    params.status === "running"
      ? TUI_GLYPHS.running
      : params.status === "success"
        ? TUI_GLYPHS.success
        : TUI_GLYPHS.failure;
  const glyphColor =
    params.status === "running"
      ? params.runningColor
      : params.status === "success"
        ? params.theme.success
        : params.theme.danger;

  const mainChunks: TextChunk[] = [
    fg(glyphColor)(glyph),
    plainChunk(" "),
    fg(params.theme.inkSecondary)(params.name),
  ];

  const mainId = `${params.id}-main`;
  const errId = `${params.id}-err`;
  const children = [...box.getChildren()];
  const existingMain = children.find((child) => child.id === mainId);
  if (existingMain instanceof TextRenderable) {
    existingMain.content = styledLine(mainChunks);
  } else {
    box.add(
      new TextRenderable(params.ctx, {
        id: mainId,
        content: styledLine(mainChunks),
        wrapMode: "word",
      }),
    );
  }

  const existingErr = children.find((child) => child.id === errId);
  if (params.status === "error" && params.errorLine) {
    const errContent = styledLine([plainChunk("  "), fg(params.theme.danger)(params.errorLine)]);
    if (existingErr instanceof TextRenderable) {
      existingErr.content = errContent;
    } else {
      box.add(
        new TextRenderable(params.ctx, {
          id: errId,
          content: errContent,
          wrapMode: "word",
        }),
      );
    }
  } else if (existingErr) {
    box.remove(existingErr);
    existingErr.destroy();
  }
}

export interface ToolGroupItemView {
  readonly id: string;
  readonly name: string;
  readonly status: "running" | "success" | "error";
  readonly argsSummary?: string;
  readonly resultSummary?: string;
  readonly errorLine?: string;
}

export function formatToolGroupCompactSummary(
  items: readonly ToolGroupItemView[],
): {
  readonly state: "running" | "success" | "error";
  readonly headline: string;
  readonly errorCount: number;
} {
  const total = items.length;
  const runningItems = items.filter((item) => item.status === "running");
  const errorCount = items.filter((item) => item.status === "error").length;

  if (runningItems.length > 0) {
    const active = runningItems[runningItems.length - 1];
    const doneCount = total - runningItems.length;
    const currentIndex = Math.min(total, doneCount + 1);
    const activeName = active?.name ?? "tool";
    return {
      state: "running",
      headline: `tool use · ${activeName} (${currentIndex}/${total})`,
      errorCount,
    };
  }

  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
  }
  const entries = [...counts.entries()];
  const shown = entries.slice(0, 3).map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
  const moreSuffix = entries.length > 3 ? " 等" : "";
  const unit = total === 1 ? "1 tool" : `${total} tools`;
  return {
    state: errorCount > 0 ? "error" : "success",
    headline: `${unit} · ${shown.join(", ")}${moreSuffix}`,
    errorCount,
  };
}

export function createToolGroupBlock(params: {
  readonly ctx: RenderContext;
  readonly id: string;
  readonly theme: TuiThemeTokens;
  readonly items: readonly ToolGroupItemView[];
  readonly expanded: boolean;
  readonly spinnerGlyph: string;
  readonly maxWidth: number;
}): BoxRenderable {
  const box = new BoxRenderable(params.ctx, {
    id: params.id,
    maxWidth: params.maxWidth,
    flexDirection: "column",
  });
  updateToolGroupBlock(box, params);
  return box;
}

export function updateToolGroupBlock(
  box: BoxRenderable,
  params: {
    readonly ctx: RenderContext;
    readonly id: string;
    readonly theme: TuiThemeTokens;
    readonly items: readonly ToolGroupItemView[];
    readonly expanded: boolean;
    readonly spinnerGlyph: string;
    readonly maxWidth: number;
    readonly spinnerOnly?: boolean;
  },
): void {
  box.maxWidth = params.maxWidth;

  if (!params.expanded) {
    const summary = formatToolGroupCompactSummary(params.items);
    const glyph =
      summary.state === "running"
        ? params.spinnerGlyph
        : summary.state === "success"
          ? TUI_GLYPHS.success
          : TUI_GLYPHS.failure;
    const glyphColor =
      summary.state === "running"
        ? params.theme.accent
        : summary.state === "success"
          ? params.theme.success
          : params.theme.danger;
    const errorSuffix = summary.errorCount > 0 ? ` · ${summary.errorCount} 失败` : "";
    const hintSuffix = params.maxWidth >= 56 ? "  Ctrl+O 展开" : "";
    const reservedCols =
      2 +
      estimateDisplayWidth(errorSuffix) +
      estimateDisplayWidth(hintSuffix);
    const headlineBudget = Math.max(8, params.maxWidth - reservedCols);
    const clippedHeadline = truncateToDisplayColumns(summary.headline, headlineBudget);

    const chunks: TextChunk[] = [
      fg(glyphColor)(glyph),
      plainChunk(" "),
      fg(params.theme.inkSecondary)(clippedHeadline),
    ];
    if (summary.errorCount > 0) {
      chunks.push(
        plainChunk(" · "),
        fg(params.theme.danger)(`${summary.errorCount} 失败`),
      );
    }
    if (hintSuffix.length > 0) {
      chunks.push(plainChunk("  "), fg(params.theme.inkMuted)("Ctrl+O 展开"));
    }

    const summaryId = `${params.id}-summary`;
    const children = [...box.getChildren()];
    if (children.length === 1 && children[0]?.id === summaryId && children[0] instanceof TextRenderable) {
      children[0].content = styledLine(chunks);
      return;
    }
    for (const child of children) {
      box.remove(child);
      child.destroy();
    }
    box.add(
      new TextRenderable(params.ctx, {
        id: summaryId,
        content: styledLine(chunks),
        wrapMode: "none",
      }),
    );
    return;
  }

  const buildItemLineContent = (item: ToolGroupItemView): ReturnType<typeof styledLine> => {
    const glyph =
      item.status === "running"
        ? params.spinnerGlyph
        : item.status === "success"
          ? TUI_GLYPHS.success
          : TUI_GLYPHS.failure;
    const glyphColor =
      item.status === "running"
        ? params.theme.accent
        : item.status === "success"
          ? params.theme.success
          : params.theme.danger;
    const lineChunks: TextChunk[] = [
      fg(glyphColor)(glyph),
      plainChunk(" "),
      fg(params.theme.inkSecondary)(item.name),
    ];
    if (item.argsSummary && item.argsSummary.length > 0) {
      lineChunks.push(plainChunk("  "), fg(params.theme.inkMuted)(item.argsSummary));
    }
    return styledLine(lineChunks);
  };

  if (params.spinnerOnly) {
    const children = box.getChildren();
    let updatedAny = false;
    for (let i = 0; i < params.items.length; i++) {
      const item = params.items[i];
      if (!item || item.status !== "running") continue;
      const target = children.find((child) => child.id === `${params.id}-item-${i}`);
      if (target instanceof TextRenderable) {
        target.content = buildItemLineContent(item);
        updatedAny = true;
      }
    }
    if (updatedAny) return;
  }

  const children = [...box.getChildren()];
  for (const child of children) {
    box.remove(child);
    child.destroy();
  }

  for (let i = 0; i < params.items.length; i++) {
    const item = params.items[i];
    if (!item) continue;
    box.add(
      new TextRenderable(params.ctx, {
        id: `${params.id}-item-${i}`,
        content: buildItemLineContent(item),
        wrapMode: "word",
      }),
    );
    if (item.status === "error" && item.errorLine) {
      box.add(
        new TextRenderable(params.ctx, {
          id: `${params.id}-err-${i}`,
          content: styledLine([plainChunk("  "), fg(params.theme.danger)(item.errorLine)]),
          wrapMode: "word",
        }),
      );
    } else if (item.status === "success" && item.resultSummary) {
      box.add(
        new TextRenderable(params.ctx, {
          id: `${params.id}-res-${i}`,
          content: styledLine([plainChunk("  "), fg(params.theme.inkMuted)(item.resultSummary)]),
          wrapMode: "word",
        }),
      );
    }
  }
}

export function createThinkingLineNode(
  ctx: RenderContext,
  id: string,
  theme: TuiThemeTokens,
  text: string,
): TextRenderable {
  return new TextRenderable(ctx, {
    id,
    content: styledLine([italic(fg(theme.inkMuted)(text))]),
    wrapMode: "word",
  });
}

export function formatRiskLabel(riskLevel: string): string {
  switch (riskLevel) {
    case "read_only":
      return "只读";
    case "local_write":
      return "中风险";
    case "external_effect":
      return "高风险";
    default:
      return riskLevel;
  }
}

export function createApprovalCardBlock(params: {
  readonly ctx: RenderContext;
  readonly id: string;
  readonly theme: TuiThemeTokens;
  readonly toolLabel: string;
  readonly riskLevel: string;
  readonly queueIndex: number;
  readonly queueTotal: number;
  readonly reasons: readonly string[];
  readonly argumentsJson: string;
  readonly allowSessionMemory: boolean;
  readonly expanded: boolean;
  readonly enteringReason: boolean;
  readonly reasonDraft: string;
  readonly maxWidth: number;
}): BoxRenderable {
  const card = new BoxRenderable(params.ctx, {
    id: params.id,
    backgroundColor: params.theme.warningSoft,
    paddingLeft: 1,
    paddingRight: 1,
    maxWidth: params.maxWidth,
    flexDirection: "column",
  });

  const bar = fg(params.theme.warning)(TUI_GLYPHS.approvalBar);
  const headerChunks: TextChunk[] = [
    bar,
    plainChunk(" "),
    bold(
      fg(params.theme.warning)(
        `需要确认 · ${params.toolLabel} · ${formatRiskLabel(params.riskLevel)}  ${params.queueIndex}/${params.queueTotal}`,
      ),
    ),
  ];
  card.add(
    new TextRenderable(params.ctx, {
      id: `${params.id}-head`,
      content: styledLine(headerChunks),
    }),
  );

  for (let i = 0; i < Math.min(params.reasons.length, 2); i++) {
    const reason = params.reasons[i];
    if (!reason) continue;
    card.add(
      new TextRenderable(params.ctx, {
        id: `${params.id}-reason-${i}`,
        content: styledLine([bar, plainChunk(" "), fg(params.theme.inkSecondary)(reason)]),
        wrapMode: "word",
      }),
    );
  }

  let prettyArgs = params.argumentsJson;
  try {
    prettyArgs = JSON.stringify(JSON.parse(params.argumentsJson), null, params.expanded ? 2 : 0);
  } catch {
    void 0;
  }
  const argLines = prettyArgs.split("\n");
  const visibleArgLines = params.expanded
    ? argLines.slice(0, 24)
    : argLines.slice(0, TUI_LAYOUT.approvalPreviewLines);
  for (let i = 0; i < visibleArgLines.length; i++) {
    const rawLine = visibleArgLines[i] ?? "";
    const line = !params.expanded && rawLine.length > 88 ? `${rawLine.slice(0, 87)}…` : rawLine;
    card.add(
      new TextRenderable(params.ctx, {
        id: `${params.id}-arg-${i}`,
        content: styledLine([bar, plainChunk(" "), fg(params.theme.inkMuted)(line)]),
        wrapMode: "word",
      }),
    );
  }

  if (params.enteringReason) {
    card.add(
      new TextRenderable(params.ctx, {
        id: `${params.id}-reason-input`,
        content: styledLine([
          bar,
          plainChunk(" "),
          fg(params.theme.warning)("拒绝原因: "),
          fg(params.theme.ink)(`${params.reasonDraft}█`),
          plainChunk("  "),
          fg(params.theme.inkMuted)("Enter 提交  Esc 返回"),
        ]),
        wrapMode: "word",
      }),
    );
  } else {
    const hintParts = ["Enter 允许本次"];
    if (params.allowSessionMemory) hintParts.push("S 本会话放行");
    hintParts.push("N 拒绝", "D 拒绝并说明", params.expanded ? "E 收起" : "E 展开");
    card.add(
      new TextRenderable(params.ctx, {
        id: `${params.id}-hints`,
        content: styledLine([bar, plainChunk(" "), fg(params.theme.inkSecondary)(hintParts.join("  "))]),
        wrapMode: "word",
      }),
    );
  }

  return card;
}

export function createCenteredOverlayShell(params: {
  readonly ctx: RenderContext;
  readonly id: string;
  readonly theme: TuiThemeTokens;
  readonly title: string;
  readonly terminalWidth: number;
  readonly terminalHeight: number;
  readonly hintLine: string;
}): {
  readonly backdrop: BoxRenderable;
  readonly modal: BoxRenderable;
  readonly body: BoxRenderable;
} {
  const width = Math.min(
    Math.max(TUI_LAYOUT.minOverlayColumns, Math.floor((params.terminalWidth * TUI_LAYOUT.overlayWidthPercent) / 100)),
    Math.max(20, params.terminalWidth - 4),
  );
  const maxHeight = Math.max(10, Math.floor((params.terminalHeight * TUI_LAYOUT.overlayMaxHeightPercent) / 100));

  const backdrop = new BoxRenderable(params.ctx, {
    id: `${params.id}-backdrop`,
    position: "absolute",
    top: 0,
    left: 0,
    width: "100%",
    height: "100%",
    justifyContent: "center",
    alignItems: "center",
    zIndex: 50,
  });

  const modal = new BoxRenderable(params.ctx, {
    id: params.id,
    width,
    maxHeight,
    backgroundColor: params.theme.surface,
    border: true,
    borderStyle: "single",
    borderColor: params.theme.hairline,
    paddingLeft: 1,
    paddingRight: 1,
    flexDirection: "column",
    gap: 1,
  });

  modal.add(
    new TextRenderable(params.ctx, {
      id: `${params.id}-title`,
      content: styledLine([bold(fg(params.theme.ink)(params.title))]),
    }),
  );

  const body = new BoxRenderable(params.ctx, {
    id: `${params.id}-body`,
    flexDirection: "column",
    flexGrow: 1,
    gap: 0,
  });
  modal.add(body);

  modal.add(
    new TextRenderable(params.ctx, {
      id: `${params.id}-hints`,
      content: styledLine([fg(params.theme.inkMuted)(params.hintLine)]),
      wrapMode: "word",
    }),
  );

  backdrop.add(modal);
  return { backdrop, modal, body };
}
