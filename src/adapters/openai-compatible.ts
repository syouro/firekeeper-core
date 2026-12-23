import { validateHeaderName, validateHeaderValue } from "node:http";
import OpenAI from "openai";
import { ModelRequestError } from "../model-error.js";
import { validToolName } from "../tool-name.js";
import { openAIError } from "./openai-errors.js";
import { ModelProgressTimeout, progressTimeoutMs, type ModelRequestTiming } from "./model-progress-timeout.js";
import { ResponseDiagnostics } from "./response-diagnostics.js";
import {
  GeminiVertexStream, geminiOutputTokens, geminiVertexSettings, type GeminiVertexOptions,
} from "./gemini-vertex.js";
import type { ChatCompletionChunk, ChatCompletionCreateParamsStreaming, ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type {
  Message, ModelChunk, ModelPort, ToolCall, ToolSpec, MessageContent, ModelCapabilities, ModelDiagnostic, ModelUsage,
} from "../types.js";

export type {
  GeminiReasoningEffort, GeminiSafetyCategory, GeminiSafetyThreshold, GeminiVertexOptions,
} from "./gemini-vertex.js";
export { geminiVertexIdentity, parseGeminiVertexOptions } from "./gemini-vertex.js";

// 来源：Hearth providers/openai-compat.ts 的显式转换与分片累积，去掉宿主配置与日志依赖。
type UserContent = Extract<ChatCompletionMessageParam, { role: "user" }>["content"];

// tool 与 assistant 只收文字；图片由核投影成 user 消息里的块之后才到这里。
function textContent(content: MessageContent): string {
  return typeof content === "string" ? content : content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n\n");
}

function userContent(content: MessageContent): UserContent {
  if (typeof content === "string") return content;
  return content.flatMap((part): Exclude<UserContent, string> => part.type === "text" ? [{ type: "text", text: part.text }]
    : part.data === undefined ? [] : [{ type: "image_url", image_url: { url: `data:${part.mediaType};base64,${part.data}` } }]);
}

function extraContent(signature?: string): { extra_content?: { google: { thought_signature: string } } } {
  return signature === undefined ? {} : { extra_content: { google: { thought_signature: signature } } };
}

/** Convert projected messages to Chat Completions input, optionally replaying scoped metadata. */
export function toOpenAIMessages(
  messages: Message[], system?: string, includeReasoning = false, signatureScope?: string,
): ChatCompletionMessageParam[] {
  const result: ChatCompletionMessageParam[] = [];
  if (system) result.push({ role: "system", content: system });
  for (const message of messages) {
    if (message.role === "tool") {
      if (!message.toolCallId) throw new Error("Tool result is missing toolCallId");
      result.push({ role: "tool", content: textContent(message.content) || "(no output)", tool_call_id: message.toolCallId });
    } else if (message.role === "assistant") {
      const gemini = signatureScope !== undefined;
      const signatures = gemini && message.modelSignatures?.scope === signatureScope
        ? message.modelSignatures : undefined;
      const calls = message.toolCalls?.map(call => {
        const signed = signatures?.toolCalls?.find(item => item.id === call.id);
        return {
          id: call.id, type: "function" as const,
          function: { name: call.name, arguments: signed?.argumentsJson ?? JSON.stringify(call.args) },
          ...extraContent(signed?.value),
        };
      });
      const defaultText = gemini ? " " : message.reasoningContent || " ";
      const fallback = calls?.length ? "" : defaultText;
      const output: ChatCompletionMessageParam & { reasoning_content?: string } = {
        role: "assistant",
        content: textContent(message.content) || fallback,
        ...(calls?.length ? { tool_calls: calls } : {}),
        ...extraContent(signatures?.text),
      };
      // DeepSeek 官方（api-docs.deepseek.com/zh-cn/guides/thinking_mode）：带工具时历史 reasoning_content 必须完整回传，
      // 缺失会 400；只有明确配置的兼容端点才裁剪旧思考。
      if (!gemini && includeReasoning && message.reasoningContent) output.reasoning_content = message.reasoningContent;
      result.push(output);
    } else {
      result.push({ role: "user", content: userContent(message.content) });
    }
  }
  return result;
}

/** Render tool schemas for Chat Completions, omitting the list when empty. */
export function toOpenAITools(tools?: ToolSpec[]) {
  for (const tool of tools ?? []) {
    if (!validToolName(tool.name) || tool.name.length > 64) {
      throw new ModelRequestError(`Invalid OpenAI tool name: ${String(tool.name)} (expected 1–64 letters, digits, underscores or hyphens)`, { kind: "request" });
    }
  }
  return tools?.length ? tools.map(tool => ({
    type: "function" as const,
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  })) : undefined;
}

/** Accumulate streamed name and argument fragments by tool call index. */
export function accumulateToolCallDeltas(
  accumulator: Map<number, { id: string; name: string; args: string }>,
  deltas: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }>,
): void {
  for (const delta of deltas) {
    const current = accumulator.get(delta.index) ?? { id: "", name: "", args: "" };
    if (delta.id) current.id = delta.id;
    if (delta.function?.name) current.name = delta.function.name;
    if (delta.function?.arguments) current.args += delta.function.arguments;
    accumulator.set(delta.index, current);
  }
}

