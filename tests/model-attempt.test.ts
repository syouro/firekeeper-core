import { afterEach, expect, it, vi } from "vitest";
import { DeepSeekModel, OpenAICompatibleModel } from "../src/adapters/openai-compatible.js";
import { SqliteStore } from "../src/adapters/sqlite-store.js";
import { SystemClock } from "../src/clock.js";
import { createAgent, defineMechanism, ModelRequestError } from "../src/index.js";
import type {
  Agent, Message, ModelAttemptInfo, ModelErrorInfo, ModelPort, TurnEvent,
} from "../src/index.js";

const options = { apiKey: "test", model: "example", baseURL: "https://example.invalid" };
const usage = { inputTokens: 12, outputTokens: 4, cacheHitTokens: 5 };
const sample = { prompt_tokens: 12, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 5 } };
const call = { index: 0, id: "example", function: { name: "add", arguments: "{}" } };
const event: TurnEvent = {
  id: "sample", conversation: "example", turnKind: "chat", source: "test",
  input: { text: "ping" }, by: "user", reply: { to: "inline" },
};
const agents: Agent[] = [];
const stores: SqliteStore[] = [];
const attempts: ModelAttemptInfo[] = [];
const errors: ModelErrorInfo[] = [];
const execute = vi.fn(async () => ({ content: "ok" }));

afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.close();
  for (const store of stores.splice(0)) store.close();
  attempts.length = 0;
  errors.length = 0;
  execute.mockClear();
  vi.unstubAllGlobals();
});

function setup(model: ModelPort, tools = false, fallbackModel?: ModelPort) {
  const store = new SqliteStore(":memory:");
  stores.push(store);
  const mechanism = defineMechanism({
    id: "math",
    mount: () => ({
      prompts: [{
        key: "math.add", title: "add", purpose: "test", default: "add", placeholders: [], level: "green",
      }],
      tools: [{
        name: "add", parameters: { type: "object" }, turnKinds: [], descriptionKey: "math.add", execute,
      }],
      hooks: [{
        at: "onCompress", id: "math.main", kind: "gate", stage: "main",
        async run(ctx) {
          const messages: Message[] = [{ role: "user", content: "summary" }];
          await ctx.run({ turnKind: "chat", messages, tools: [] });
          return ctx.complete({ messages });
        },
      }],
    }),
  });
  const agent = createAgent({
    mechanisms: [mechanism],
    turnKinds: { chat: { layout: { system: ["recap"] }, tools: tools ? [{ tool: "add" }] : [] } },
    compress: { thresholdTokens: 100, keepRecentTurns: 1, automatic: false },
    modelRetry: { primaryAttempts: 2, retryDelayMs: 1, fallbackAttempts: fallbackModel ? 1 : 0 },
  }, {
    model, store, clock: new SystemClock(), fallbackModel,
    selectCompressionModel: () => model,
    onModelAttempt(info) {
      attempts.push(info);
      if (info.attempt === 1) throw new Error("observer");
      return Promise.reject(new Error("async observer"));
    },
    onModelError(info) {
      errors.push(info);
    },
  });
  agents.push(agent);
  return agent;
}

function frame(delta: unknown, finish: string | null = "stop", malformed = false) {
  const choices = [{ index: 0, delta, finish_reason: finish }];
  const data = [{ choices, model: "fake", usage: sample }, { choices: [], usage: sample }];
  return data.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("")
    + (malformed ? "data: {\n\n" : "data: [DONE]\n\n");
}

function mock(...responses: string[]) {
  const bodies: string[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(String(init.body));
    return new Response(responses.shift(), { headers: { "content-type": "text/event-stream" } });
  });
  return bodies;
}

it("截断保留计量且不执行完整或残缺工具", async () => {
  const bodies = mock(frame({ tool_calls: [call, { index: 1 }] }, "length"));
  const agent = setup(new OpenAICompatibleModel({ ...options, ignoreUnexpectedToolCalls: true }), true);
  expect(await agent.dispatch(event).outcome).toMatchObject({ kind: "failed", reason: "model" });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toContain('"tools"');
  expect(execute).not.toHaveBeenCalled();
  expect(errors[0].details).toMatchObject({ kind: "response", code: "MODEL_OUTPUT_LIMIT" });
  expect(attempts).toMatchObject([{
    status: "failed", usage, finishReason: "length", model: "fake", requestId: errors[0].requestId,
  }]);
});

it("异常流在收到用量后仍报告一次", async () => {
  mock(frame({ content: "partial" }, null, true));
  const agent = setup(new OpenAICompatibleModel(options));
  expect(await agent.dispatch(event).outcome).toMatchObject({ kind: "failed" });
  expect(attempts).toMatchObject([{ status: "failed", usage }]);
  expect(attempts[0].finishReason).toBeUndefined();
});

it("重试与回退逐次记账，重复帧不叠加，缺失标未知，观察异常隔离", async () => {
  let count = 0;
  const agent = setup({
    async *stream() {
      if (++count === 1) {
        yield { type: "metadata", model: "first", usage };
        yield { type: "metadata", model: "first" };
      }
      throw new ModelRequestError("retry", { kind: "server" });
    },
  }, false, {
    async *stream() {
      yield { type: "content", delta: "ok" };
      yield { type: "metadata", model: "last", usage };
      yield { type: "metadata", model: "last", usage };
    },
  });
  expect(await agent.dispatch(event).outcome).toMatchObject({ kind: "spoke", usage });
  expect(attempts).toMatchObject([
    { attempt: 1, target: "primary", usage, status: "failed" },
    { attempt: 2, target: "primary", usage: null, status: "failed" },
    { attempt: 3, target: "fallback", usage, status: "succeeded" },
  ]);
  expect(new Set(attempts.map(item => item.requestId)).size).toBe(1);
});

