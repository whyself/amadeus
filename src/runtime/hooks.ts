import type { AgentLoopContext } from "../core/agent-loop.ts";
import type { ToolExecutionOutcome } from "../core/types.ts";
import type {
  BeforeLlmHook,
  Disposer,
  LifecycleHookMap,
  LifecycleHookName,
  OnTurnEndHook,
  OnTurnEndHookContext,
  PermissionDecision,
  PostToolUseHook,
  PostToolUseHookContext,
  PreToolUseHook,
  PreToolUseHookContext,
} from "./types.ts";

export interface HookErrorHandler {
  (hookName: LifecycleHookName, error: unknown): void;
}

export class HookRunner {
  private readonly beforeLlm: BeforeLlmHook[] = [];
  private readonly preToolUse: PreToolUseHook[] = [];
  private readonly postToolUse: PostToolUseHook[] = [];
  private readonly onTurnEnd: OnTurnEndHook[] = [];

  constructor(private readonly onError?: HookErrorHandler) {}

  add<K extends LifecycleHookName>(name: K, handler: LifecycleHookMap[K]): Disposer {
    switch (name) {
      case "before_llm": {
        const fn = handler as BeforeLlmHook;
        this.beforeLlm.push(fn);
        return () => {
          const idx = this.beforeLlm.indexOf(fn);
          if (idx !== -1) this.beforeLlm.splice(idx, 1);
        };
      }
      case "pre_tool_use": {
        const fn = handler as PreToolUseHook;
        this.preToolUse.push(fn);
        return () => {
          const idx = this.preToolUse.indexOf(fn);
          if (idx !== -1) this.preToolUse.splice(idx, 1);
        };
      }
      case "post_tool_use": {
        const fn = handler as PostToolUseHook;
        this.postToolUse.push(fn);
        return () => {
          const idx = this.postToolUse.indexOf(fn);
          if (idx !== -1) this.postToolUse.splice(idx, 1);
        };
      }
      case "on_turn_end": {
        const fn = handler as OnTurnEndHook;
        this.onTurnEnd.push(fn);
        return () => {
          const idx = this.onTurnEnd.indexOf(fn);
          if (idx !== -1) this.onTurnEnd.splice(idx, 1);
        };
      }
    }
  }

  async runBeforeLlm(context: AgentLoopContext): Promise<AgentLoopContext> {
    let messages = context.messages;
    for (const handler of [...this.beforeLlm]) {
      const next = await handler({
        system: context.system,
        tools: context.tools,
        messages,
      });
      if (next !== undefined) {
        messages = next;
      }
    }
    return {
      system: context.system,
      tools: context.tools,
      messages,
    };
  }

  private notifyError(hookName: LifecycleHookName, error: unknown): void {
    try {
      this.onError?.(hookName, error);
    } catch {
      void 0;
    }
  }

  async runPreToolUse(
    context: PreToolUseHookContext,
  ): Promise<readonly (PermissionDecision | undefined)[]> {
    const decisions: Array<PermissionDecision | undefined> = [];
    for (const handler of [...this.preToolUse]) {
      try {
        decisions.push(await handler(context));
      } catch (error) {
        this.notifyError("pre_tool_use", error);
        const detail = error instanceof Error ? error.message : String(error);
        decisions.push({
          decision: "deny",
          reason: `pre_tool_use hook threw an error (fail-closed): ${detail}`,
        });
      }
    }
    return decisions;
  }

  async runPostToolUse(context: PostToolUseHookContext): Promise<ToolExecutionOutcome> {
    let current: ToolExecutionOutcome = {
      output: context.output,
      isError: context.isError,
      ...(context.images && context.images.length > 0 ? { images: context.images } : {}),
      ...(context.offloadPath ? { offloadPath: context.offloadPath } : {}),
    };
    for (const handler of [...this.postToolUse]) {
      try {
        const next = await handler({
          call: context.call,
          args: context.args,
          tool: context.tool,
          output: current.output,
          isError: current.isError,
          ...(current.images && current.images.length > 0 ? { images: current.images } : {}),
          ...(current.offloadPath ? { offloadPath: current.offloadPath } : {}),
        });
        if (next !== undefined) {
          const preservedOffloadPath =
            !("offloadPath" in next) && current.offloadPath !== undefined
              ? current.offloadPath
              : next.offloadPath;
          current = {
            output: next.output,
            isError: next.isError,
            ...(next.images && next.images.length > 0 ? { images: next.images } : {}),
            ...(preservedOffloadPath !== undefined ? { offloadPath: preservedOffloadPath } : {}),
          };
        }
      } catch (error) {
        this.notifyError("post_tool_use", error);
      }
    }
    return current;
  }

  async runOnTurnEnd(context: OnTurnEndHookContext): Promise<void> {
    for (const handler of [...this.onTurnEnd]) {
      try {
        await handler(context);
      } catch (error) {
        this.notifyError("on_turn_end", error);
      }
    }
  }
}
