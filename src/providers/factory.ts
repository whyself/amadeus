import type { ModelProvider } from "../core/types.ts";
import { createAnthropicProvider } from "./anthropic.ts";
import { createOpenAiCompletionsProvider } from "./openai-completions.ts";
import { createOpenAiResponsesProvider } from "./openai-responses.ts";
import { withPreFirstChunkRetry } from "./retry.ts";
import type { ModelProviderConfig } from "./types.ts";

export function createModelProvider(config: ModelProviderConfig): ModelProvider {
  let raw: ModelProvider;
  switch (config.protocol) {
    case "anthropic-messages":
      raw = createAnthropicProvider(config);
      break;
    case "openai-completions":
      raw = createOpenAiCompletionsProvider(config);
      break;
    case "openai-responses":
      raw = createOpenAiResponsesProvider(config);
      break;
  }
  return withPreFirstChunkRetry(raw, config.retry, config.retryInternals);
}