it("调用取消仍保留已知用量", async () => {
  const controller = new AbortController();
  const agent = setup({
    async *stream(request) {
      request.reportUsage?.(usage, "fake");
      controller.abort();
      yield { type: "content", delta: "ignored" };
    },
  });
  expect(await agent.dispatch({ ...event, signal: controller.signal }).outcome).toMatchObject({ reason: "cancelled" });
  expect(attempts).toMatchObject([{ status: "cancelled", usage }]);
});

it("主轮、压缩辅助和摘要各有独立请求标识", async () => {
  const agent = setup({
    async *stream() {
      yield { type: "content", delta: "answer" };
      yield { type: "metadata", model: "fake", usage };
    },
  });
  for (const id of ["a", "b"]) expect((await agent.dispatch({ ...event, id }).outcome).kind).toBe("spoke");
  expect(await agent.compress.now(event.conversation)).toMatchObject({
    ok: true, usage: { inputTokens: 24, outputTokens: 8, cacheHitTokens: 10 },
  });
  expect(attempts).toMatchObject([
    { auxiliary: false, purpose: "turn", usage },
    { auxiliary: false, purpose: "turn", usage },
    { auxiliary: true, purpose: "compress", usage },
    { auxiliary: false, purpose: "compress", usage },
  ]);
  expect(new Set(attempts.map(item => item.requestId)).size).toBe(4);
});

it("压缩辅助重试和摘要截断分别计量，失败不覆盖摘要", async () => {
  const answer = frame({ content: "ok" });
  const empty = frame({ tool_calls: [call] }, "tool_calls");
  mock(answer, answer, empty, answer, frame({ content: "partial" }, "length"));
  const agent = setup(new OpenAICompatibleModel({ ...options, ignoreUnexpectedToolCalls: true }));
  for (const id of ["a", "b"]) await agent.dispatch({ ...event, id }).outcome;
  expect(await agent.compress.now(event.conversation)).toMatchObject({ ok: false, reason: "failed" });
  const reports = attempts.filter(item => item.purpose === "compress");
  expect(reports).toMatchObject([
    { auxiliary: true, status: "failed", usage, attempt: 1 },
    { auxiliary: true, status: "succeeded", usage, attempt: 2 },
    { auxiliary: false, status: "failed", usage, attempt: 1, finishReason: "length" },
  ]);
  expect(reports[0].requestId).toBe(reports[1].requestId);
  expect(reports[1].requestId).not.toBe(reports[2].requestId);
  expect(stores[0].loadSummary(event.conversation)).toBeUndefined();
});

it("仅显式裁剪旧思考，保留当前工具轮和原始消息", async () => {
  const bodies = mock(frame({ content: "ok" }), frame({ content: "ok" }));
  const messages: Message[] = [
    { role: "assistant", content: "first", reasoningContent: "old" },
    { role: "user", content: "next" },
    { role: "assistant", content: "", reasoningContent: "current", toolCalls: [{ id: "a", name: "add", args: {} }] },
    { role: "tool", toolCallId: "a", content: "done" },
  ];
  const tools = [{ name: "add", description: "add", parameters: {} }];
  for (const extra of [{}, { stripPriorTurnReasoning: true }]) {
    const model = new DeepSeekModel({ ...options, ...extra, toolChoiceNone: true });
    for await (const chunk of model.stream({ messages, tools })) expect(chunk.type).not.toBe("tool_call");
  }
  expect(bodies[0]).toContain('"old"');
  expect(bodies[1]).not.toContain('"old"');
  expect(bodies[1]).toContain('"current"');
  expect(bodies[1]).not.toContain("tool_choice");
  expect(messages[0].reasoningContent).toBe("old");
});

it("禁工具默认严格，显式容错仅保留正文", async () => {
  const mixed = frame({ content: "done", tool_calls: [call] }, "tool_calls");
  const bodies = mock(mixed, mixed);
  const strict = setup(new OpenAICompatibleModel(options));
  expect((await strict.dispatch(event).outcome).kind).toBe("failed");
  const tolerant = setup(new OpenAICompatibleModel({
    ...options, toolChoiceNone: true, ignoreUnexpectedToolCalls: true,
  }));
  expect(await tolerant.dispatch(event).outcome).toMatchObject({ kind: "spoke", text: "done", usage });
  expect(bodies[0]).not.toContain("tool_choice");
  expect(bodies[0]).not.toContain('"tools"');
  expect(bodies[1]).toContain('"tool_choice":"none"');
  expect(attempts).toMatchObject([{ status: "failed", usage }, { status: "succeeded", usage }]);
  expect(execute).not.toHaveBeenCalled();
});

it.each([true, false])("无工具纯误调用按预算重试，耗尽仍失败，恢复=%s", async succeeds => {
  const empty = frame({ content: " ", reasoning_content: "thinking", tool_calls: [call] }, "tool_calls");
  const bodies = mock(empty, succeeds ? frame({ content: "ok" }) : empty);
  const agent = setup(new OpenAICompatibleModel({ ...options, ignoreUnexpectedToolCalls: true }));
  const turn = agent.dispatch(event);
  for await (const chunk of turn.stream) expect(["reasoning", "tool_call"]).not.toContain(chunk.type);
  expect((await turn.outcome).kind).toBe(succeeds ? "spoke" : "failed");
  expect(bodies).toHaveLength(2);
  expect(attempts).toMatchObject([
    { status: "failed", usage, attempt: 1 },
    { status: succeeds ? "succeeded" : "failed", usage, attempt: 2 },
  ]);
  expect(attempts[0].requestId).toBe(attempts[1].requestId);
});
