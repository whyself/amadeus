import { bold, BoxRenderable, fg, TextRenderable } from "@opentui/core";
import type { RenderContext, TextChunk } from "@opentui/core";
import type { ActiveModelSnapshot } from "../../../host/types.ts";
import type { ModelProfileSummary } from "../../../providers/models-config.ts";
import type { TuiThemeTokens } from "../../design/tokens.ts";
import { styledLine } from "../../ui/primitives.ts";

export interface ModelWindowOverflowInfo {
  readonly overflows: boolean;
  readonly currentTokens: number;
  readonly targetInputBudget: number;
}

export function getModelWindowOverflowInfo(
  currentContextTokens: number,
  target: { readonly contextWindow: number; readonly maxOutputTokens: number },
): ModelWindowOverflowInfo {
  const currentTokens = Math.max(0, Math.floor(currentContextTokens));
  const targetInputBudget = Math.max(0, target.contextWindow - target.maxOutputTokens);
  return {
    overflows: currentTokens > 0 && currentTokens >= targetInputBudget,
    currentTokens,
    targetInputBudget,
  };
}

export interface ModelPanelRenderParams {
  readonly ctx: RenderContext;
  readonly body: BoxRenderable;
  readonly theme: TuiThemeTokens;
  readonly activeModel: ActiveModelSnapshot;
  readonly profiles: readonly ModelProfileSummary[];
  readonly selectedIndex: number;
  readonly selectedEffort: string | null;
  readonly currentContextTokens?: number;
}

function formatContextWindowShort(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}

function formatProtocolShort(protocol: string | undefined): string {
  switch (protocol ?? "") {
    case "anthropic-messages":
      return "anthropic";
    case "openai-completions":
      return "completions";
    case "openai-responses":
      return "responses";
    default:
      return protocol ?? "custom";
  }
}

