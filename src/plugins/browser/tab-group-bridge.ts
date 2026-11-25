import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserTabGroupColor, BrowserTabGroupConfig, BrowserTabGroupStatus } from "./types.ts";

export interface CdpSessionLike {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on?(event: string, listener: (payload: unknown) => void): void;
  off?(event: string, listener: (payload: unknown) => void): void;
  detach(): Promise<void>;
}

export interface CdpBrowserLike {
  newBrowserCDPSession(): Promise<CdpSessionLike>;
}

export const DEFAULT_TAB_GROUP_TITLE = "Amadeus";
export const DEFAULT_TAB_GROUP_COLOR: BrowserTabGroupColor = "purple";
const INNER_EVAL_TIMEOUT_MS = 3_000;

interface TargetInfoEntry {
  readonly targetId: string;
  readonly type: string;
  readonly url: string;
}

export interface TabGroupBridgeState {
  readonly status: BrowserTabGroupStatus;
  readonly title: string;
  readonly color: BrowserTabGroupColor;
  readonly extensionId: string | null;
  readonly reason?: string;
}

export function resolveBuiltinExtensionDir(overrideDir?: string): string {
  if (overrideDir && overrideDir.trim().length > 0) {
    return path.resolve(overrideDir.trim());
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "..", "..", "..", "assets", "browser-extension");
}

function readStringProp(obj: unknown, key: string): string | null {
  if (typeof obj !== "object" || obj === null) return null;
  const val: unknown = Reflect.get(obj, key);
  return typeof val === "string" ? val : null;
}

function readNumberProp(obj: unknown, key: string): number | null {
  if (typeof obj !== "object" || obj === null) return null;
  const val: unknown = Reflect.get(obj, key);
  return typeof val === "number" ? val : null;
}

function readTargets(raw: unknown): readonly TargetInfoEntry[] {
  if (typeof raw !== "object" || raw === null) return [];
  const list: unknown = Reflect.get(raw, "targetInfos");
  if (!Array.isArray(list)) return [];
  const out: TargetInfoEntry[] = [];
  for (const item of list) {
    const targetId = readStringProp(item, "targetId");
    const type = readStringProp(item, "type");
    const url = readStringProp(item, "url");
    if (targetId && type && url !== null) {
      out.push({ targetId, type, url });
    }
  }
  return out;
}

export class TabGroupBridge {
  private readonly enabled: boolean;
  private readonly title: string;
  private readonly color: BrowserTabGroupColor;
  private readonly extensionDir: string;

  private status: BrowserTabGroupStatus;
  private extensionId: string | null = null;
  private reason: string | undefined;
  private browserCdp: CdpSessionLike | null = null;
  private workerSessionId: string | null = null;
  private messageSeq = 0;
  private syncQueue: Promise<void> = Promise.resolve();
  private readonly pendingReplies = new Map<
    number,
    {
      readonly resolve: (value: unknown) => void;
      readonly reject: (error: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  private readonly handleTargetMessage = (payload: unknown): void => {
    const sessionId = readStringProp(payload, "sessionId");
    if (!sessionId || sessionId !== this.workerSessionId) return;
    const rawMessage = readStringProp(payload, "message");
    if (!rawMessage) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawMessage);
    } catch {
      return;
    }
    const id = readNumberProp(parsed, "id");
    if (id === null) return;
    const waiter = this.pendingReplies.get(id);
    if (!waiter) return;
    this.pendingReplies.delete(id);
    clearTimeout(waiter.timer);

    const errObj: unknown =
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "error") : undefined;
    if (errObj) {
      const errMsg = readStringProp(errObj, "message") ?? "CDP worker evaluation failed.";
      waiter.reject(new Error(errMsg));
      return;
    }

