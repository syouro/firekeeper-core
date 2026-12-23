import { createHash } from "node:crypto";
import { ModelRequestError } from "../model-error.js";
import type { ModelSignatures } from "../types.js";
import type { ChatCompletionChunk } from "openai/resources/chat/completions";

/** Reasoning effort accepted by the Gemini Vertex adapter. */
export type GeminiReasoningEffort = "minimal" | "low" | "medium" | "high" | "max";

const safetyCategories = [
  "HARM_CATEGORY_HATE_SPEECH", "HARM_CATEGORY_DANGEROUS_CONTENT", "HARM_CATEGORY_HARASSMENT",
  "HARM_CATEGORY_SEXUALLY_EXPLICIT",
] as const;
const safetyThresholds = [
  "OFF", "BLOCK_NONE", "BLOCK_ONLY_HIGH", "BLOCK_MEDIUM_AND_ABOVE", "BLOCK_LOW_AND_ABOVE",
] as const;

/** Supported Gemini safety category. */
export type GeminiSafetyCategory = typeof safetyCategories[number];
/** Supported threshold for a Gemini safety category. */
export type GeminiSafetyThreshold = typeof safetyThresholds[number];
type Safety = Partial<Record<GeminiSafetyCategory, GeminiSafetyThreshold>>;

/** Explicit Google API key header, reasoning effort and optional safety settings. */
export interface GeminiVertexOptions {
  apiKeyHeader: "x-goog-api-key";
  reasoningEffort?: GeminiReasoningEffort;
  safety?: Safety;
}

interface GeminiVertexSettings {
  baseURL: string;
  scope: string;
  extras: Record<string, unknown>;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function geminiReasoningEffort(value: unknown): GeminiReasoningEffort | undefined {
  if (value === undefined) return undefined;
  if (value !== "minimal" && value !== "low" && value !== "medium" && value !== "high" && value !== "max") {
    throw new TypeError("geminiVertex.reasoningEffort must be minimal, low, medium, high or max");
  }
  return value;
}

function geminiSafety(value: unknown): Safety | undefined {
  if (value === undefined) return undefined;
  if (!record(value)) throw new TypeError("geminiVertex.safety must be an object mapping categories to thresholds");
  const settings: Safety = {};
  for (const [key, input] of Object.entries(value)) {
    const category = safetyCategories.find(item => item === key);
    const threshold = safetyThresholds.find(item => item === input);
    if (category === undefined || threshold === undefined) {
      throw new TypeError("geminiVertex.safety contains an unsupported category or threshold");
    }
    settings[category] = threshold;
  }
  return settings;
}

/** Validate an untyped Gemini Vertex configuration or throw. */
export function parseGeminiVertexOptions(config: unknown): GeminiVertexOptions {
  if (!record(config) || config.apiKeyHeader !== "x-goog-api-key"
    || Object.keys(config).some(key => !["apiKeyHeader", "reasoningEffort", "safety"].includes(key))) {
    throw new TypeError("geminiVertex must specify the x-goog-api-key header");
  }
  return {
    apiKeyHeader: "x-goog-api-key", reasoningEffort: geminiReasoningEffort(config.reasoningEffort),
    safety: geminiSafety(config.safety),
  };
}

/** Validate the HTTPS endpoint and Google model name and derive a signature scope. */
export function geminiVertexIdentity(
  baseURL: string | undefined, model: string,
): Pick<GeminiVertexSettings, "baseURL" | "scope"> {
  const endpoint = URL.parse(baseURL ?? "");
  if (!endpoint || endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search
    || endpoint.hash || !/\/endpoints\/openapi\/?$/.test(endpoint.pathname)) {
    throw new TypeError("geminiVertex.baseURL must be an HTTPS URL ending in /endpoints/openapi");
  }
  if (typeof model !== "string" || !model.startsWith("google/") || !model.slice("google/".length).trim()) {
    throw new TypeError("Gemini Vertex model names must start with google/");
  }
  const normalized = endpoint.href.replace(/\/$/, "");
  const scope = createHash("sha256").update(JSON.stringify([normalized, model])).digest("hex");
  return { baseURL: normalized, scope };
}

export function geminiVertexSettings(
  config: GeminiVertexOptions, baseURL: string | undefined, model: string, apiKey: string,
): GeminiVertexSettings {
  const { reasoningEffort, safety } = parseGeminiVertexOptions(config);
  const identity = geminiVertexIdentity(baseURL, model);
  if (typeof apiKey !== "string" || !apiKey.trim() || /[\r\n]/.test(apiKey)) {
    throw new TypeError("Gemini Vertex requires a valid API key");
  }
  const safetySettings = Object.entries(safety ?? {}).map(([category, threshold]) => ({ category, threshold }));
  // Vertex 接受 max 与根层 google 扩展，这两项不属于 OpenAI SDK 的声明。
  const extras = {
    ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
    ...(safetySettings.length ? { google: { safety_settings: safetySettings } } : {}),
  };
  return { ...identity, extras };
}

type Delta = ChatCompletionChunk.Choice.Delta;
type CallDelta = NonNullable<Delta["tool_calls"]>[number];

interface GeminiCall {
  index: number;
  id: string;
  name: string;
  args: string;
  signature?: string;
}

function invalidResponse(): ModelRequestError {
  return new ModelRequestError("Gemini Vertex returned an incomplete tool call or signature", { kind: "response" });
}

function mergeSignature(previous: string | undefined, delta: unknown): string | undefined {
  const extra = record(delta) ? delta.extra_content : undefined;
  const google = record(extra) ? extra.google : undefined;
  const signature = record(google) ? google.thought_signature : undefined;
  if (signature === undefined || signature === null) return previous;
  if (typeof signature !== "string" || !signature || (previous !== undefined && signature !== previous)) {
    throw invalidResponse();
  }
  return signature;
}

export class GeminiVertexStream {
  private readonly calls: GeminiCall[] = [];
  private textSignature?: string;

