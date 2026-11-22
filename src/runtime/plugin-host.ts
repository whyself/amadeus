import type { HookRunner } from "./hooks.ts";
import type { ToolRegistry } from "./tool-registry.ts";
import type { AgentPlugin, Disposer, PluginApi } from "./types.ts";

export interface PluginDisposeErrorHandler {
  (pluginName: string, index: number, error: unknown): void;
}

export class PluginHost {
  private readonly loaded = new Map<string, Disposer[]>();
  private readonly loading = new Set<string>();

  constructor(
    private readonly tools: ToolRegistry,
    private readonly hooks: HookRunner,
    private readonly onDisposeError?: PluginDisposeErrorHandler,
  ) {}

  isLoaded(pluginName: string): boolean {
    return this.loaded.has(pluginName);
  }

  loadedPlugins(): readonly string[] {
    return [...this.loaded.keys()];
  }

  async load(plugin: AgentPlugin): Promise<void> {
    const trimmed = plugin.name.trim();
    if (trimmed.length === 0) {
      throw new Error("Plugin name must be a non-empty string.");
    }
    if (this.loaded.has(plugin.name) || this.loading.has(plugin.name)) {
      throw new Error(`Plugin "${plugin.name}" is already loaded.`);
    }

    this.loading.add(plugin.name);
    const disposers: Disposer[] = [];
    const api: PluginApi = {
      pluginName: plugin.name,
      registerTool: (tool) => {
        this.tools.register(tool);
        disposers.push(() => {
          this.tools.unregister(tool.name);
        });
      },
      addHook: (name, handler) => {
        const remove = this.hooks.add(name, handler);
        disposers.push(remove);
      },
      onDispose: (cleanup) => {
        disposers.push(cleanup);
      },
    };

    try {
      await plugin.setup(api);
      this.loaded.set(plugin.name, disposers);
    } catch (error) {
      await this.runLifoDisposers(plugin.name, disposers);
      throw error;
    } finally {
      this.loading.delete(plugin.name);
    }
  }

  async unload(pluginName: string): Promise<void> {
    const disposers = this.loaded.get(pluginName);
    if (!disposers) return;
    this.loaded.delete(pluginName);
    await this.runLifoDisposers(pluginName, disposers);
  }

  async unloadAll(): Promise<void> {
    const names = [...this.loaded.keys()].reverse();
    for (const name of names) {
      await this.unload(name);
    }
  }

  private async runLifoDisposers(pluginName: string, disposers: readonly Disposer[]): Promise<void> {
    for (let i = disposers.length - 1; i >= 0; i--) {
      const cleanup = disposers[i];
      if (!cleanup) continue;
      try {
        await cleanup();
      } catch (error) {
        try {
          this.onDisposeError?.(pluginName, i, error);
        } catch {
          void 0;
        }
      }
    }
  }
}
