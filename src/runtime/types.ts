import type { AgentLoopContext } from "../core/agent-loop.ts";
import type {
  AgentLoopEvent,
  ImageInput,
  JsonSchemaObject,
  LlmMessage,
  ToolCallIntent,
  ToolExecutionOutcome,
} from "../core/types.ts";

export type ToolRiskLevel = "read_only" | "local_write" | "external_effect";

export interface ResolvedPolicyTarget {
  readonly toolName: string;
  readonly argumentsJson: string;
  readonly riskLevel: ToolRiskLevel;
  readonly defaultDecision?: PermissionDecision;
  readonly targetDigest?: string;
  readonly binding?: Readonly<Record<string, unknown>>;
}

export type PolicyTargetResolution =
  | { readonly kind: "target"; readonly target: ResolvedPolicyTarget }
  | { readonly kind: "deny"; readonly reason: string };

export interface ToolExecutionContext {
  readonly signal: AbortSignal;
  readonly policyTarget?: ResolvedPolicyTarget;
}

export interface ToolRichOutput {
  readonly output: string;
  readonly images?: readonly ImageInput[];
}

export type ToolReturnValue = string | ToolRichOutput;

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
  readonly riskLevel: ToolRiskLevel;
  readonly concurrencySafe: boolean;
  readonly resolvePolicyTarget?: (
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ) => PolicyTargetResolution | Promise<PolicyTargetResolution>;
  execute(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolReturnValue>;
}

export type PermissionMode = "default" | "full_access";

export type DecisionRank = "allow" | "ask" | "deny";

export type PermissionDecision =
  | { readonly decision: "allow"; readonly reason?: string }
  | { readonly decision: "ask"; readonly reason: string }
  | { readonly decision: "deny"; readonly reason: string };

export interface DenyRule {
  readonly tool: string;
  readonly argPattern?: RegExp;
  readonly reason: string;
}

export interface AskRule {
  readonly tool: string;
  readonly argPattern?: RegExp;
  readonly reason: string;
}

export interface AllowRule {
  readonly tool: string;
  readonly argPattern?: RegExp;
}

export interface PermissionPolicyConfig {
  readonly mode: PermissionMode;
  readonly deny: readonly DenyRule[];
  readonly ask: readonly AskRule[];
  readonly allow: readonly AllowRule[];
}

export interface PathPolicyConfig {
  readonly allowedRoots?: readonly string[];
  readonly protectedWritePaths?: readonly string[];
  readonly extraDenyPaths?: readonly string[];
  readonly extraDenyFilePrefixes?: readonly string[];
}

export interface ApprovalRequest {
  readonly call: ToolCallIntent;
  readonly args: Readonly<Record<string, unknown>>;
  readonly tool: ToolDefinition;
  readonly reasons: readonly string[];
  readonly forced?: boolean;
  readonly targetToolName?: string;
  readonly targetDigest?: string;
  readonly sessionMemoryAllowed?: boolean;
}

export interface TurnPermissionOverride {
  readonly deny?: readonly DenyRule[];
  readonly ask?: readonly AskRule[];
  readonly disableFullAccess?: boolean;
  readonly requireAskNonReadOnly?: boolean;
}

export interface TurnExecutionMeta {
  readonly turnOrigin?: "human" | "system_trigger";
  readonly hasAttachedTriggers?: boolean;
  readonly trustedChannel?: boolean;
}

export type ApprovalResponse =
  | { readonly decision: "deny"; readonly reason?: string }
  | { readonly decision: "allow" };

export type ApprovalHandler = (
  request: ApprovalRequest,
  signal: AbortSignal,
) => Promise<ApprovalResponse>;

export interface HookBlockedRecord {
  readonly hookName: string;
  readonly toolName: string;
  readonly reason: string;
}

export interface BeforeLlmHookContext {
  readonly system: AgentLoopContext["system"];
  readonly tools: AgentLoopContext["tools"];
  readonly messages: readonly LlmMessage[];
}

export interface PreToolUseHookContext {
  readonly call: ToolCallIntent;
  readonly args: Readonly<Record<string, unknown>>;
  readonly tool: ToolDefinition;
  readonly policyTarget?: ResolvedPolicyTarget;
  readonly turnOrigin?: "human" | "system_trigger";
  readonly hasAttachedTriggers?: boolean;
  readonly trustedChannel?: boolean;
  readonly signal: AbortSignal;
}

export interface PostToolUseHookContext {
  readonly call: ToolCallIntent;
  readonly args: Readonly<Record<string, unknown>>;
  readonly tool: ToolDefinition;
  readonly output: string;
  readonly isError: boolean;
  readonly images?: readonly ImageInput[];
  readonly offloadPath?: string;
}

export interface OnTurnEndHookContext {
  readonly event: Extract<AgentLoopEvent, { type: "turn_end" | "loop_aborted" }>;
}

export type BeforeLlmHook = (
  ctx: BeforeLlmHookContext,
) => Promise<readonly LlmMessage[] | void> | readonly LlmMessage[] | void;

export type PreToolUseHook = (
  ctx: PreToolUseHookContext,
) => Promise<PermissionDecision | undefined> | PermissionDecision | undefined;

export type PostToolUseHook = (
  ctx: PostToolUseHookContext,
) => Promise<ToolExecutionOutcome | void> | ToolExecutionOutcome | void;

export type OnTurnEndHook = (ctx: OnTurnEndHookContext) => Promise<void> | void;

export interface LifecycleHookMap {
  readonly before_llm: BeforeLlmHook;
  readonly pre_tool_use: PreToolUseHook;
  readonly post_tool_use: PostToolUseHook;
  readonly on_turn_end: OnTurnEndHook;
}

export type LifecycleHookName = keyof LifecycleHookMap;

export type Disposer = () => void | Promise<void>;

export interface PluginApi {
  readonly pluginName: string;
  registerTool(tool: ToolDefinition): void;
  addHook<K extends LifecycleHookName>(name: K, handler: LifecycleHookMap[K]): void;
  onDispose(cleanup: Disposer): void;
}

export interface AgentPlugin {
  readonly name: string;
  setup(api: PluginApi): void | Promise<void>;
}