// 非法参数不废掉整轮：args 置空以便历史能原样回传上游，原文和错误留给核交回模型。
/** Parse a completed call and retain malformed JSON for a correction receipt. */
export function parseToolCall(partial: { id: string; name: string; args: string }): ToolCall {
  try {
    return { id: partial.id, name: partial.name, args: JSON.parse(partial.args || "{}") as unknown };
  } catch (error) {
    return { id: partial.id, name: partial.name, args: {}, invalidArgs: { raw: partial.args, error: error instanceof Error ? error.message : String(error) } };
  }
}

/** Endpoint, transport and capability settings for Chat Completions adapters. */
export interface OpenAICompatibleOptions {
  /** Remove reasoning from prior turns before conversion. */
  stripPriorTurnReasoning?: boolean;
  /** Send tool_choice set to none on requests without tools. */
  toolChoiceNone?: boolean;
  /** Discard unexpected calls on requests without tools. */
  ignoreUnexpectedToolCalls?: boolean;
  apiKey: string;
  model: string;
  baseURL?: string;
  /** Extra headers for every request. Authentication headers are reserved. */
  defaultHeaders?: Readonly<Record<string, string>>;
  /** Request timeout in milliseconds. Defaults to 60000. */
  timeoutMs?: number;
  /** Maximum wait in milliseconds for initial model progress. */
  firstProgressTimeoutMs?: number;
  /** Maximum wait in milliseconds between progress updates or for stream completion. */
  idleTimeoutMs?: number;
  onRequestTiming?(timing: Readonly<ModelRequestTiming>): void | Promise<void>;
  /** Enable the Gemini Vertex dialect for a compatible Google endpoint. */
  geminiVertex?: GeminiVertexOptions;
  /** Declare image support explicitly. Defaults to false. Use agent.models.probeVision to test it. */
  vision?: boolean;
  /** Restrict credential forwarding to the configured endpoint and classify upstream errors. */
  protectCredentials?: true;
}

function checkedHeaders(input: OpenAICompatibleOptions["defaultHeaders"]): Headers {
  const headers = new Headers();
  if (input === undefined) return headers;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("defaultHeaders must be an object mapping header names to values");
  }
  for (const [name, value] of Object.entries(input)) {
    if (["authorization", "x-goog-api-key"].includes(name.toLowerCase())) {
      throw new TypeError(`defaultHeaders cannot override authentication header ${name}`);
    }
    if (typeof value !== "string") throw new TypeError("defaultHeaders values must be strings");
    try {
      validateHeaderName(name);
      validateHeaderValue(name, value);
      headers.set(name, value);
    } catch {
      // 底层异常可能包含原始请求头值。
      throw new TypeError("defaultHeaders contains an invalid header name or value");
    }
  }
  return headers;
}

interface ReasoningDelta {
  reasoning_content?: string;
  reasoning?: string;
}

function withoutPriorReasoning(messages: Message[]): Message[] {
  let boundary = -1;
  messages.forEach((message, index) => {
    if (message.role === "user") boundary = index;
  });
  return messages.map((message, index) => {
    if (index >= boundary || message.role !== "assistant") return message;
    const { reasoningContent, ...rest } = message;
    return rest;
  });
}

