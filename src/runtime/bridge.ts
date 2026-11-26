import type { AgentLoopContext, AgentLoopDeps } from "../core/agent-loop.ts";
import type { AgentLoopEvent, ToolCallIntent, ToolExecutionOutcome } from "../core/types.ts";
import type { HookRunner } from "./hooks.ts";
import type { PermissionGate } from "./permission.ts";
import type { ToolRegistry } from "./tool-registry.ts";
import type {
  ApprovalHandler,
  HookBlockedRecord,
  ResolvedPolicyTarget,
  TurnExecutionMeta,
  TurnPermissionOverride,
} from "./types.ts";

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
  createTurnExecuteTool(
    turnPolicy?: TurnPermissionOverride,
    requestApprovalOverride?: ApprovalHandler,
    turnContext?: TurnExecutionMeta,
  ): AgentLoopDeps["executeTool"];
  readonly isConcurrencySafe: (toolName: string) => boolean;
  wrapOnEvent(
    baseOnEvent: (event: AgentLoopEvent) => Promise<void> | void,
  ): (event: AgentLoopEvent) => Promise<void>;
}

function deepFreezeRecord<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreezeRecord(item);
    }
    return Object.freeze(value);
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreezeRecord((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(value);
}

export function createRuntimeBridge(options: RuntimeBridgeOptions): RuntimeLoopBridge {
  const runExecuteTool = async (
    call: ToolCallIntent,
    args: Record<string, unknown>,
    signal: AbortSignal,
    turnPolicy?: TurnPermissionOverride,
    requestApprovalOverride?: ApprovalHandler,
    turnContext?: TurnExecutionMeta,
  ): Promise<ToolExecutionOutcome> => {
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

    const argsSnapshot = deepFreezeRecord(structuredClone(args));

    let resolvedPolicyTarget: ResolvedPolicyTarget | undefined;
    if (tool.resolvePolicyTarget) {
      let resolution;
      try {
        resolution = await tool.resolvePolicyTarget(argsSnapshot, signal);
      } catch (error) {
        if (signal.aborted) {
          return {
            output: `Error: tool "${call.name}" skipped because the operation was aborted.`,
            isError: true,
          };
        }
        const reason = `Policy target resolution failed for "${call.name}": ${error instanceof Error ? error.message : String(error)}`;
        await options.onBlocked?.({
          hookName: "policy_target",
          toolName: call.name,
          reason,
        });
        return { output: `Error: permission denied (policy_target): ${reason}`, isError: true };
      }
      if (signal.aborted) {
        return {
          output: `Error: tool "${call.name}" skipped because the operation was aborted.`,
          isError: true,
        };
      }
      if (resolution.kind === "deny") {
        await options.onBlocked?.({
          hookName: "policy_target",
          toolName: call.name,
          reason: resolution.reason,
        });
        return {
          output: `Error: permission denied (policy_target): ${resolution.reason}`,
          isError: true,
        };
      }
      resolvedPolicyTarget = deepFreezeRecord(structuredClone(resolution.target));
    }

    const hookDecisions = await options.hooks.runPreToolUse({
      call,
      args: argsSnapshot,
      tool,
      ...(resolvedPolicyTarget ? { policyTarget: resolvedPolicyTarget } : {}),
      ...(turnContext?.turnOrigin !== undefined ? { turnOrigin: turnContext.turnOrigin } : {}),
      ...(turnContext?.hasAttachedTriggers !== undefined
        ? { hasAttachedTriggers: turnContext.hasAttachedTriggers }
        : {}),
      ...(turnContext?.trustedChannel !== undefined
        ? { trustedChannel: turnContext.trustedChannel }
        : {}),
      signal,
    });

    const effectiveApproval = requestApprovalOverride ?? options.requestApproval;
    const auth = await options.permissions.authorize({
      call,
      args: argsSnapshot,
      tool,
      hookDecisions,
      ...(resolvedPolicyTarget ? { policyTarget: resolvedPolicyTarget } : {}),
      ...(turnPolicy ? { turnPolicy } : {}),
      ...(effectiveApproval ? { requestApproval: effectiveApproval } : {}),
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
        toolName: resolvedPolicyTarget?.toolName ?? call.name,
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
      const returned = await tool.execute(argsSnapshot, {
        signal,
        ...(resolvedPolicyTarget ? { policyTarget: resolvedPolicyTarget } : {}),
      });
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
      args: argsSnapshot,
      tool,
      output: outcome.output,
      isError: outcome.isError,
      ...(outcome.images && outcome.images.length > 0 ? { images: outcome.images } : {}),
      ...(outcome.offloadPath ? { offloadPath: outcome.offloadPath } : {}),
    });
  };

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

    executeTool(call, args, signal) {
      return runExecuteTool(call, args, signal);
    },

    createTurnExecuteTool(turnPolicy, requestApprovalOverride, turnContext) {
      return (call, args, signal) =>
        runExecuteTool(call, args, signal, turnPolicy, requestApprovalOverride, turnContext);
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
