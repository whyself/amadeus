import type { ToolCallIntent } from "../core/types.ts";
import type {
  ApprovalHandler,
  DecisionRank,
  PermissionDecision,
  PermissionMode,
  PermissionPolicyConfig,
  ResolvedPolicyTarget,
  ToolDefinition,
  TurnPermissionOverride,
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

interface StaticEvalDetail {
  readonly decision: PermissionDecision;
  readonly argSensitive: boolean;
  readonly matchedExplicitRule: boolean;
}

function evaluateStaticPolicyDetailed(
  call: ToolCallIntent,
  tool: Pick<ToolDefinition, "riskLevel">,
  policy: PermissionPolicyConfig,
  fallbackDecision?: PermissionDecision,
): StaticEvalDetail {
  for (const rule of policy.deny) {
    if (matchesToolPattern(rule.tool, call.name) && testArgPattern(rule.argPattern, call.argumentsJson)) {
      return {
        decision: { decision: "deny", reason: rule.reason },
        argSensitive: rule.argPattern !== undefined,
        matchedExplicitRule: true,
      };
    }
  }

  for (const rule of policy.ask) {
    if (matchesToolPattern(rule.tool, call.name) && testArgPattern(rule.argPattern, call.argumentsJson)) {
      return {
        decision: {
          decision: "ask",
          reason: rule.reason,
        },
        argSensitive: rule.argPattern !== undefined,
        matchedExplicitRule: true,
      };
    }
  }

  if (fallbackDecision?.decision === "deny") {
    return {
      decision: fallbackDecision,
      argSensitive: false,
      matchedExplicitRule: false,
    };
  }

  for (const rule of policy.allow) {
    if (matchesToolPattern(rule.tool, call.name) && testArgPattern(rule.argPattern, call.argumentsJson)) {
      return {
        decision: { decision: "allow" },
        argSensitive: false,
        matchedExplicitRule: true,
      };
    }
  }

  if (fallbackDecision !== undefined) {
    return {
      decision: fallbackDecision,
      argSensitive: false,
      matchedExplicitRule: false,
    };
  }

  if (tool.riskLevel === "read_only") {
    return { decision: { decision: "allow" }, argSensitive: false, matchedExplicitRule: false };
  }

  return {
    decision: {
      decision: "ask",
      reason: `Tool "${call.name}" has risk level "${tool.riskLevel}" and requires confirmation.`,
    },
    argSensitive: false,
    matchedExplicitRule: false,
  };
}

export function evaluateStaticPolicy(
  call: ToolCallIntent,
  tool: ToolDefinition,
  policy: PermissionPolicyConfig,
): PermissionDecision {
  return evaluateStaticPolicyDetailed(call, tool, policy).decision;
}

function evaluateTurnOverride(
  call: ToolCallIntent,
  override: TurnPermissionOverride | undefined,
): {
  readonly decision: PermissionDecision;
  readonly forcedAsk: boolean;
  readonly argSensitive: boolean;
} | null {
  if (!override) return null;
  if (override.deny) {
    for (const rule of override.deny) {
      if (matchesToolPattern(rule.tool, call.name) && testArgPattern(rule.argPattern, call.argumentsJson)) {
        return {
          decision: { decision: "deny", reason: rule.reason },
          forcedAsk: false,
          argSensitive: rule.argPattern !== undefined,
        };
      }
    }
  }
  if (override.ask) {
    for (const rule of override.ask) {
      if (matchesToolPattern(rule.tool, call.name) && testArgPattern(rule.argPattern, call.argumentsJson)) {
        return {
          decision: { decision: "ask", reason: rule.reason },
          forcedAsk: true,
          argSensitive: rule.argPattern !== undefined,
        };
      }
    }
  }
  return null;
}

function collectAskReasons(
  decisions: readonly (PermissionDecision | undefined)[],
): readonly string[] {
  const reasons: string[] = [];
  const seen = new Set<string>();
  const pushReason = (reason: string): void => {
    const trimmed = reason.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) return;
    seen.add(trimmed);
    reasons.push(trimmed);
  };

  for (const decision of decisions) {
    if (decision?.decision === "ask") {
      pushReason(decision.reason);
    }
  }

  return reasons;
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
    readonly policyTarget?: ResolvedPolicyTarget;
    readonly turnPolicy?: TurnPermissionOverride;
    readonly requestApproval?: ApprovalHandler;
    readonly signal: AbortSignal;
  }): Promise<AuthorizationOutcome> {
    const outerStatic = evaluateStaticPolicyDetailed(params.call, params.tool, this.policy);
    const outerTurn = evaluateTurnOverride(params.call, params.turnPolicy);

    let innerStatic: StaticEvalDetail | null = null;
    let innerTurn: ReturnType<typeof evaluateTurnOverride> = null;
    if (params.policyTarget) {
      const targetCall: ToolCallIntent = {
        id: params.call.id,
        name: params.policyTarget.toolName,
        argumentsJson: params.policyTarget.argumentsJson,
      };
      innerStatic = evaluateStaticPolicyDetailed(
        targetCall,
        { riskLevel: params.policyTarget.riskLevel },
        this.policy,
        params.policyTarget.defaultDecision,
      );
      innerTurn = evaluateTurnOverride(targetCall, params.turnPolicy);
    }

    const hookStrictest = mergeTightenOnly({ decision: "allow" }, params.hookDecisions);
    const effectiveRiskLevel = params.policyTarget?.riskLevel ?? params.tool.riskLevel;
    const nonReadOnlyAsk: PermissionDecision | undefined =
      params.turnPolicy?.requireAskNonReadOnly === true && effectiveRiskLevel !== "read_only"
        ? {
            decision: "ask",
            reason: `Trigger policy requires explicit approval for ${effectiveRiskLevel} tool "${params.policyTarget?.toolName ?? params.call.name}".`,
          }
        : undefined;
    const finalDecision = mergeTightenOnly(outerStatic.decision, [
      innerStatic?.decision,
      outerTurn?.decision,
      innerTurn?.decision,
      nonReadOnlyAsk,
      hookStrictest,
    ]);

    if (finalDecision.decision === "deny") {
      const source =
        outerTurn?.decision.decision === "deny" || innerTurn?.decision.decision === "deny"
          ? "turn_policy"
          : hookStrictest.decision === "deny"
            ? "pre_tool_use"
            : "permission_policy";
      return Promise.resolve({ allowed: false, hookName: source, reason: finalDecision.reason });
    }

    if (finalDecision.decision === "allow") {
      return Promise.resolve({ allowed: true });
    }

    const forced =
      outerTurn?.forcedAsk === true ||
      innerTurn?.forcedAsk === true ||
      nonReadOnlyAsk !== undefined ||
      params.turnPolicy?.disableFullAccess === true;

    if (!forced && this.mode === "full_access") {
      return Promise.resolve({ allowed: true });
    }

    const effectiveToolLabel = params.policyTarget?.toolName ?? params.call.name;

    if (params.signal.aborted) {
      return Promise.resolve({
        allowed: false,
        hookName: "user_approval",
        reason: `Tool "${effectiveToolLabel}" approval aborted.`,
      });
    }

    if (!params.requestApproval) {
      return Promise.resolve({
        allowed: false,
        hookName: "permission_gate",
        reason: `Tool "${effectiveToolLabel}" requires user approval, but no approval handler is available.`,
      });
    }

    const argSensitive =
      outerStatic.argSensitive ||
      (innerStatic?.argSensitive ?? false) ||
      (outerTurn?.argSensitive ?? false) ||
      (innerTurn?.argSensitive ?? false);
    const hookTriggeredAsk = hookStrictest.decision === "ask";
    const sessionMemoryAllowed = !forced && !argSensitive && !hookTriggeredAsk;

    const requestApproval = params.requestApproval;
    const reasons = collectAskReasons([
      outerTurn?.decision,
      innerTurn?.decision,
      nonReadOnlyAsk,
      ...params.hookDecisions,
      innerStatic?.decision,
      outerStatic.decision,
    ]);
    return this.enqueueApproval(async (): Promise<AuthorizationOutcome> => {
      if (params.signal.aborted) {
        return {
          allowed: false,
          hookName: "user_approval",
          reason: `Tool "${effectiveToolLabel}" approval aborted.`,
        };
      }
      if (!forced && this.mode === "full_access") {
        return { allowed: true };
      }

      const response = await requestApproval(
        {
          call: params.call,
          args: params.args,
          tool: params.tool,
          reasons,
          ...(forced ? { forced: true } : {}),
          ...(params.policyTarget ? { targetToolName: params.policyTarget.toolName } : {}),
          ...(params.policyTarget?.targetDigest !== undefined
            ? { targetDigest: params.policyTarget.targetDigest }
            : {}),
          sessionMemoryAllowed,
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
            reason: response.reason ?? `User denied tool "${effectiveToolLabel}".`,
          };
      }
    });
  }
}