function usageOf(
  raw: NonNullable<ChatCompletionChunk["usage"]> & { prompt_cache_hit_tokens?: number },
  vertex: boolean,
): ModelUsage | undefined {
  const inputTokens = raw.prompt_tokens;
  const outputTokens = vertex ? geminiOutputTokens(raw) : raw.completion_tokens;
  if (!Number.isSafeInteger(inputTokens) || inputTokens < 0
    || !Number.isSafeInteger(outputTokens) || outputTokens < 0) return;
  const cached = raw.prompt_cache_hit_tokens ?? raw.prompt_tokens_details?.cached_tokens;
  return {
    inputTokens, outputTokens,
    ...(cached !== undefined && Number.isSafeInteger(cached) && cached >= 0 ? { cacheHitTokens: cached } : {}),
  };
}

/** Streaming Chat Completions adapter. Does not replay reasoning_content. */
export class OpenAICompatibleModel implements ModelPort {
  protected readonly client: OpenAI;
  private readonly transport = globalThis.fetch;
  private readonly firstProgressMs: number;
  private readonly idleMs: number;
  private readonly vertex?: ReturnType<typeof geminiVertexSettings>;
  private readonly headerValues: readonly string[];
  private readonly protectTransport: boolean;
  readonly capabilities: Readonly<ModelCapabilities>;

  constructor(protected readonly options: OpenAICompatibleOptions) {
    for (const key of ["stripPriorTurnReasoning", "toolChoiceNone", "ignoreUnexpectedToolCalls"] as const) {
      if (options[key] !== undefined && typeof options[key] !== "boolean") throw new TypeError(`${key} must be a boolean`);
    }
    if (options.vision !== undefined && typeof options.vision !== "boolean") throw new TypeError("vision must be a boolean");
    this.capabilities = Object.freeze({ vision: options.vision === true });
    this.firstProgressMs = progressTimeoutMs(options.firstProgressTimeoutMs, "firstProgressTimeoutMs");
    this.idleMs = progressTimeoutMs(options.idleTimeoutMs, "idleTimeoutMs");
    if (options.geminiVertex !== undefined) {
      this.vertex = geminiVertexSettings(options.geminiVertex, options.baseURL, options.model, options.apiKey);
    }
    const defaultHeaders = checkedHeaders(options.defaultHeaders);
    this.headerValues = [...defaultHeaders.values()];
    this.protectTransport = Boolean(this.vertex || options.protectCredentials || this.headerValues.length);
    const redirect = options.protectCredentials ? "manual" : "error";
    this.client = new OpenAI({
      apiKey: this.vertex ? "vertex-api-key" : options.apiKey,
      baseURL: this.vertex?.baseURL ?? options.baseURL,
      timeout: options.timeoutMs ?? 60_000, maxRetries: 0,
      defaultHeaders: this.vertex ? { ...Object.fromEntries(defaultHeaders), "x-goog-api-key": options.apiKey } : defaultHeaders,
      // 自定义头也可能带凭据，不能写进 SDK 日志或转发到跳转地址。
      ...(this.protectTransport ? { fetchOptions: { redirect }, logLevel: "off" } : {}),
    });
  }

  protected extras(): Record<string, unknown> { return {}; }
  protected carryReasoning(): boolean { return false; }
  protected diagnosticProvider(): NonNullable<ModelDiagnostic["provider"]> {
    return this.vertex ? "gemini" : "openai-compatible";
  }

  async *stream(request: Parameters<ModelPort["stream"]>[0]): AsyncIterable<ModelChunk> {
    // 短头值（如版本号 "1"）会误遮状态码和请求 ID。API 密钥始终参与脱敏。
    const capture = new ResponseDiagnostics(this.diagnosticProvider(), this.options.model,
      [this.options.apiKey, ...this.headerValues.filter(value => value.length >= 8)]);
    try { yield* this.request(request, capture); }
    catch (error) {
      const failure = openAIError(error);
      const details = capture.failure(error, failure.details, request);
      if (!this.protectTransport || error instanceof ModelRequestError) {
        if (this.headerValues.length) {
          throw new ModelRequestError(capture.redact(failure.message) ?? "Model request failed", details);
        }
        throw new ModelRequestError(failure.message, details, { cause: failure.cause });
      }
      const { kind, status, retryAfterMs, diagnostic } = details;
      // SDK 的 message、code 和 cause 都可能回显请求头，服务商字段只走脱敏诊断口。
      const provider = this.vertex ? "Gemini Vertex" : "Model endpoint";
      throw new ModelRequestError(`${provider} request failed (${failure.details.status ?? kind})`,
        { kind, status, retryAfterMs, diagnostic });
    }
  }