  accumulate(delta: Delta): boolean {
    this.textSignature = mergeSignature(this.textSignature, delta);
    let progressed = false;
    for (const part of delta.tool_calls ?? []) {
      const current = this.callFor(part);
      if ((part.id && part.id !== current.id)
        || (part.function?.name && part.function.name !== current.name) || part.function?.arguments) {
        progressed = true;
      }
      current.index = part.index;
      if (part.id) current.id = part.id;
      if (part.function?.name) current.name = part.function.name;
      if (part.function?.arguments) current.args += part.function.arguments;
      current.signature = mergeSignature(current.signature, part);
    }
    return progressed;
  }

  private callFor(part: CallDelta): GeminiCall {
    if (!Number.isSafeInteger(part.index) || part.index < 0) throw invalidResponse();
    // Google 的流式参数样例中，同一 ID 的首个分片与后续分片索引可不同。
    if (part.id) {
      const known = this.calls.find(call => call.id === part.id);
      if (known) return known;
    }
    const candidates = this.calls.filter(call => call.index === part.index && (!part.id || !call.id));
    if (candidates.length > 1) throw invalidResponse();
    if (candidates[0]) return candidates[0];
    const created = { index: part.index, id: "", name: "", args: "" };
    this.calls.push(created);
    return created;
  }

  complete(scope: string): { calls: GeminiCall[]; signatures?: ModelSignatures } {
    const calls = [...this.calls].sort((a, b) => a.index - b.index);
    if (calls.some(call => !call.id || !call.name)
      || new Set(calls.map(call => call.index)).size !== calls.length) throw invalidResponse();
    const toolCalls = calls.flatMap(call => call.signature === undefined ? [] : [{
      id: call.id, value: call.signature, argumentsJson: call.args || "{}",
    }]);
    if (!this.textSignature && !toolCalls.length) return { calls };
    return { calls, signatures: { scope, ...(this.textSignature ? { text: this.textSignature } : {}),
      ...(toolCalls.length ? { toolCalls } : {}) } };
  }
}

export function geminiOutputTokens(usage: NonNullable<ChatCompletionChunk["usage"]>): number {
  const { completion_tokens, prompt_tokens, total_tokens } = usage;
  const reasoning = usage.completion_tokens_details?.reasoning_tokens;
  if (reasoning === undefined || !Number.isSafeInteger(reasoning) || reasoning <= 0) return completion_tokens;
  return total_tokens === prompt_tokens + completion_tokens ? completion_tokens : completion_tokens + reasoning;
}
