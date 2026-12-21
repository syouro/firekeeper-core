import { describe, expect, it, vi } from "vitest";
import { getEventListeners } from "node:events";
import { ModelRequestError } from "../src/index.js";
import { ModelRequests } from "../src/model-requests.js";
import { FrozenClock } from "../src/clock.js";
import type { Clock, ModelChunk, ModelErrorInfo, ModelErrorKind, ModelPort, ModelRetryPolicy } from "../src/types.js";

type Request = Parameters<ModelPort["stream"]>[0];
type Step = ModelChunk[] | Error | ((request: Request) => AsyncIterable<ModelChunk>);
const ok: ModelChunk[] = [{ type: "content", delta: "好" }, { type: "metadata", model: "fake", usage: { inputTokens: 7, outputTokens: 2 } }];
const transient = () => new ModelRequestError("服务暂不可用", { kind: "server", status: 503 });
const request: Request = { messages: [{ role: "user", content: "test" }] };
const context = { eventId: "e", conversation: "c", purpose: "turn" as const };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function scripted(...steps: Step[]) {
  const requests: Request[] = [];
  const model: ModelPort = { async *stream(input) {
    requests.push(input);
    const step = steps[requests.length - 1];
    if (!step) throw new Error("不应发起额外请求");
    if (step instanceof Error) throw step;
    if (typeof step === "function") yield* step(input);
    else yield* step;
  } };
  return { model, requests };
}

function setup(steps: Step[], policy: ModelRetryPolicy | undefined = {}, fallbackSteps: Step[] = [ok]) {
  const primary = scripted(...steps);
  const fallback = scripted(...fallbackSteps);
  const clock = new FrozenClock(0);
  const reports: ModelErrorInfo[] = [];
  const runner = new ModelRequests(policy, { model: primary.model, fallbackModel: fallback.model, clock, onModelError: info => { reports.push(info); } });
  return { primary, fallback, clock, reports, runner };
}
it("135 每次请求热读并冻结重试策略，仅显式备用端口可回退，损坏值回到零次", async () => {
  const primary = scripted(transient(), transient(), transient(), transient(), transient());
  const backup = scripted(ok);
  const clock = new FrozenClock(0);
  let policy: ModelRetryPolicy | undefined = { primaryAttempts: 2, fallbackAttempts: 1, retryDelayMs: 1 };
  const runner = new ModelRequests(undefined, {
    clock, model: primary.model, readModelRetry: () => policy, selectFallbackModel: () => backup.model,
  });
  const chat = runner.forTurn(primary.model, {
    by: "user", source: "test", turnKind: "chat", conversation: "c", replyTo: "inline",
  });
  const pending = collect(chat);
  await flush();
  policy = undefined;
  clock.advance(1);
  await flush();
  clock.advance(1);
  expect(await pending).toEqual(ok);
  await expect(collect(chat)).rejects.toThrow();
  expect(backup.requests).toHaveLength(1);
  policy = { primaryAttempts: 1, fallbackAttempts: 1 };
  await expect(collect(runner.forTurn(undefined))).rejects.toThrow();
  policy = { primaryAttempts: 3 } as unknown as ModelRetryPolicy;
  await expect(collect(chat)).rejects.toThrow();
  expect(primary.requests).toHaveLength(5);
  expect(backup.requests).toHaveLength(1);
});

async function collect(runner: ModelRequests, input = request) {
  const chunks: ModelChunk[] = [];
  for await (const chunk of runner.stream(input, context)) chunks.push(chunk);
  return chunks;
}
async function drain<T>(promise: Promise<T>, clock: FrozenClock): Promise<T> {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; !done && i < 20; i++) { await flush(); clock.advance(10000); }
  expect(done).toBe(true);
  return promise;
}

