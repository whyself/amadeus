import type { ToolCallIntent } from "../core/types.ts";
import type {
  ApprovalHandler,
  DecisionRank,
  PermissionDecision,
  PermissionMode,
  PermissionPolicyConfig,
  ToolDefinition,
} from "./types.ts";

const DECISION_SEVERITY: Readonly<Record<DecisionRank, number>> = {
  allow: 0,
  ask: 1,
  deny: 2,
};

export function matchesToolPattern(pattern: string, toolName: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) {
    const prefix = pattern.slice(0, -1);
    return toolName.startsWith(prefix);
  }
  return pattern === toolName;
}

export function mergeTightenOnly(
  base: PermissionDecision,
  overrides: readonly (PermissionDecision | undefined)[],
): PermissionDecision {
  let strictest = base;
  for (const next of overrides) {
    if (!next) continue;
    if (DECISION_SEVERITY[next.decision] > DECISION_SEVERITY[strictest.decision]) {
      strictest = next;
    }
  }
  return strictest;
}

function testArgPattern(pattern: RegExp | undefined, input: string): boolean {
  if (!pattern) return true;
  if (pattern.global || pattern.sticky) {
    pattern.lastIndex = 0;
  }
  return pattern.test(input);
}

export function evaluateStaticPolicy(
  call: ToolCallIntent,
  tool: ToolDefinition,
  policy: PermissionPolicyConfig,
): PermissionDecision {
  for (const rule of policy.deny) {
    if (matchesToolPattern(rule.tool, call.name) && testArgPattern(rule.argPattern, call.argumentsJson)) {
      return { decision: "deny", reason: rule.reason };
    }
  }

  for (const rule of policy.ask) {
    if (matchesToolPattern(rule.tool, call.name) && testArgPattern(rule.argPattern, call.argumentsJson)) {
      return {
        decision: "ask",
        promptTitle: `Allow calling ${call.name}?`,
        riskDetail: rule.riskDetail,
      };
    }
  }

  for (const rule of policy.allow) {
    if (matchesToolPattern(rule.tool, call.name) && testArgPattern(rule.argPattern, call.argumentsJson)) {
      return { decision: "allow" };
    }
  }

  if (tool.riskLevel === "read_only") {
    return { decision: "allow" };
  }

  return {
    decision: "ask",
    promptTitle: `Confirm ${call.name}`,
    riskDetail: `Tool "${call.name}" has risk level "${tool.riskLevel}" and requires confirmation.`,
  };
}

export type AuthorizationOutcome =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly hookName: string; readonly reason: string };

export class PermissionGate {
  private mode: PermissionMode;
  private approvalQueue: Promise<void> = Promise.resolve();

  constructor(private readonly policy: PermissionPolicyConfig) {
    this.mode = policy.mode;
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  setMode(mode: PermissionMode): void {
    this.mode = mode;
  }

  private enqueueApproval<T>(work: () => Promise<T>): Promise<T> {
    const task = this.approvalQueue.then(work);
    this.approvalQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  authorize(params: {
    readonly call: ToolCallIntent;
    readonly args: Readonly<Record<string, unknown>>;
    readonly tool: ToolDefinition;
    readonly hookDecisions: readonly (PermissionDecision | undefined)[];
    readonly requestApproval?: ApprovalHandler;
    readonly signal: AbortSignal;
  }): Promise<AuthorizationOutcome> {
    const staticDecision = evaluateStaticPolicy(params.call, params.tool, this.policy);
    const hookStrictest = mergeTightenOnly({ decision: "allow" }, params.hookDecisions);
    const finalDecision = mergeTightenOnly(staticDecision, [hookStrictest]);

    if (finalDecision.decision === "deny") {
      const source = hookStrictest.decision === "deny" ? "pre_tool_use" : "permission_policy";
      return Promise.resolve({ allowed: false, hookName: source, reason: finalDecision.reason });
    }

    if (finalDecision.decision === "allow") {
      return Promise.resolve({ allowed: true });
    }

    if (this.mode === "full_access") {
      return Promise.resolve({ allowed: true });
    }

    if (!params.requestApproval) {
      return Promise.resolve({
        allowed: false,
        hookName: "permission_gate",
        reason: `Tool "${params.call.name}" requires user approval, but no approval handler is available.`,
      });
    }

    const requestApproval = params.requestApproval;
    const effectiveAsk = hookStrictest.decision === "ask" ? hookStrictest : finalDecision;
    return this.enqueueApproval(async (): Promise<AuthorizationOutcome> => {
      if (params.signal.aborted) {
        return {
          allowed: false,
          hookName: "user_approval",
          reason: `Tool "${params.call.name}" approval aborted.`,
        };
      }
      if (this.mode === "full_access") {
        return { allowed: true };
      }

      const response = await requestApproval(
        {
          call: params.call,
          args: params.args,
          tool: params.tool,
          promptTitle: effectiveAsk.promptTitle,
          riskDetail: effectiveAsk.riskDetail,
        },
        params.signal,
      );

      switch (response.decision) {
        case "allow":
          return { allowed: true };
        case "deny":
          return {
            allowed: false,
            hookName: "user_approval",
            reason: response.reason ?? `User denied tool "${params.call.name}".`,
          };
      }
    });
  }
}
