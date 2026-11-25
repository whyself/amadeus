import type { ToolSchema } from "../core/types.ts";
import type { ToolDefinition, ToolExecutionContext } from "./types.ts";

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): void {
    const toolName = tool.name;
    const trimmed = toolName.trim();
    if (trimmed.length === 0) {
      throw new Error("Tool name must be a non-empty string.");
    }
    if (this.tools.has(toolName)) {
      throw new Error(`Tool "${toolName}" is already registered.`);
    }
    const frozenTool: ToolDefinition = Object.freeze({
      name: toolName,
      description: tool.description,
      inputSchema: tool.inputSchema,
      riskLevel: tool.riskLevel,
      concurrencySafe: tool.concurrencySafe,
      ...(tool.resolvePolicyTarget
        ? {
            resolvePolicyTarget: (args: Readonly<Record<string, unknown>>) =>
              tool.resolvePolicyTarget!(args),
          }
        : {}),
      execute: (args: Record<string, unknown>, ctx: ToolExecutionContext) => tool.execute(args, ctx),
    });
    this.tools.set(toolName, frozenTool);
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): readonly ToolDefinition[] {
    return [...this.tools.values()].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  }

  getSchemas(): readonly ToolSchema[] {
    return this.list().map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
  }

  isConcurrencySafe(name: string): boolean {
    return this.tools.get(name)?.concurrencySafe ?? false;
  }
}