export function renderModelPanelBody(params: ModelPanelRenderParams): void {
  const { ctx, body, theme, activeModel, profiles, selectedIndex, selectedEffort } = params;
  const currentContextTokens = params.currentContextTokens ?? 0;
  const activeInList = profiles.some((p) => p.id === activeModel.profileId);

  if (!activeInList) {
    const effortPart = activeModel.reasoningEffort ? ` · ${activeModel.reasoningEffort}` : "";
    body.add(
      new TextRenderable(ctx, {
        id: "ov-model-orphan",
        content: styledLine([
          fg(theme.warning)("● 当前运行（已移出配置） "),
          fg(theme.ink)(`${activeModel.label}${effortPart}`),
          fg(theme.inkMuted)(` · ${activeModel.modelId}`),
        ]),
        wrapMode: "word",
      }),
    );
  }

  if (profiles.length === 0) {
    const effortPart = activeModel.reasoningEffort ? ` · ${activeModel.reasoningEffort}` : "";
    body.add(
      new TextRenderable(ctx, {
        id: "ov-model-single",
        content: styledLine([
          fg(theme.accent)("● "),
          fg(theme.ink)(`${activeModel.label}${effortPart}`),
          fg(theme.inkMuted)(
            ` (${formatProtocolShort(activeModel.protocol)} · ${activeModel.modelId} · ${formatContextWindowShort(activeModel.contextWindow)})`,
          ),
        ]),
        wrapMode: "word",
      }),
    );
    body.add(
      new TextRenderable(ctx, {
        id: "ov-model-empty-hint",
        content: styledLine([
          fg(theme.inkMuted)("当前未配置多模型档案（可创建 ~/.amadeus/models.yaml 并按 R 重载）"),
        ]),
        wrapMode: "word",
      }),
    );
    return;
  }

  for (let i = 0; i < profiles.length; i++) {
    const profile = profiles[i];
    if (!profile) continue;
    const isSelected = i === selectedIndex;
    const isActive = profile.id === activeModel.profileId;
    const row = new BoxRenderable(ctx, {
      id: `ov-model-${i}`,
      backgroundColor: isSelected ? theme.human : theme.surface,
      flexDirection: "row",
      justifyContent: "space-between",
      gap: 1,
      paddingLeft: 1,
      paddingRight: 1,
    });

    const markColor = isActive ? theme.accent : theme.inkMuted;
    const mark = isActive ? "● " : "  ";
    const nameText = profile.label === profile.id ? profile.id : `${profile.label} (${profile.id})`;
    const detail = `${formatProtocolShort(profile.protocol)} · ${profile.modelId} · ${formatContextWindowShort(profile.contextWindow)}`;

    row.add(
      new TextRenderable(ctx, {
        id: `ov-model-${i}-l`,
        flexShrink: 1,
        overflow: "hidden",
        content: styledLine([
          fg(markColor)(mark),
          isActive ? bold(fg(theme.ink)(nameText)) : fg(theme.ink)(nameText),
          fg(theme.inkMuted)(`  ${detail}`),
        ]),
        wrapMode: "none",
      }),
    );

    const rowOverflow = getModelWindowOverflowInfo(currentContextTokens, profile);
    const rightText = !profile.apiKeyConfigured
      ? "未配置密钥"
      : rowOverflow.overflows
        ? isActive
          ? activeModel.reasoningEffort
            ? `当前 · ${activeModel.reasoningEffort} · ⚠ 窗口偏小`
            : "当前 · ⚠ 窗口偏小"
          : "⚠ 窗口偏小"
        : isActive
          ? activeModel.reasoningEffort
            ? `当前 · ${activeModel.reasoningEffort}`
            : "当前"
          : profile.defaultEffort
            ? `默认 ${profile.defaultEffort}`
            : "";
    const rightColor = !profile.apiKeyConfigured
      ? theme.danger
      : rowOverflow.overflows
        ? theme.warning
        : isActive
          ? theme.success
          : theme.inkMuted;

    row.add(
      new TextRenderable(ctx, {
        id: `ov-model-${i}-r`,
        flexShrink: 0,
        content: styledLine([fg(rightColor)(rightText)]),
        wrapMode: "none",
      }),
    );
    body.add(row);
  }

  const clampedIdx = Math.max(0, Math.min(selectedIndex, profiles.length - 1));
  const highlighted = profiles[clampedIdx];
  if (!highlighted) return;

  const effortChunks: TextChunk[] = [fg(theme.inkSecondary)("思考档位：")];
  if (highlighted.supportedEfforts.length === 0) {
    effortChunks.push(fg(theme.inkMuted)("默认（当前档案不支持调节）"));
  } else {
    for (let i = 0; i < highlighted.supportedEfforts.length; i++) {
      const level = highlighted.supportedEfforts[i];
      if (!level) continue;
      if (i > 0) effortChunks.push(fg(theme.inkMuted)(" "));
      const isChosen = level === selectedEffort;
      effortChunks.push(
        isChosen
          ? bold(fg(theme.accent)(`[${level}]`))
          : fg(theme.inkMuted)(` ${level} `),
      );
    }
  }

  body.add(
    new BoxRenderable(ctx, {
      id: "ov-model-effort-bar",
      marginTop: 1,
      paddingLeft: 1,
      paddingRight: 1,
      border: ["top"],
      borderColor: theme.hairlineSoft,
      paddingTop: 1,
    }),
  );
  const bar = body.getChildren().find((child) => child.id === "ov-model-effort-bar");
  if (bar instanceof BoxRenderable) {
    bar.add(
      new TextRenderable(ctx, {
        id: "ov-model-effort-text",
        content: styledLine(effortChunks),
        wrapMode: "word",
      }),
    );
    if (!highlighted.apiKeyConfigured && highlighted.missingEnvVars.length > 0) {
      bar.add(
        new TextRenderable(ctx, {
          id: "ov-model-missing-env",
          content: styledLine([
            fg(theme.danger)(`缺少环境变量：${highlighted.missingEnvVars.join(", ")}`),
          ]),
          wrapMode: "word",
        }),
      );
    }
    const selectedOverflow = getModelWindowOverflowInfo(currentContextTokens, highlighted);
    if (selectedOverflow.overflows) {
      bar.add(
        new TextRenderable(ctx, {
          id: "ov-model-window-warn",
          content: styledLine([
            fg(theme.warning)(
              `⚠ 当前上下文约 ${formatContextWindowShort(selectedOverflow.currentTokens)}，超出可用窗口 ${formatContextWindowShort(selectedOverflow.targetInputBudget)}，切换后需先 /compact`,
            ),
          ]),
          wrapMode: "word",
        }),
      );
    }
  }
}
