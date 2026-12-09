import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";

import { completeHalaChat } from "../ai/hala.ts";
import { stripJsonFences } from "../ai/json-text.ts";
import { HALA_FREE_SYSTEM, HALAXIS_SYSTEM_PROMPT } from "../ai/system-prompt.ts";
import { briefSchema } from "../ventures.ts";
import { isAiConfigured } from "../flags.ts";
import {
  CIXY_LLM_BENCH_MS,
  CIXY_LLM_DEFAULT_MODELS,
  CIXY_LLM_ENV_KEYS,
  CIXY_LLM_ORDER,
  CIXY_LLM_ROUTE_MAX_SECONDS,
  CIXY_LLM_TIMEOUT_MS,
  CixyLlmError,
  cixyComplete,
  cixyTranscriptIsSensitive,
  resetCixyLlmBench,
  type CixyLlmProvider,
} from "../ai/cixy-llm.ts";

const originalFetch = globalThis.fetch;
const originalNow = Date.now;
const originalInfo = console.info;
const USER_TEXT = "What is riba in general terms?";
const SECRET_KEY = "test-provider-key";

function clearLlmEnv(): void {
  for (const key of CIXY_LLM_ENV_KEYS) delete process.env[key];
  delete process.env.AI_PROVIDER;
  delete process.env.OPENAI_API_KEY;
  resetCixyLlmBench();
}

function enable(ids: readonly CixyLlmProvider[]): void {
  if (ids.includes("gemini")) process.env.GEMINI_API_KEY = SECRET_KEY;
  if (ids.includes("groq")) process.env.GROQ_API_KEY = SECRET_KEY;
  if (ids.includes("openrouter")) process.env.OPENROUTER_API_KEY = SECRET_KEY;
  if (ids.includes("cloudflare")) {
    process.env.CLOUDFLARE_AI_ACCOUNT_ID = "a".repeat(32);
    process.env.CLOUDFLARE_AI_API_TOKEN = SECRET_KEY;
  }
  if (ids.includes("anthropic")) process.env.ANTHROPIC_API_KEY = SECRET_KEY;
}

function providerOf(url: string): CixyLlmProvider | "unknown" {
  if (url.includes("generativelanguage.googleapis.com")) return "gemini";
  if (url.includes("api.groq.com")) return "groq";
  if (url.includes("openrouter.ai")) return "openrouter";
  if (url.includes("api.cloudflare.com")) return "cloudflare";
  if (url.includes("api.anthropic.com")) return "anthropic";
  return "unknown";
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function okFor(id: CixyLlmProvider, text: string): Response {
  if (id === "gemini") {
    return jsonResponse(200, {
      candidates: [{ content: { parts: [{ thought: true, text: "hidden" }, { text }] } }],
    });
  }
  if (id === "anthropic") {
    return jsonResponse(200, { content: [{ type: "text", text }] });
  }
  if (id === "cloudflare") {
    return jsonResponse(200, { success: true, result: { response: text } });
  }
  return jsonResponse(200, { choices: [{ message: { content: text } }] });
}

type Step = { status: number; body?: unknown } | { text: string } | "throw" | "timeout";

function scriptedFetch(steps: Partial<Record<CixyLlmProvider, Step[]>>): {
  urls: string[];
  inits: RequestInit[];
} {
  const urls: string[] = [];
  const inits: RequestInit[] = [];
  const cursor = new Map<string, number>();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    inits.push(init ?? {});
    const id = providerOf(url);
    if (id === "unknown") throw new Error("unexpected url");
    const list = steps[id] ?? [];
    const index = cursor.get(id) ?? 0;
    cursor.set(id, index + 1);
    const step = list[index] ?? list[list.length - 1];
    if (!step) throw new Error(`unscripted ${id}`);
    if (step === "throw") throw new TypeError("network down");
    if (step === "timeout") {
      const error = new Error("timed out");
      error.name = "TimeoutError";
      throw error;
    }
    if ("text" in step) return okFor(id, step.text);
    return jsonResponse(step.status, step.body ?? { error: "no" });
  }) as typeof fetch;
  return { urls, inits };
}

const ask = {
  system: "You are Hala.",
  systemFree: "You are Hala. Short rules.",
  messages: [{ role: "user" as const, content: USER_TEXT }],
  maxTokens: 256,
};

const logs: string[] = [];

beforeEach(() => {
  clearLlmEnv();
  logs.length = 0;
  console.info = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  console.info = originalInfo;
  clearLlmEnv();
});