  private async *request(request: Parameters<ModelPort["stream"]>[0],
    capture: ResponseDiagnostics): AsyncIterable<ModelChunk> {
    const observer = request.transportObserver;
    try { observer?.preparing(); } catch { /* 本地观察故障不改变发送。 */ }
    const client = observer ? this.client.withOptions({ fetch: async (url, init) => {
      try { observer.submit(typeof init?.body === "string" ? init.body : undefined, this.options.apiKey); }
      catch { /* 原请求仍须使用相同的信号和参数发送。 */ }
      const response = await this.transport(url, init);
      try { observer.response(); } catch { /* 网络响应继续交给 SDK。 */ }
      return response;
    } }) : this.client;
    const tools = toOpenAITools(request.tools);
    const vertex = this.vertex;
    const messages = this.options.stripPriorTurnReasoning ? withoutPriorReasoning(request.messages) : request.messages;
    const textOnly = !tools && this.options.ignoreUnexpectedToolCalls === true;
    const params: ChatCompletionCreateParamsStreaming = {
      model: this.options.model,
      messages: toOpenAIMessages(
        messages, request.system, !vertex && this.carryReasoning() && Boolean(tools), vertex?.scope,
      ),
      ...(tools ? { tools } : {}),
      ...(!tools && this.options.toolChoiceNone ? { tool_choice: "none" as const } : {}),
      ...(vertex?.extras ?? this.extras()),
      stream: true,
      stream_options: { include_usage: true },
    };
    const accumulator = new Map<number, { id: string; name: string; args: string }>();
    const vertexStream = vertex ? new GeminiVertexStream() : undefined;
    let model = this.options.model;
    let usage: ModelUsage | undefined;
    const pending: ModelChunk[] = [];
    let finishReason: string | null = null;
    let hasText = false;
    let hasToolProgress = false;
    const progress = new ModelProgressTimeout(this.firstProgressMs, this.idleMs, request.signal,
      this.options.onRequestTiming);
    try {
      const { data: stream, response } = await client.chat.completions
        .create(params, { signal: progress.controller.signal }).withResponse();
      capture.response(response);
      for await (const chunk of stream) {
        progress.check();
        if (chunk.model && !hasText) {
          try { observer?.model(chunk.model); } catch { /* 供应商回告的模型名仅用于观察。 */ }
        }
        model = chunk.model || model;
        if (chunk.usage) {
          const reported = usageOf(chunk.usage, Boolean(vertex));
          if (reported) {
            usage = reported;
            try { request.reportUsage?.({ ...reported }, model); }
            catch { /* 用量观察失败不影响模型响应。 */ }
          }
        }
        const choice = vertex ? chunk.choices?.[0] : chunk.choices[0];
        capture.frame(chunk, choice);
        if (!choice) continue;
        finishReason = choice.finish_reason ?? finishReason;
        const raw = choice.delta ?? {};
        // 在签名与参数校验前去掉禁用的调用，避免孤立签名进入下一轮。
        const delta = textOnly && raw.tool_calls ? { ...raw, tool_calls: undefined } : raw;
        const reasoning = vertex ? undefined
          : (delta as ReasoningDelta).reasoning_content ?? (delta as ReasoningDelta).reasoning;
        const toolProgress = vertexStream ? vertexStream.accumulate(delta) : delta.tool_calls?.some(part => {
          const prior = accumulator.get(part.index);
          return Boolean((part.id && part.id !== prior?.id)
            || (part.function?.name && part.function.name !== prior?.name) || part.function?.arguments);
        });
        hasText ||= typeof delta.content === "string" && Boolean(delta.content.trim());
        hasToolProgress ||= Boolean(toolProgress);
        if (reasoning || delta.content || toolProgress) progress.progress();
        if (choice.finish_reason !== null && choice.finish_reason !== undefined) progress.finish();
        if (!vertexStream && delta.tool_calls) accumulateToolCallDeltas(accumulator, delta.tool_calls);
        // 空白与思考先暂存，避免纯误调用重试时重复输出。
        if (textOnly && !hasText) {
          if (reasoning) pending.push({ type: "reasoning", delta: reasoning });
          if (delta.content) pending.push({ type: "content", delta: delta.content });
          continue;
        }
        if (pending.length) yield* pending.splice(0);
        if (reasoning) yield { type: "reasoning", delta: reasoning };
        progress.check();
        if (delta.content) yield { type: "content", delta: delta.content };
      }
      // SDK 可能吞掉 AbortError 并表现为 EOF，仍须保留真正的超时原因。
      progress.check();
    } catch (error) {
      progress.check();
      throw error;
    } finally {
      progress.dispose();
    }
    capture.finish(!hasText && !hasToolProgress);
    if (finishReason === null || finishReason === "length" || finishReason === "content_filter"
      || (vertex && finishReason.toUpperCase() === "SAFETY")) {
      const reason = finishReason ?? "missing finish marker";
      throw new ModelRequestError(`Incomplete model response: ${reason}`, {
        kind: finishReason === null ? "interrupted" : "response",
        ...(finishReason === "length" ? { code: "MODEL_OUTPUT_LIMIT" } : {}),
      });
    }
    if (textOnly && !hasText) {
      throw new ModelRequestError("The model returned no usable text for a request without tools", { kind: "response", code: "MODEL_TOOLLESS_EMPTY" });
    }
    const signed = vertex && vertexStream?.complete(vertex.scope);
    if (signed) {
      const calls = signed.calls.map(partial => {
        const call = parseToolCall(partial);
        if (partial.signature !== undefined && call.invalidArgs) {
          throw new ModelRequestError("Signed Gemini Vertex tool arguments are not valid JSON", { kind: "response" });
        }
        return call;
      });
      for (const call of calls) yield { type: "tool_call", call };
    } else {
      for (const [, partial] of [...accumulator].sort(([a], [b]) => a - b)) {
        if (!partial.id || !partial.name) {
          throw new ModelRequestError("The model returned an incomplete tool call", { kind: "response" });
        }
        yield { type: "tool_call", call: parseToolCall(partial) };
      }
    }
    const responseDiagnostic = capture.emptyResponse();
    yield { type: "metadata", model,
      ...(responseDiagnostic ? { responseDiagnostic } : {}),
      ...(signed?.signatures ? { modelSignatures: signed.signatures } : {}),
      ...(usage ? { usage } : {}) };
  }
}