    const resultObj: unknown =
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "result") : undefined;
    const exceptionDetails: unknown =
      typeof resultObj === "object" && resultObj !== null
        ? Reflect.get(resultObj, "exceptionDetails")
        : undefined;
    if (exceptionDetails) {
      const text = readStringProp(exceptionDetails, "text") ?? "Tab group bridge script exception.";
      waiter.reject(new Error(text));
      return;
    }

    const innerResult: unknown =
      typeof resultObj === "object" && resultObj !== null
        ? Reflect.get(resultObj, "result")
        : undefined;
    const value: unknown =
      typeof innerResult === "object" && innerResult !== null
        ? Reflect.get(innerResult, "value")
        : undefined;
    waiter.resolve(value);
  };

  private readonly handleTargetDetached = (payload: unknown): void => {
    const sessionId = readStringProp(payload, "sessionId");
    if (sessionId && sessionId === this.workerSessionId) {
      this.workerSessionId = null;
      if (this.enabled && this.status === "active") {
        this.status = "degraded";
        this.reason = "Tab group extension worker session detached.";
      }
      this.rejectAllPending("Tab group extension worker session detached.");
    }
  };

  constructor(config?: BrowserTabGroupConfig) {
    this.enabled = config?.enabled !== false;
    this.title =
      config?.title && config.title.trim().length > 0
        ? config.title.trim()
        : DEFAULT_TAB_GROUP_TITLE;
    this.color = config?.color ?? DEFAULT_TAB_GROUP_COLOR;
    this.extensionDir = resolveBuiltinExtensionDir(config?.extensionDir);
    this.status = this.enabled ? "degraded" : "disabled";
  }

  private rejectAllPending(message: string): void {
    for (const [id, waiter] of [...this.pendingReplies.entries()]) {
      this.pendingReplies.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
  }

  private async detachWorkerSession(cdp: CdpSessionLike): Promise<void> {
    const oldSessionId = this.workerSessionId;
    this.workerSessionId = null;
    this.rejectAllPending("Tab group extension worker session reset.");
    if (!oldSessionId) return;
    try {
      await cdp.send("Target.detachFromTarget", { sessionId: oldSessionId });
    } catch {
      void 0;
    }
  }

  getState(): TabGroupBridgeState {
    return {
      status: this.status,
      title: this.title,
      color: this.color,
      extensionId: this.extensionId,
      ...(this.reason !== undefined ? { reason: this.reason } : {}),
    };
  }

  async attach(browser: CdpBrowserLike): Promise<TabGroupBridgeState> {
    if (!this.enabled) {
      this.status = "disabled";
      this.reason = undefined;
      return this.getState();
    }

    if (!existsSync(path.join(this.extensionDir, "manifest.json"))) {
      this.status = "degraded";
      this.reason = `Tab group extension manifest not found at "${this.extensionDir}".`;
      return this.getState();
    }

    try {
      const cdp = await browser.newBrowserCDPSession();
      if (typeof cdp.on !== "function") {
        await cdp.detach().catch(() => undefined);
        this.status = "degraded";
        this.reason = "CDP session does not support event listeners required for worker replies.";
        return this.getState();
      }
      this.browserCdp = cdp;
      cdp.on("Target.receivedMessageFromTarget", this.handleTargetMessage);
      cdp.on("Target.detachedFromTarget", this.handleTargetDetached);

      const loaded = await cdp.send("Extensions.loadUnpacked", {
        path: this.extensionDir,
      });
      const extensionId = readStringProp(loaded, "id") ?? readStringProp(loaded, "extensionId");
      if (!extensionId) {
        this.status = "degraded";
        this.reason = "CDP Extensions.loadUnpacked did not return an extension id.";
        return this.getState();
      }
      this.extensionId = extensionId;

      const attached = await this.ensureWorkerSession(cdp, extensionId);
      if (!attached) {
        this.status = "degraded";
        this.reason = "Tab group extension service worker target was not ready.";
        return this.getState();
      }

      const probeValue = await this.evaluateInWorker(
        cdp,
        'globalThis.__amadeusTabGroupBridge ? globalThis.__amadeusTabGroupBridge.getGroupState() : { ok: false, error: "bridge_missing" }',
      );
      const probeOk =
        typeof probeValue === "object" && probeValue !== null && Reflect.get(probeValue, "ok") === true;
      if (!probeOk) {
        this.status = "degraded";
        this.reason =
          readStringProp(probeValue, "error") ?? "Tab group extension worker health probe failed.";
        return this.getState();
      }

      this.status = "active";
      this.reason = undefined;
      return this.getState();
    } catch (error) {
      this.status = "degraded";
      this.reason = error instanceof Error ? error.message : String(error);
      return this.getState();
    }
  }

  private async ensureWorkerSession(cdp: CdpSessionLike, extensionId: string): Promise<boolean> {
    if (this.workerSessionId) return true;
    const prefix = `chrome-extension://${extensionId}/`;
    const deadline = Date.now() + 2_500;

    while (Date.now() < deadline) {
      const targetsRaw = await cdp.send("Target.getTargets");
      const targets = readTargets(targetsRaw);
      const worker = targets.find(
        (t) =>
          (t.type === "service_worker" || t.type === "background_page") &&
          t.url.startsWith(prefix),
      );
      if (worker) {
        const attached = await cdp.send("Target.attachToTarget", {
          targetId: worker.targetId,
          flatten: false,
        });
        const sessionId = readStringProp(attached, "sessionId");
        if (sessionId) {
          this.workerSessionId = sessionId;
          return true;
        }
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 120));
    }
    return false;
  }

  private async evaluateInWorker(cdp: CdpSessionLike, expression: string): Promise<unknown> {
    if (!this.workerSessionId) {
      throw new Error("Tab group extension worker session is not attached.");
    }
    if (typeof cdp.on !== "function") {
      throw new Error("CDP session does not support event listeners required for worker replies.");
    }
    const id = ++this.messageSeq;

    const replyPromise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingReplies.delete(id);
        reject(
          new Error(`Timed out waiting for tab group bridge reply (${INNER_EVAL_TIMEOUT_MS}ms).`),
        );
      }, INNER_EVAL_TIMEOUT_MS);
      this.pendingReplies.set(id, { resolve, reject, timer });
    });

    try {
      await cdp.send("Target.sendMessageToTarget", {
        sessionId: this.workerSessionId,
        message: JSON.stringify({
          id,
          method: "Runtime.evaluate",
          params: {
            expression,
            awaitPromise: true,
            returnByValue: true,
          },
        }),
      });
    } catch (error) {
      const waiter = this.pendingReplies.get(id);
      if (waiter) {
        this.pendingReplies.delete(id);
        clearTimeout(waiter.timer);
      }
      throw error;
    }

    return replyPromise;
  }

  syncTabs(): Promise<void> {
    const task = this.syncQueue.then(() => this.syncTabsInternal());
    this.syncQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async syncTabsInternal(): Promise<void> {
    if (!this.enabled || !this.browserCdp || !this.extensionId) {
      return;
    }
    if (this.status === "disabled") {
      return;
    }

    const cdp = this.browserCdp;
    const payload = JSON.stringify({
      title: this.title,
      color: this.color,
    });
    const expression = `globalThis.__amadeusTabGroupBridge ? globalThis.__amadeusTabGroupBridge.syncManagedTabs(${payload}) : { ok: false, error: "bridge_missing" }`;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ready = await this.ensureWorkerSession(cdp, this.extensionId);
        if (!ready) {
          throw new Error("Tab group extension service worker could not be attached.");
        }
        const value = await this.evaluateInWorker(cdp, expression);
        const ok =
          typeof value === "object" && value !== null && Reflect.get(value, "ok") === true;
        if (!ok) {
          const errDetail = readStringProp(value, "error") ?? "Tab group sync returned ok=false.";
          throw new Error(errDetail);
        }
        this.status = "active";
        this.reason = undefined;
        return;
      } catch (error) {
        await this.detachWorkerSession(cdp);
        if (attempt === 1) {
          this.status = "degraded";
          this.reason = error instanceof Error ? error.message : String(error);
        }
      }
    }
  }

  async detach(): Promise<void> {
    const cdp = this.browserCdp;
    this.browserCdp = null;
    if (cdp) {
      await this.detachWorkerSession(cdp);
      cdp.off?.("Target.receivedMessageFromTarget", this.handleTargetMessage);
      cdp.off?.("Target.detachedFromTarget", this.handleTargetDetached);
      try {
        await cdp.detach();
      } catch {
        void 0;
      }
    } else {
      this.rejectAllPending("Tab group bridge detached.");
      this.workerSessionId = null;
    }
    if (this.enabled) {
      this.status = "degraded";
      this.extensionId = null;
      this.reason = undefined;
    }
  }
}
