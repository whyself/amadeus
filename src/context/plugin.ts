import type { AgentPlugin } from "../runtime/types.ts";
import { createToolTruncationHook } from "./truncation.ts";
import type { ToolTruncationConfig } from "./truncation.ts";

export interface ContextEnginePluginOptions {
  readonly truncation: ToolTruncationConfig;
}

export function createContextEnginePlugin(options: ContextEnginePluginOptions): AgentPlugin {
  return {
    name: "context-engine",
    setup(api) {
      api.addHook("post_tool_use", createToolTruncationHook(options.truncation));
    },
  };
}