describe("模型单请求重试", () => {
  it("132 并行回合、工具续轮与主备重试各有传输观察，端口失败不冒称送达", async () => {
    const attempts: import("../src/types.js").ContextAttempt[] = [];
    const clock = new FrozenClock(0);
    const runner = new ModelRequests({ primaryAttempts: 2, fallbackAttempts: 1, retryDelayMs: 1 }, {
      model: { async *stream() { yield* []; throw transient(); } },
      fallbackModel: scripted(ok, ok, ok).model, clock,
      onContextAttempt(info) { attempts.push(info); return undefined; },
    });
    const run = async (room: string, round: number) => {
      const detail = { round, anchor: room + "-input", current: 0, sources: [] };
      const chunks = runner.stream(request, { ...context, conversation: room },
        undefined, undefined, undefined, detail);
      for await (const chunk of chunks) expect(chunk).toBeDefined();
    };
    await drain(Promise.all([run("one", 1), run("other", 1)]), clock);
    await drain(run("one", 2), clock);
    for (const [room, round] of [["one", 1], ["other", 1], ["one", 2]] as const) {
      const group = attempts.filter(a => a.conversation === room && a.round === round);
      expect(group.map(a => [a.attempt, a.target])).toEqual([[1, "primary"], [2, "primary"], [3, "fallback"]]);
      expect(new Set(group.map(a => a.requestId)).size).toBe(1);
      expect(group.every(a => a.anchor === room + "-input")).toBe(true);
    }
    expect(new Set(attempts.map(a => a.requestId)).size).toBe(3);
  });

  it("不配策略仅一次，注入备用不启用，空策略只重试首选一次", async () => {
    const a = setup([transient(), ok], undefined);
    // setup 的默认参数需显式绕过，验证完全没有策略的旧装配。
    const disabled = new ModelRequests(undefined, { model: a.primary.model, fallbackModel: a.fallback.model, clock: a.clock, onModelError: info => { a.reports.push(info); } });
    await expect(collect(disabled)).rejects.toThrow("服务暂不可用");
    expect(a.primary.requests).toHaveLength(1); expect(a.fallback.requests).toHaveLength(0);
    expect(a.reports[0].decision).toEqual({ action: "stop", reason: "disabled" });
    const b = setup([transient(), transient()]);
    const result = collect(b.runner).catch(error => error);
    expect(await drain(result, b.clock)).toBeInstanceOf(Error);
    expect(b.primary.requests).toHaveLength(2); expect(b.fallback.requests).toHaveLength(0);
    expect(b.reports.at(-1)?.decision).toEqual({ action: "stop", reason: "attempts-exhausted" });
  });

  it.each([null, false, [], { extra: 1 }, { primaryAttempts: 0 }, { primaryAttempts: 3 }, { primaryAttempts: "2" }, { fallbackAttempts: 2 }, { retryDelayMs: 0 }, { retryDelayMs: -1 }, { retryDelayMs: 1.5 }, { maxWaitMs: NaN }, { maxWaitMs: Infinity }, { maxWaitMs: 0 }, { maxWaitMs: Number.MAX_SAFE_INTEGER + 1 }, { retryDelayMs: 2, maxWaitMs: 1 }])("拒绝非法策略 %j", policy => {
    expect(() => new ModelRequests(policy as ModelRetryPolicy, { model: scripted(ok).model, clock: new FrozenClock(0) })).toThrow();
  });

  it("缺备用端口拒绝，复制策略与候选，不受外部修改影响", async () => {
    expect(() => new ModelRequests({ fallbackAttempts: 1 }, { model: scripted(ok).model, clock: new FrozenClock(0) })).toThrow("fallbackModel");
    const policy: ModelRetryPolicy = { fallbackAttempts: 1 };
    const s = setup([transient(), transient()], policy);
    policy.primaryAttempts = 1; policy.fallbackAttempts = 0;
    expect(await drain(collect(s.runner), s.clock)).toEqual(ok);
    expect(s.primary.requests).toHaveLength(2); expect(s.fallback.requests).toHaveLength(1);
  });

  it.each([1, 2] as const)("首选 %i 次后回退，备用失败终止且保留最后根因", async primaryAttempts => {
    const s = setup([transient(), transient()], { primaryAttempts, fallbackAttempts: 1 }, [new ModelRequestError("备用也失败", { kind: "timeout" })]);
    const result = collect(s.runner).catch(error => error);
    expect((await drain(result, s.clock) as Error).message).toBe("备用也失败");
    expect(s.primary.requests).toHaveLength(primaryAttempts); expect(s.fallback.requests).toHaveLength(1);
    expect(s.reports.map(x => x.attempt)).toEqual(primaryAttempts === 1 ? [1, 2] : [1, 2, 3]);
    expect(new Set(s.reports.map(x => x.requestId)).size).toBe(1);
    expect(s.reports.at(-1)).toMatchObject({ ...context, target: "fallback", outputStarted: false, decision: { action: "stop", reason: "attempts-exhausted" } });
  });

  it.each(["network", "timeout", "rate-limit", "server", "interrupted"] as ModelErrorKind[])("无输出 %s 重试成功", async kind => {
    const s = setup([new ModelRequestError("失败", { kind }), ok]);
    expect(await drain(collect(s.runner), s.clock)).toEqual(ok);
    expect(s.reports[0].decision).toMatchObject({ action: "retry", nextAttempt: 2, delayMs: 1000 });
  });

  it.each(["auth", "quota", "request", "response", "unknown"] as ModelErrorKind[])("%s 不重试也不回退", async kind => {
    const s = setup([new ModelRequestError("失败", { kind })], { fallbackAttempts: 1 });
    await expect(collect(s.runner)).rejects.toThrow("失败");
    expect(s.primary.requests).toHaveLength(1); expect(s.fallback.requests).toHaveLength(0); expect(s.clock.pending()).toBe(0);
    expect(s.reports[0].decision).toEqual({ action: "stop", reason: "non-retryable" });
  });

  it.each([new Error("network timeout"), new ModelRequestError("bad", { kind: "server", retryAfterMs: Infinity }), new ModelRequestError("bad", { kind: "server", status: 0 })])("普通错误或非法 details 按 unknown 终止", async error => {
    const s = setup([error]);
    await expect(collect(s.runner)).rejects.toThrow(error.message);
    expect(s.reports[0].details).toEqual({ kind: "unknown" });
  });

  it("严格遵守 Retry-After，累计恰好预算允许，超过不切备用", async () => {
    const failure = () => new ModelRequestError("限流", { kind: "rate-limit", retryAfterMs: 3000 });
    for (const budget of [5999, 6000]) {
      const s = setup([failure(), failure()], { fallbackAttempts: 1, maxWaitMs: budget });
      const running = collect(s.runner).catch(error => error);
      await flush(); expect(s.primary.requests).toHaveLength(1); expect(s.clock.pending()).toBe(1);
      s.clock.advance(2999); await flush(); expect(s.primary.requests).toHaveLength(1);
      s.clock.advance(1); await flush(); expect(s.primary.requests).toHaveLength(2);
      if (budget === 5999) {
        expect(await running).toBeInstanceOf(Error); expect(s.fallback.requests).toHaveLength(0);
        expect(s.reports.at(-1)?.decision).toEqual({ action: "stop", reason: "wait-budget" });
      } else { s.clock.advance(3000); expect(await running).toEqual(ok); }
      expect(s.clock.pending()).toBe(0);
    }
  });

  it.each<ModelChunk>([{ type: "content", delta: "片段" }, { type: "reasoning", delta: "推理" }, { type: "content", delta: " " }, { type: "tool_call", call: { id: "t", name: "x", args: {} } }])("有效输出 %j 后失败禁止重试", async chunk => {
    const s = setup([async function* () { yield chunk; throw transient(); }], { fallbackAttempts: 1 });
    const seen: ModelChunk[] = [];
    await expect((async () => { for await (const c of s.runner.stream(request, context)) seen.push(c); })()).rejects.toThrow();
    expect(seen).toEqual([chunk]); expect(s.primary.requests).toHaveLength(1); expect(s.fallback.requests).toHaveLength(0);
    expect(s.reports[0]).toMatchObject({ outputStarted: true, decision: { action: "stop", reason: "output-started" } });
  });

  it("空分片与仅 metadata 不阻止重试，失败 metadata 丢弃且成功只提交最新一份", async () => {
    const s = setup([async function* () { yield { type: "content", delta: "" }; yield { type: "metadata", model: "失败模型" }; throw transient(); }, [{ type: "metadata", model: "旧" }, ...ok]]);
    expect(await drain(collect(s.runner), s.clock)).toEqual([{ type: "content", delta: "" }, ...ok]);
    expect(s.reports[0].outputStarted).toBe(false);
  });

  it("重试及回退输入隔离，失败端口不能污染历史、工具与缓存切点", async () => {
    const input: Request = {
      messages: [{ role: "assistant", content: "", reasoningContent: "推理", toolCalls: [{ id: "a", name: "t", args: { value: 2 } }] }, { role: "tool", toolCallId: "a", content: "2" }],
      system: "系统", cacheBreaks: [1], tools: [{ name: "t", description: "描述", parameters: { type: "object" } }],
    };
    const original = structuredClone(input); const seen: Request[] = [];
    const mutate = async function* (req: Request): AsyncIterable<ModelChunk> {
      seen.push(structuredClone(req)); req.messages[0].reasoningContent = "污染"; req.tools![0].parameters.type = "污染"; req.cacheBreaks![0] = 99; throw transient();
    };
    const s = setup([mutate, mutate], { fallbackAttempts: 1 }, [async function* (req) { seen.push(structuredClone(req)); yield* ok; }]);
    await drain(collect(s.runner, input), s.clock);
    expect(input).toEqual(original); expect(seen).toEqual([original, original, original]);
  });

  it.each(["before", "request", "wait", "wake", "report"])("取消发生在 %s 不再请求且清理计时器", async stage => {
    const controller = new AbortController(); const clock = new FrozenClock(0); const reports: ModelErrorInfo[] = [];
    let cleaned = false;
    const first = stage === "request" ? async function* (req: Request): AsyncIterable<ModelChunk> {
      try { await new Promise<void>(resolve => req.signal!.addEventListener("abort", () => resolve(), { once: true })); throw transient(); }
      finally { cleaned = true; }
    } : transient();
    const primary = scripted(first, ok);
    const runner = new ModelRequests({}, { model: primary.model, clock, onModelError: info => { reports.push(info); if (stage === "report") controller.abort(); } });
    if (stage === "before") controller.abort();
    const pending = collect(runner, { ...request, signal: controller.signal }).catch(error => error);
    await flush();
    if (stage === "wake") clock.advance(1000);
    controller.abort(); await pending; clock.advance(10000); await flush();
    expect(primary.requests).toHaveLength(stage === "before" ? 0 : 1); expect(clock.pending()).toBe(0);
    expect(reports).toHaveLength(stage === "before" || stage === "request" ? 0 : 1);
    if (stage === "request") expect(cleaned).toBe(true);
  });

  it.each(["throw", "reject", "pending"])("报告器 %s 不影响成功或产生未处理拒绝", async mode => {
    const clock = new FrozenClock(0); const primary = scripted(transient(), ok);
    const report = vi.fn(() => { if (mode === "throw") throw new Error("report"); return mode === "reject" ? Promise.reject(new Error("report")) : new Promise<void>(() => {}); });
    const runner = new ModelRequests({}, { model: primary.model, clock, onModelError: report });
    expect(await drain(collect(runner), clock)).toEqual(ok); expect(report).toHaveBeenCalledTimes(1);
  });

  it("失败迭代器清理完成才重试，清理抛错不覆盖根因", async () => {
    const clock = new FrozenClock(0); let returned = false; let calls = 0;
    const model: ModelPort = { stream: () => {
      calls++;
      if (calls === 2) { expect(returned).toBe(true); return scripted(ok).model.stream(request); }
      return { [Symbol.asyncIterator]: () => ({ next: async () => { throw transient(); }, return: async () => { returned = true; throw new Error("清理错误"); } }) };
    } };
    expect(await drain(collect(new ModelRequests({}, { model, clock })), clock)).toEqual(ok);
    expect(calls).toBe(2);
  });

  it("时钟挂等待失败和快照失败是内部错误，不变成模型错误重试", async () => {
    const primary = scripted(transient(), ok);
    const clock: Clock = { now: () => 0, setTimer: () => { throw new Error("时钟错误"); } };
    const runner = new ModelRequests({}, { model: primary.model, clock });
    await expect(collect(runner)).rejects.toThrow("时钟错误"); expect(primary.requests).toHaveLength(1);
    const bad: Request = { ...request, tools: [{ name: "bad", description: "", parameters: { impossible: () => {} } }] };
    await expect(collect(runner, bad)).rejects.toThrow(); expect(primary.requests).toHaveLength(1);
  });

  it("重试等待到点清理失败交回内部错误，迟到回调不再请求", async () => {
    const controller = new AbortController(); const error = new Error("时钟清理失败");
    let fire!: () => void;
    const cancel = vi.fn(() => { throw error; });
    const clock: Clock = { now: () => 0, setTimer: (_at, callback) => { fire = callback; return cancel; } };
    const primary = scripted(transient(), ok); const fallback = scripted(ok); const reports = vi.fn();
    const runner = new ModelRequests({ fallbackAttempts: 1 }, { model: primary.model, fallbackModel: fallback.model, clock, onModelError: reports });
    let settled = false;
    const result = collect(runner, { ...request, signal: controller.signal }).catch(reason => reason).finally(() => { settled = true; });
    await flush(); expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    expect(() => fire()).not.toThrow(); await flush(); expect(settled).toBe(true);
    expect(await result).toBe(error); expect(cancel).toHaveBeenCalledTimes(1);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(() => fire()).not.toThrow(); controller.abort(); await flush();
    expect(primary.requests).toHaveLength(1); expect(fallback.requests).toHaveLength(0); expect(reports).toHaveBeenCalledTimes(1);
  });

  it.each(["到点", "取消"])("时钟安装期间同步%s且清理失败也结束等待", async mode => {
    const controller = new AbortController(); const cleanupError = new Error("时钟清理失败"); const reason = new Error("调用方取消");
    const cancel = vi.fn(() => { throw cleanupError; });
    const clock: Clock = { now: () => 0, setTimer: (_at, fire) => {
      if (mode === "到点") fire(); else controller.abort(reason);
      return cancel;
    } };
    const primary = scripted(transient(), ok);
    const result = collect(new ModelRequests({}, { model: primary.model, clock }), { ...request, signal: controller.signal }).catch(error => error);
    expect(await result).toBe(mode === "到点" ? cleanupError : reason);
    expect(cancel).toHaveBeenCalledTimes(1); expect(primary.requests).toHaveLength(1);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});
