import { spawn } from "node:child_process";
import { buildMinimalHerdrEnv, resolveTrustedExecutable } from "./core-client.ts";
import type { HerdrAppBridge, HerdrAppSpaceNewParams, HerdrAppSpaceNewResult } from "./types.ts";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface HerdrAppCliBridgeOptions {
  readonly executable?: string;
  readonly herdrSession?: string;
  readonly timeoutMs?: number;
}

export class HerdrAppCliBridge implements HerdrAppBridge {
  private readonly executable: string | undefined;
  private readonly herdrSession: string | undefined;
  private readonly timeoutMs: number;

  constructor(options: HerdrAppCliBridgeOptions = {}) {
    this.executable = options.executable;
    this.herdrSession = options.herdrSession;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  private resolveBin(): string | null {
    return resolveTrustedExecutable(this.executable, ["herdr-app.exe", "herdr-app"]);
  }

  private runCli(
    bin: string,
    args: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      if (args.length === 0) {
        reject(new Error("Refusing to invoke herdr-app with empty arguments."));
        return;
      }
      const env = buildMinimalHerdrEnv(this.herdrSession);
      const child = spawn(bin, [...args], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      let settled = false;

      const finish = (cb: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        cb();
      };

      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
        }
        finish(() => reject(new Error(`herdr-app CLI timed out after ${this.timeoutMs}ms.`)));
      }, this.timeoutMs);

      const onAbort = (): void => {
        try {
          child.kill();
        } catch {
        }
        finish(() => reject(new DOMException("Aborted", "AbortError")));
      };

      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < 256 * 1024) stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 16 * 1024) stderr += chunk.toString("utf8");
      });
      child.on("error", (err) => finish(() => reject(err)));
      child.on("exit", (code) => finish(() => resolve({ exitCode: code ?? 1, stdout, stderr })));
    });
  }

  async isAvailable(
    expectedCoreId: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ readonly available: boolean; readonly reason?: string }> {
    if (this.herdrSession && this.herdrSession !== "default") {
      return {
        available: false,
        reason: `Custom herdr session "${this.herdrSession}" cannot be verified against herdr-app default window.`,
      };
    }
    const bin = this.resolveBin();
    if (!bin) {
      return { available: false, reason: "herdr-app executable was not found." };
    }
    try {
      const res = await this.runCli(bin, ["ls"], signal);
      if (res.exitCode !== 0) {
        return { available: false, reason: res.stderr.trim() || "herdr-app window is not running." };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(res.stdout.trim());
      } catch {
        return {
          available: false,
          reason: "herdr-app ls returned unparseable output.",
        };
      }
      if (!isPlainRecord(parsed) || !Array.isArray(parsed["spaces"])) {
        return {
          available: false,
          reason: "herdr-app ls returned unexpected topology payload.",
        };
      }
      if (expectedCoreId) {
        const appCoreId =
          typeof parsed["core_id"] === "string" && parsed["core_id"].trim().length > 0
            ? parsed["core_id"].trim()
            : isPlainRecord(parsed["core"]) &&
                typeof parsed["core"]["id"] === "string" &&
                parsed["core"]["id"].trim().length > 0
              ? parsed["core"]["id"].trim()
              : undefined;
        if (appCoreId && appCoreId !== expectedCoreId) {
          return {
            available: false,
            reason: `herdr-app window belongs to core "${appCoreId}", expected "${expectedCoreId}".`,
          };
        }
      }
      return { available: true };
    } catch (error) {
      return {
        available: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async spaceNew(
    params: HerdrAppSpaceNewParams,
    expectedCoreId: string | undefined,
    signal?: AbortSignal,
  ): Promise<HerdrAppSpaceNewResult> {
    if (params.argv.length === 0) {
      throw new Error("space.new requires an explicit controlled agent argv.");
    }
    const check = await this.isAvailable(expectedCoreId, signal);
    if (!check.available) {
      throw new Error(check.reason ?? "herdr-app bridge is unavailable.");
    }
    const bin = this.resolveBin();
    if (!bin) {
      throw new Error("herdr-app executable was not found.");
    }
    const payload: Record<string, unknown> = {
      argv: [...params.argv],
      focus: params.focus === true,
      ...(params.name ? { name: params.name } : {}),
      ...(params.cwd ? { folder: params.cwd } : {}),
      ...(params.on && params.on !== "local" ? { machine: params.on } : {}),
      ...(params.task ? { task: params.task } : {}),
    };
    const res = await this.runCli(bin, ["do", "space.new", JSON.stringify(payload)], signal);
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || res.stdout.trim() || "herdr-app do space.new failed.");
    }
    const parsed: unknown = JSON.parse(res.stdout.trim());
    if (!isPlainRecord(parsed) || typeof parsed["space"] !== "string" || typeof parsed["terminal"] !== "string") {
      throw new Error("Invalid response from herdr-app do space.new.");
    }
    return {
      space: parsed["space"],
      ...(typeof parsed["tab"] === "string" ? { tab: parsed["tab"] } : {}),
      terminal: parsed["terminal"],
    };
  }

  async attachTerminal(
    terminal: string,
    expectedCoreId: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ readonly attached: boolean; readonly reason?: string }> {
    const check = await this.isAvailable(expectedCoreId, signal);
    if (!check.available) {
      return { attached: false, ...(check.reason ? { reason: check.reason } : {}) };
    }
    const bin = this.resolveBin();
    if (!bin) {
      return { attached: false, reason: "herdr-app executable was not found." };
    }
    const res = await this.runCli(
      bin,
      ["do", "terminal.keep", JSON.stringify({ terminal, place: "tab" })],
      signal,
    );
    if (res.exitCode !== 0) {
      return {
        attached: false,
        reason: res.stderr.trim() || res.stdout.trim() || "terminal.keep failed.",
      };
    }
    return { attached: true };
  }

  async focusAgent(
    terminal: string,
    expectedCoreId: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ readonly focused: boolean; readonly reason?: string }> {
    const check = await this.isAvailable(expectedCoreId, signal);
    if (!check.available) {
      return { focused: false, ...(check.reason ? { reason: check.reason } : {}) };
    }
    const bin = this.resolveBin();
    if (!bin) {
      return { focused: false, reason: "herdr-app executable was not found." };
    }
    const first = await this.runCli(
      bin,
      ["do", "pane.focus", JSON.stringify({ terminal })],
      signal,
    );
    if (first.exitCode === 0) {
      return { focused: true };
    }
    const keepRes = await this.runCli(
      bin,
      ["do", "terminal.keep", JSON.stringify({ terminal, place: "tab" })],
      signal,
    );
    if (keepRes.exitCode === 0) {
      const retry = await this.runCli(
        bin,
        ["do", "pane.focus", JSON.stringify({ terminal })],
        signal,
      );
      if (retry.exitCode === 0) {
        return { focused: true };
      }
    }
    return { focused: false, reason: first.stderr.trim() || first.stdout.trim() || "pane.focus failed." };
  }
}
