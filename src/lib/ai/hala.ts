import {
  cixyComplete,
  cixyLlmConfigured,
  cixyTranscriptIsSensitive,
  type CixyLlmMessage,
} from "./cixy-llm";
import { createAIProvider } from "./provider";
import { HALA_FREE_SYSTEM, HALAXIS_SYSTEM_PROMPT } from "./system-prompt";

export type HalaTextResult = {
  text: string;
  provider: string;
  model: string;
};

/**
 * Public Hala chat. The chain is used whenever any of its providers is
 * configured. Anthropic receives the full system prompt. Free providers
 * receive the shorter copy of the same rules. A transcript with wallet,
 * bank, card, or trading/account data is Anthropic only.
 * The OpenAI adapter remains only when the chain has no keys and
 * AI_PROVIDER=openai.
 */
export async function completeHalaChat(
  messages: readonly CixyLlmMessage[],
): Promise<HalaTextResult> {
  const sensitive = cixyTranscriptIsSensitive(messages);
  if (cixyLlmConfigured()) {
    return cixyComplete({
      system: HALAXIS_SYSTEM_PROMPT,
      systemFree: HALA_FREE_SYSTEM,
      messages,
      maxTokens: 800,
      sensitive,
    });
  }
  return legacyComplete({
    system: HALAXIS_SYSTEM_PROMPT,
    messages,
    maxTokens: 800,
  });
}

/** Venture-agent brief. Same chain. Sensitive venture text stays on Anthropic. */
export async function completeHalaBrief(input: {
  system: string;
  user: string;
  maxTokens: number;
}): Promise<HalaTextResult> {
  const messages: CixyLlmMessage[] = [{ role: "user", content: input.user }];
  if (cixyLlmConfigured()) {
    return cixyComplete({
      system: input.system,
      messages,
      maxTokens: input.maxTokens,
      sensitive: cixyTranscriptIsSensitive(messages),
    });
  }
  return legacyComplete({
    system: input.system,
    messages,
    maxTokens: input.maxTokens,
  });
}

/**
 * Liveness probe. Does not bench a provider, so a failed check cannot
 * silence the next chat turn.
 */
export async function probeHalaLlm(): Promise<{ ok: boolean; provider: string | null }> {
  if (!cixyLlmConfigured()) return { ok: false, provider: null };
  try {
    const result = await cixyComplete({
      system: "Reply with OK.",
      messages: [{ role: "user", content: "OK" }],
      maxTokens: 8,
      benchFailures: false,
    });
    return { ok: result.text.length > 0, provider: result.provider };
  } catch {
    return { ok: false, provider: null };
  }
}

async function legacyComplete(input: {
  system: string;
  messages: readonly CixyLlmMessage[];
  maxTokens: number;
}): Promise<HalaTextResult> {
  const provider = createAIProvider();
  const text = await provider.complete({
    system: input.system,
    messages: input.messages.map((message) => ({
      role: message.role,
      content: message.content,
    })),
    maxTokens: input.maxTokens,
  });
  return {
    text,
    provider: provider.name,
    model: process.env.AI_MODEL?.trim() || provider.name,
  };
}
