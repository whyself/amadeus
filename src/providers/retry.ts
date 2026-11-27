import type { LlmStreamChunk, ModelProvider, ModelStreamParams } from "../core/types.ts";
import { ProviderError } from "./types.ts";
import type { RetryInternals, RetryPolicy } from "./types.ts";

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 3,
  initialDelayMs: 300,
  maxDelayMs: 8_000,
  jitterRatio: 0.2,
};

function defaultCancellableSleep(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, delayMs);

    function onAbort(): void {
      clearTimeout(timer);
      resolve(false);
    }

    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function computeBackoffDelayMs(
  policy: RetryPolicy,
  attempt: number,
  retryAfterMs: number | undefined,
  random: () => number,
): number {
  if (retryAfterMs !== undefined && retryAfterMs >= 0) {
    return retryAfterMs;
  }
  const exponential = Math.min(policy.initialDelayMs * 2 ** attempt, policy.maxDelayMs);
  const jitter = 1 - policy.jitterRatio + 2 * policy.jitterRatio * random();
  return Math.max(0, Math.round(Math.min(exponential * jitter, policy.maxDelayMs)));
}

function isRetryableBeforeFirstChunk(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return false;
  if (error instanceof ProviderError) return error.retryable;
  if (error instanceof TypeError) return true;
  return false;
}

export function withPreFirstChunkRetry(
  inner: ModelProvider,
  policyOverride?: Partial<RetryPolicy>,
  internals?: RetryInternals,
): ModelProvider {
  const policy: RetryPolicy = {
    ...DEFAULT_RETRY_POLICY,
    ...policyOverride,
  };
  const sleep = internals?.sleep ?? defaultCancellableSleep;
  const random = internals?.random ?? Math.random;

  return {
    modelId: inner.modelId,
    ...(inner.protocol !== undefined ? { protocol: inner.protocol } : {}),
    ...(inner.endpointDigest !== undefined ? { endpointDigest: inner.endpointDigest } : {}),
    async *stream(params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
      let attempt = 0;

      while (true) {
        let emittedAnyChunk = false;
        try {
          for await (const chunk of inner.stream(params)) {
            emittedAnyChunk = true;
            yield chunk;
          }
          return;
        } catch (error) {
          if (
            emittedAnyChunk ||
            attempt >= policy.maxRetries ||
            !isRetryableBeforeFirstChunk(error, params.signal)
          ) {
            throw error;
          }

          const retryAfterMs = error instanceof ProviderError ? error.retryAfterMs : undefined;
          if (retryAfterMs !== undefined && retryAfterMs > policy.maxDelayMs) {
            throw error;
          }
          const delayMs = computeBackoffDelayMs(policy, attempt, retryAfterMs, random);
          attempt++;

          const completed = await sleep(delayMs, params.signal);
          if (!completed || params.signal.aborted) {
            throw params.signal.reason instanceof Error
              ? params.signal.reason
              : new DOMException("Aborted", "AbortError");
          }
        }
      }
    },
  };
}