describe("Hala text provider chain", () => {
  it("tries Cloudflare first, then Gemini, and stops at the first success", async () => {
    assert.deepEqual(CIXY_LLM_ORDER, ["cloudflare", "gemini", "openrouter", "groq", "anthropic"]);
    assert.equal(CIXY_LLM_TIMEOUT_MS.cloudflare, 15_000);
    assert.equal(CIXY_LLM_TIMEOUT_MS.gemini, 15_000);
    assert.equal(CIXY_LLM_DEFAULT_MODELS.gemini, "gemini-2.5-flash-lite");
    assert.equal(CIXY_LLM_DEFAULT_MODELS.anthropic, "claude-sonnet-4-5");
    assert.equal(CIXY_LLM_BENCH_MS, 60_000);
    const budget = CIXY_LLM_ORDER.reduce((sum, id) => sum + CIXY_LLM_TIMEOUT_MS[id], 0);
    assert.ok(budget <= CIXY_LLM_ROUTE_MAX_SECONDS * 1000);
    enable(CIXY_LLM_ORDER);
    const seen = scriptedFetch({
      cloudflare: [{ text: "from cloudflare" }],
      gemini: [{ text: "from gemini" }],
      openrouter: [{ text: "from openrouter" }],
      groq: [{ text: "from groq" }],
      anthropic: [{ text: "from anthropic" }],
    });

    const result = await cixyComplete(ask);
    assert.deepEqual(result, {
      text: "from cloudflare",
      provider: "cloudflare",
      model: CIXY_LLM_DEFAULT_MODELS.cloudflare,
    });
    assert.deepEqual(seen.urls.map(providerOf), ["cloudflare"]);
    assert.equal(seen.urls[0]?.includes(SECRET_KEY), false);
    const headers = new Headers(seen.inits[0]?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${SECRET_KEY}`);
    assert.ok(seen.inits[0]?.signal instanceof AbortSignal);
    const body = JSON.parse(String(seen.inits[0]?.body)) as {
      max_tokens: number;
      messages: Array<{ content: string }>;
    };
    assert.equal(body.messages[0]?.content, "You are Hala. Short rules.");
    assert.equal(body.max_tokens, 256);
  });

  it("skips providers whose env vars are missing, including Groq", async () => {
    process.env.GEMINI_API_KEY = "   ";
    process.env.GROQ_API_KEY = "";
    enable(["openrouter", "anthropic"]);
    const seen = scriptedFetch({
      openrouter: [{ status: 500 }],
      anthropic: [{ text: "from anthropic" }],
    });

    const result = await cixyComplete(ask);
    assert.equal(result.provider, "anthropic");
    assert.equal(result.model, CIXY_LLM_DEFAULT_MODELS.anthropic);
    assert.equal(result.text, "from anthropic");
    assert.deepEqual(seen.urls.map(providerOf), ["openrouter", "anthropic"]);
    assert.equal(isAiConfigured(), true);
  });

  it("falls through a low credit balance and a 429, and benches both for 60 seconds", async () => {
    enable(["cloudflare", "gemini", "openrouter"]);
    let now = 1_000_000;
    Date.now = () => now;
    const seen = scriptedFetch({
      cloudflare: [{ status: 429, body: { error: "rate limit" } }, { text: "from cloudflare" }],
      gemini: [
        {
          status: 400,
          body: { error: { message: "Your credit balance is too low to access the API." } },
        },
      ],
      openrouter: [{ text: "from openrouter" }],
    });

    const first = await cixyComplete(ask);
    assert.equal(first.provider, "openrouter");
    assert.equal(first.model, CIXY_LLM_DEFAULT_MODELS.openrouter);
    assert.deepEqual(seen.urls.map(providerOf), ["cloudflare", "gemini", "openrouter"]);

    seen.urls.length = 0;
    now = 1_000_000 + 30_000;
    const second = await cixyComplete(ask);
    assert.equal(second.provider, "openrouter");
    assert.deepEqual(seen.urls.map(providerOf), ["openrouter"]);

    seen.urls.length = 0;
    now = 1_000_000 + CIXY_LLM_BENCH_MS + 1;
    const third = await cixyComplete(ask);
    assert.equal(third.provider, "cloudflare");
    assert.equal(seen.urls.map(providerOf)[0], "cloudflare");
  });

  it("does not bench a timeout, and still tries when every provider is benched", async () => {
    enable(["cloudflare", "gemini"]);
    let now = 5_000;
    Date.now = () => now;
    const seen = scriptedFetch({
      cloudflare: ["timeout", { text: "from cloudflare" }],
      gemini: [{ text: "from gemini" }],
    });

    const first = await cixyComplete(ask);
    assert.equal(first.provider, "gemini");
    assert.equal(first.text, "from gemini");
    assert.deepEqual(seen.urls.map(providerOf), ["cloudflare", "gemini"]);

    seen.urls.length = 0;
    now = 5_000 + 1_000;
    const during = await cixyComplete(ask);
    assert.equal(during.provider, "cloudflare");
    assert.deepEqual(seen.urls.map(providerOf), ["cloudflare"]);

    clearLlmEnv();
    console.info = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    enable(["cloudflare", "gemini", "anthropic"]);
    now = 9_000;
    Date.now = () => now;
    const blocked = scriptedFetch({
      cloudflare: [
        { status: 429, body: { error: "rate limit" } },
        { text: "from cloudflare" },
      ],
      gemini: [{ status: 429, body: { error: "too many requests" } }],
      anthropic: [{ status: 400, body: { error: { message: "Your credit balance is too low" } } }],
    });
    await assert.rejects(cixyComplete(ask), (error: unknown) => error instanceof CixyLlmError);
    blocked.urls.length = 0;
    now = 9_000 + 1_000;
    const forced = await cixyComplete(ask);
    assert.equal(forced.provider, "cloudflare");
    assert.equal(blocked.urls.map(providerOf)[0], "cloudflare");
  });

  it("does not bench when the caller turns benching off", async () => {
    enable(["cloudflare", "gemini"]);
    const seen = scriptedFetch({
      cloudflare: [{ status: 429, body: { error: "rate limit" } }, { text: "from cloudflare" }],
      gemini: [{ text: "from gemini" }],
    });
    const first = await cixyComplete({ ...ask, benchFailures: false });
    assert.equal(first.provider, "gemini");
    seen.urls.length = 0;
    const second = await cixyComplete({ ...ask, benchFailures: false });
    assert.equal(second.provider, "cloudflare");
    assert.equal(seen.urls.map(providerOf)[0], "cloudflare");
  });

  it("sends wallet, bank, and trading account details only to Anthropic", async () => {
    enable(["gemini", "cloudflare", "openrouter", "anthropic"]);
    const seen = scriptedFetch({
      gemini: [{ text: "should not be used" }],
      cloudflare: [{ text: "should not be used" }],
      anthropic: [{ text: "from anthropic" }],
    });
    const messages = [{ role: "user" as const, content: "My wallet balance is 400 Ixis." }];
    assert.equal(cixyTranscriptIsSensitive(messages), true);
    assert.equal(
      cixyTranscriptIsSensitive([{ content: "My trading account number is 88392011." }]),
      true,
    );
    assert.equal(
      cixyTranscriptIsSensitive([{ content: "The card number is 4111111111111111." }]),
      true,
    );
    assert.equal(cixyTranscriptIsSensitive([{ content: "What does the stock checker cost?" }]), false);
    assert.equal(cixyTranscriptIsSensitive([{ content: "What is a trading account?" }]), false);
    assert.equal(cixyTranscriptIsSensitive([{ content: HALAXIS_SYSTEM_PROMPT }]), false);
    assert.equal(cixyTranscriptIsSensitive([{ content: HALA_FREE_SYSTEM }]), false);

    const result = await cixyComplete({
      ...ask,
      messages,
      sensitive: true,
      anthropicModel: "claude-sonnet-4-5",
    });
    assert.equal(result.provider, "anthropic");
    assert.equal(result.model, "claude-sonnet-4-5");
    assert.deepEqual(seen.urls.map(providerOf), ["anthropic"]);
    const body = JSON.parse(String(seen.inits[0]?.body)) as { model: string; system: string };
    assert.equal(body.model, "claude-sonnet-4-5");
    assert.equal(body.system, "You are Hala.");
  });

  it("does not fall through to a free provider when a sensitive Anthropic call fails", async () => {
    enable(["gemini", "anthropic"]);
    const seen = scriptedFetch({
      gemini: [{ text: "from gemini" }],
      anthropic: [{ status: 400, body: { error: { message: "Your credit balance is too low" } } }],
    });
    await assert.rejects(
      cixyComplete({ ...ask, sensitive: true }),
      (error: unknown) => {
        assert.ok(error instanceof CixyLlmError);
        assert.equal(error.billing, true);
        assert.match(error.message, /credit balance/);
        return true;
      },
    );
    assert.deepEqual(seen.urls.map(providerOf), ["anthropic"]);
  });

  it("logs the provider and omits keys and message text", async () => {
    enable(["cloudflare", "gemini"]);
    scriptedFetch({
      cloudflare: [{ status: 429, body: { error: USER_TEXT } }],
      gemini: [{ text: "from gemini" }],
    });
    await cixyComplete(ask);
    const joined = logs.join("\n");
    assert.match(joined, /hala_llm_answered/);
    assert.match(joined, /"provider":"gemini"/);
    assert.match(joined, /"provider":"cloudflare"/);
    assert.equal(joined.includes(SECRET_KEY), false);
    assert.equal(joined.includes(USER_TEXT), false);
    assert.equal(joined.includes("x-goog-api-key"), false);
  });
});

describe("Hala chat prompt and JSON", () => {
  it("gives free providers the short persona and Anthropic the full prompt", async () => {
    assert.ok(HALAXIS_SYSTEM_PROMPT.length > 3500);
    assert.ok(HALA_FREE_SYSTEM.length < HALAXIS_SYSTEM_PROMPT.length);
    assert.ok(HALA_FREE_SYSTEM.length < 2800);
    for (const phrase of [
      "Your name is Hala",
      "As-salamu alaykum",
      "not a scholar",
      "$50",
      "HALAXIS_PLANS_CHECKOUT",
      "ENABLE_PAYMENTS",
      "not an offer of securities",
      "/buy?product=halaxis",
      "/contact",
      "riba",
      "not a fatwa",
      "Apixis ID",
    ]) {
      assert.match(HALA_FREE_SYSTEM, new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }

    enable(["cloudflare", "anthropic"]);
    const seen = scriptedFetch({
      cloudflare: [{ status: 429, body: { error: "rate limit" } }],
      anthropic: [{ text: "from anthropic" }],
    });
    const result = await completeHalaChat([{ role: "user", content: "What is Halaxis?" }]);
    assert.equal(result.provider, "anthropic");
    assert.equal(result.text, "from anthropic");
    assert.deepEqual(seen.urls.map(providerOf), ["cloudflare", "anthropic"]);
    const cloudflareBody = JSON.parse(String(seen.inits[0]?.body)) as {
      messages: Array<{ content: string }>;
    };
    assert.equal(cloudflareBody.messages[0]?.content, HALA_FREE_SYSTEM);
    const anthropicBody = JSON.parse(String(seen.inits[1]?.body)) as { model: string; system: string };
    assert.equal(anthropicBody.model, "claude-sonnet-4-5");
    assert.equal(anthropicBody.system, HALAXIS_SYSTEM_PROMPT);
  });

  it("keeps a sensitive chat on Anthropic inside completeHalaChat", async () => {
    enable(["cloudflare", "anthropic"]);
    const seen = scriptedFetch({
      cloudflare: [{ text: "should not be used" }],
      anthropic: [{ text: "from anthropic" }],
    });
    const result = await completeHalaChat([
      { role: "user", content: "My brokerage account is 44129038." },
    ]);
    assert.equal(result.provider, "anthropic");
    assert.deepEqual(seen.urls.map(providerOf), ["anthropic"]);
  });

  it("gives the AI routes enough function time", () => {
    const chat = readFileSync(new URL("../../app/api/chat/route.ts", import.meta.url), "utf8");
    const health = readFileSync(new URL("../../app/api/health/route.ts", import.meta.url), "utf8");
    const tick = readFileSync(new URL("../../app/api/agents/tick/route.ts", import.meta.url), "utf8");
    const workspace = readFileSync(new URL("../../app/api/workspace/route.ts", import.meta.url), "utf8");
    assert.match(chat, /export const maxDuration = 60/);
    assert.match(health, /export const maxDuration = 60/);
    assert.match(tick, /export const maxDuration = 60/);
    assert.match(workspace, /export const maxDuration = 60/);
    assert.ok(60 >= CIXY_LLM_ROUTE_MAX_SECONDS);
  });

  it("strips code fences before validating the agent JSON brief", () => {
    const fenced = `Here is the brief:\n\`\`\`json\n${JSON.stringify({
      summary: "Live research is unavailable. This is a planning brief only for the next human review.",
      tasks: [{ title: "Confirm the site", details: "Ask the owner to confirm the location before any outreach." }],
    })}\n\`\`\``;
    const output = briefSchema.parse(JSON.parse(stripJsonFences(fenced)));
    assert.match(output.summary, /planning brief/);
    assert.equal(output.tasks.length, 1);
    assert.equal(stripJsonFences("```json\n{\"clips\":[]}\n```"), "{\"clips\":[]}");
  });

  it("lists the new provider env names in the example file", () => {
    const example = readFileSync(new URL("../../../.env.example", import.meta.url), "utf8");
    for (const name of [
      "CLOUDFLARE_AI_ACCOUNT_ID=",
      "CLOUDFLARE_AI_API_TOKEN=",
      "GEMINI_API_KEY=",
      "OPENROUTER_API_KEY=",
      "GROQ_API_KEY=",
      "ANTHROPIC_API_KEY=",
    ]) {
      assert.match(example, new RegExp(`^${name}$`, "m"));
    }
    assert.equal(example.includes(SECRET_KEY), false);
  });
});