/** Accepted reasoning effort levels when DeepSeek thinking is enabled. */
export type DeepSeekReasoningEffort = "low" | "high" | "max";

/** Check whether a value is a supported DeepSeek reasoning effort. */
export function isDeepSeekReasoningEffort(value: unknown): value is DeepSeekReasoningEffort {
  return value === "low" || value === "high" || value === "max";
}

/** DeepSeek adapter with thinking enabled and high effort by default. Replays reasoning on tool requests. */
export class DeepSeekModel extends OpenAICompatibleModel {
  constructor(options: Omit<OpenAICompatibleOptions, "geminiVertex">
    & { thinking?: boolean; reasoningEffort?: DeepSeekReasoningEffort }) {
    if ("geminiVertex" in options) throw new TypeError("Configure Gemini Vertex through OpenAICompatibleModel");
    super({ ...options, baseURL: options.baseURL ?? "https://api.deepseek.com" });
    this.thinking = options.thinking ?? true;
    if (options.reasoningEffort !== undefined && !isDeepSeekReasoningEffort(options.reasoningEffort)) {
      throw new TypeError("DeepSeek reasoningEffort must be low, high or max");
    }
    this.effort = options.reasoningEffort ?? "high";
  }
  private readonly effort: DeepSeekReasoningEffort;
  private readonly thinking: boolean;
  protected override diagnosticProvider(): "deepseek" { return "deepseek"; }
  protected override carryReasoning(): boolean { return this.thinking; }
  protected override extras(): Record<string, unknown> {
    if (!this.thinking) return { thinking: { type: "disabled" } };
    return { thinking: { type: "enabled" }, reasoning_effort: this.effort };
  }
}
