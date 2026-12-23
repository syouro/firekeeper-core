import { afterEach, describe, expect, it, vi } from "vitest";
import { DeepSeekModel, OpenAICompatibleModel } from "../src/adapters/openai-compatible.js";
import { ModelRequestError } from "../src/model-error.js";
import type { Message, ModelPort } from "../src/types.js";

afterEach(() => vi.unstubAllGlobals());

function mockStream(deltas: unknown[], finishReason = "stop") {
  const fetch = vi.fn(async () => new Response([
    ...deltas.map(delta => `data: ${JSON.stringify({ id: "stream", model: "fake", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`),
    `data: ${JSON.stringify({ id: "stream", model: "fake", choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: 11, completion_tokens: 4, prompt_cache_hit_tokens: 3 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join(""), { headers: { "content-type": "text/event-stream" } }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function collect(model: ModelPort, messages: Message[] = [{ role: "user", content: "test" }]) {
  const chunks = [];
  for await (const chunk of model.stream({ messages, system: "synthetic system", tools: [{ name: "add", description: "resolved description", parameters: { type: "object" } }] })) chunks.push(chunk);
  return chunks;
}

describe("defaultHeaders", () => {
  const options = { apiKey: "synthetic-key", model: "synthetic-model" };

  it.each([OpenAICompatibleModel, DeepSeekModel])("%s 构造时复制请求头，传输观察不改变请求头", async Model => {
    const fetch = mockStream([{ content: "ok" }]);
    const headers = { "User-Agent": "Fireguard/1", "x-opencode-session": "session-original" };
    const model = new Model({ ...options, defaultHeaders: headers });
    headers["x-opencode-session"] = "session-mutated";
    const observer = { preparing: vi.fn(), submit: vi.fn(), response: vi.fn(), model: vi.fn() };
    for await (const _ of model.stream({ messages: [], transportObserver: observer })) { /* 读完 */ }
    const [, request] = fetch.mock.calls[0] as unknown as [unknown, RequestInit];
    const sent = new Headers(request.headers);
    expect(sent.get("user-agent")).toBe("Fireguard/1");
    expect(sent.get("x-opencode-session")).toBe("session-original");
    expect(sent.get("authorization")).toBe("Bearer synthetic-key");
    expect(String(request.body)).not.toContain("session-original");
    expect(observer.submit).toHaveBeenCalledOnce();
    expect(JSON.stringify(observer.submit.mock.calls)).not.toContain("session-original");
  });

  it("Vertex 的认证头和自定义头共存", async () => {
    const fetch = mockStream([{ content: "ok" }]);
    await collect(new OpenAICompatibleModel({
      ...options, baseURL: "https://example.invalid/endpoints/openapi", model: "google/test",
      geminiVertex: { apiKeyHeader: "x-goog-api-key" }, defaultHeaders: { "x-client": "fireguard" },
    }));
    const [, request] = fetch.mock.calls[0] as unknown as [unknown, RequestInit];
    const sent = new Headers(request.headers);
    expect(sent.get("x-client")).toBe("fireguard");
    expect(sent.get("x-goog-api-key")).toBe(options.apiKey);
    expect(sent.get("authorization")).not.toContain(options.apiKey);
  });

  it.each(["Authorization", "aUtHoRiZaTiOn", "X-GooG-API-Key", "x-goog-api-key"])("拒绝覆盖 %s", name => {
    expect(() => new OpenAICompatibleModel({ ...options, defaultHeaders: { [name]: "secret" } }))
      .toThrow(/^defaultHeaders cannot override authentication header [\w-]+$/);
  });

  it("构造时拒绝非法名称、控制字符及非字符串值，错误不带原值", () => {
    for (const defaultHeaders of [
      null, [], "secret", { "bad name": "secret" }, { "": "secret" }, { x: "secret\r\ninjected: value" },
      { x: "secret\n" }, { x: "secret\u0000" }, { x: "secret\u001f" }, { x: "secret中文" }, { x: 1 }, { x: ["secret"] },
    ]) {
      expect(() => Reflect.construct(OpenAICompatibleModel, [{ ...options, defaultHeaders }]))
        .toThrow(/^defaultHeaders (?!.*secret).*$/);
    }
  });

  it.each([false, true])("上游响应回显的请求头值不进入报错、cause 或诊断（受管=%s）", async managed => {
    const secret = "session-private-123";
    const agent = "Agent/1.2+private";
    const defaultHeaders = { "x-opencode-session": `  ${secret} `, "user-agent": agent };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: { message: `bad session ${secret} ${encodeURIComponent(agent)}`, code: secret, type: secret },
    }), { status: 400, headers: { "content-type": "application/json", "x-request-id": secret } })));
    const model = new OpenAICompatibleModel({ ...options, defaultHeaders, protectCredentials: managed || undefined });
    defaultHeaders["x-opencode-session"] = "changed";
    const failure = await collect(model).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ModelRequestError);
    if (!(failure instanceof ModelRequestError)) throw failure;
    expect(failure.cause).toBeUndefined();
    expect(failure.details).toMatchObject({ status: 400, kind: "request",
      diagnostic: { message: "bad session [redacted] [redacted]" } });
    const text = JSON.stringify([failure.message, failure.stack, failure.details]);
    for (const value of [secret, agent, encodeURIComponent(agent)]) expect(text).not.toContain(value);
  });

  it("短请求头值不破坏诊断数字，8 字符的头值和短 API 密钥仍脱敏", async () => {
    const defaultHeaders = { "x-client-version": "1", "x-client": "demo123", "x-session": "abcd1234" };
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      error: { message: "HTTP 401 after 100 ms for demo123 abcd1234 key42" },
    }), { status: 401, headers: { "content-type": "application/json", "x-request-id": "req-101" } }));
    const model = new OpenAICompatibleModel({ ...options, apiKey: "key42", defaultHeaders });
    await expect(collect(model)).rejects.toMatchObject({
      message: expect.stringContaining("401"),
      details: { status: 401, diagnostic: {
        message: "HTTP 401 after 100 ms for demo123 [redacted] [redacted]", providerRequestId: "req-101",
      } },
    });
  });

  it("流式空响应诊断也脱敏，截断仍保留错误码", async () => {
    const secret = "session-private-123";
    const create = () => new OpenAICompatibleModel({ ...options, defaultHeaders: { "x-session": secret } });
    mockStream([], secret);
    const chunks = await collect(create());
    expect(chunks.at(-1)).toMatchObject({ responseDiagnostic: { details: { diagnostic: { empty: "no-content" } } } });
    expect(JSON.stringify(chunks)).not.toContain(secret);
    mockStream([], "length");
    await expect(collect(create())).rejects.toMatchObject({ details: { code: "MODEL_OUTPUT_LIMIT" } });
  });
});

describe("协议适配", () => {
  it("143 DeepSeek 三档思考强度随请求发送，默认 high，关闭思考省略参数", async () => {
    const options = { apiKey: "synthetic-key", model: "synthetic-model" };
    for (const reasoningEffort of [undefined, "low", "high", "max"] as const) {
      for (const thinking of [false, true]) {
        const fetch = mockStream([{ content: "ok" }]);
        await collect(new DeepSeekModel({ ...options, thinking, reasoningEffort }));
        const request = fetch.mock.calls[0] as unknown as [unknown, RequestInit];
        const body = JSON.parse(String(request[1].body));
        expect(body.thinking).toEqual({ type: thinking ? "enabled" : "disabled" });
        if (thinking) expect(body.reasoning_effort).toBe(reasoningEffort ?? "high");
        else expect(body).not.toHaveProperty("reasoning_effort");
      }
    }
    for (const invalid of ["none", "minimal", "medium", "ultra", "xhigh", null]) {
      expect(() => Reflect.construct(DeepSeekModel, [{ ...options, reasoningEffort: invalid }])).toThrow(TypeError);
    }
  });
  it("OpenAI 协议显式转换工具配对，并保持已经解析好的描述", async () => {
    const fetch = mockStream([{ content: "ok" }]);
    const model = new OpenAICompatibleModel({ apiKey: "synthetic-key", model: "synthetic-model", baseURL: "https://synthetic.invalid/v1" });
    await collect(model, [
      { role: "assistant", content: "", toolCalls: [{ id: "a", name: "add", args: { a: 1, b: 2 } }] },
      { role: "tool", content: "3", toolCallId: "a" },
    ]);
    const request = fetch.mock.calls[0] as unknown as [unknown, RequestInit];
    const body = JSON.parse(String(request[1].body)) as Record<string, unknown>;
    expect(body.messages).toEqual([
      { role: "system", content: "synthetic system" },
      { role: "assistant", content: "", tool_calls: [{ id: "a", type: "function", function: { name: "add", arguments: '{"a":1,"b":2}' } }] },
      { role: "tool", content: "3", tool_call_id: "a" },
    ]);
    expect(body.tools).toEqual([{ type: "function", function: { name: "add", description: "resolved description", parameters: { type: "object" } } }]);
    expect(body).not.toHaveProperty("thinking");
  });

  it("cacheBreaks 与 turnKind 均不进入 OpenAI 兼容请求体", async () => {
    // 客户端在构造时取 fetch：每次换桩后新建一个。
    const fresh = () => new OpenAICompatibleModel({ apiKey: "synthetic-key", model: "synthetic-model", baseURL: "https://synthetic.invalid/v1" });
    const plain = mockStream([{ content: "ok" }]);
    for await (const _ of fresh().stream({ messages: [{ role: "user", content: "x" }], system: "甲\n\n乙" })) { /* 读完 */ }
    const withBreaks = mockStream([{ content: "ok" }]);
    const annotated = {
      messages: [{ role: "user" as const, content: "x" }], system: "甲\n\n乙", cacheBreaks: [3], turnKind: "chat",
    };
    for await (const _ of fresh().stream(annotated)) { /* 读完 */ }
    const body = (fetch: typeof plain) => String((fetch.mock.calls[0] as unknown as [unknown, RequestInit])[1].body);
    expect(body(withBreaks)).toBe(body(plain));
  });

  it("DeepSeek 扩展参数、思考回传、并行工具分片与用量一起贯通", async () => {
    const fetch = mockStream([
      { reasoning_content: "thought" },
      { tool_calls: [{ index: 1, id: "second", function: { name: "add", arguments: '{"a":' } }, { index: 0, id: "first", function: { name: "add", arguments: '{"a":1,' } }] },
      { tool_calls: [{ index: 0, function: { arguments: '"b":2}' } }, { index: 1, function: { arguments: '3,"b":4}' } }] },
    ], "tool_calls");
    const model = new DeepSeekModel({ apiKey: "synthetic-key", model: "deepseek-flash" });
    const chunks = await collect(model, [{ role: "assistant", content: "", reasoningContent: "previous thought", toolCalls: [{ id: "previous", name: "add", args: {} }] }, { role: "tool", content: "0", toolCallId: "previous" }]);
    expect(chunks.filter(chunk => chunk.type === "tool_call")).toEqual([
      { type: "tool_call", call: { id: "first", name: "add", args: { a: 1, b: 2 } } },
      { type: "tool_call", call: { id: "second", name: "add", args: { a: 3, b: 4 } } },
    ]);
    expect(chunks.at(-1)).toEqual({ type: "metadata", model: "fake", usage: { inputTokens: 11, outputTokens: 4, cacheHitTokens: 3 } });
    const request = fetch.mock.calls[0] as unknown as [unknown, RequestInit];
    const body = JSON.parse(String(request[1].body)) as { thinking: unknown; messages: Array<Record<string, unknown>> };
    expect(body.thinking).toEqual({ type: "enabled" });
    expect(body.messages[1].reasoning_content).toBe("previous thought");
  });

  it("非法 JSON 参数交回原文与错误，不让整轮失败", async () => {
    mockStream([{ tool_calls: [{ index: 0, id: "bad", function: { name: "add", arguments: '{"a":1,}' } }] }], "tool_calls");
    const calls = (await collect(new DeepSeekModel({ apiKey: "synthetic-key", model: "deepseek-flash" }))).filter(chunk => chunk.type === "tool_call");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ call: { id: "bad", name: "add", args: {}, invalidArgs: { raw: '{"a":1,}' } } });
  });

  it("截断的工具参数不会被当成成功回合", async () => {
    mockStream([{ tool_calls: [{ index: 0, id: "cut", function: { name: "add", arguments: '{"a":' } }] }], "length");
    await expect(collect(new DeepSeekModel({ apiKey: "synthetic-key", model: "deepseek-flash" }))).rejects.toThrow("Incomplete model response");
  });
});
