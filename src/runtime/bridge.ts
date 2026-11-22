import type { AgentLoopContext, AgentLoopDeps } from "../core/agent-loop.ts";
import type { AgentLoopEvent, ToolCallIntent, ToolExecutionOutcome } from "../core/types.ts";
import type { HookRunner } from "./hooks.ts";
import type { PermissionGate } from "./permission.ts";
import type { ToolRegistry } from "./tool-registry.ts";
import type { ApprovalHandler, HookBlockedRecord } from "./types.ts";

export interface RuntimeBridgeOptions {
  readonly tools: ToolRegistry;
  readonly hooks: HookRunner;
  readonly permissions: PermissionGate;
  readonly requestApproval?: ApprovalHandler;
  readonly onBlocked?: (record: HookBlockedRecord) => Promise<void> | void;
}

export interface RuntimeLoopBridge {
  wrapGetContext(
    baseGetContext: () => Promise<AgentLoopContext>,
  ): () => Promise<AgentLoopContext>;
  readonly executeTool: AgentLoopDeps["executeTool"];
  readonly isConcurrencySafe: (toolName: string) => boolean;
  wrapOnEvent(
    baseOnEvent: (event: AgentLoopEvent) => Promise<void> | void,
  ): (event: AgentLoopEvent) => Promise<void>;
}

export function createRuntimeBridge(options: RuntimeBridgeOptions): RuntimeLoopBridge {
  return {
    wrapGetContext(baseGetContext) {
      return async () => {
        const ctx = await baseGetContext();
        return options.hooks.runBeforeLlm(ctx);
      };
    },

    isConcurrencySafe(toolName: string): boolean {
      return options.tools.isConcurrencySafe(toolName);
    },

    async executeTool(
      call: ToolCallIntent,
      args: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<ToolExecutionOutcome> {
      const tool = options.tools.get(call.name);
      if (!tool) {
        const reason = `Unknown tool "${call.name}".`;
        await options.onBlocked?.({
          hookName: "tool_registry",
          toolName: call.name,
          reason,
        });
        return { output: `Error: ${reason}`, isError: true };
      }

      const hookDecisions = await options.hooks.runPreToolUse({
        call,
        args,
        tool,
        signal,
      });

      const auth = await options.permissions.authorize({
        call,
        args,
        tool,
        hookDecisions,
        ...(options.requestApproval ? { requestApproval: options.requestApproval } : {}),
        signal,
      });

      if (!auth.allowed) {
        if (signal.aborted && auth.hookName === "user_approval") {
          return {
            output: `Error: tool "${call.name}" skipped because the operation was aborted.`,
            isError: true,
          };
        }
        await options.onBlocked?.({
          hookName: auth.hookName,
          toolName: call.name,
          reason: auth.reason,
        });
        return {
          output: `Error: permission denied (${auth.hookName}): ${auth.reason}`,
          isError: true,
        };
      }

      if (signal.aborted) {
        return {
          output: `Error: tool "${call.name}" skipped because the operation was aborted.`,
          isError: true,
        };
      }

      let outcome: ToolExecutionOutcome;
      try {
        const returned = await tool.execute(args, { signal });
        if (typeof returned === "string") {
          outcome = { output: returned, isError: false };
        } else {
          outcome = {
            output: returned.output,
            isError: false,
            ...(returned.images && returned.images.length > 0 ? { images: returned.images } : {}),
          };
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        outcome = { output: `Error: tool "${call.name}" failed: ${detail}`, isError: true };
      }

      return options.hooks.runPostToolUse({
        call,
        args,
        tool,
        output: outcome.output,
        isError: outcome.isError,
        ...(outcome.images && outcome.images.length > 0 ? { images: outcome.images } : {}),
      });
    },

    wrapOnEvent(baseOnEvent) {
      return async (event: AgentLoopEvent) => {
        await baseOnEvent(event);
        if (event.type === "turn_end" || event.type === "loop_aborted") {
          await options.hooks.runOnTurnEnd({ event });
        }
      };
    },
  };
}
