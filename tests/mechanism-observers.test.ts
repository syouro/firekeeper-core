import { afterEach, expect, it } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite-store.js";
import { SystemClock } from "../src/clock.js";
import { createAgent, defineMechanism, ModelRequestError } from "../src/index.js";
import type {
  Agent, AgentManifest, AgentPlugs, DeliveredMessage, HookDeclaration, HookErrorInfo, Message,
  ModelAttemptInfo, ModelErrorInfo, ModelPort, TurnEvent,
} from "../src/index.js";

const usage = { inputTokens: 12, outputTokens: 4, cacheHitTokens: 5 };
const event: TurnEvent = {
  id: "sample", conversation: "example", turnKind: "chat", source: "test",
  input: { text: "ping" }, by: "user", reply: { to: "inline" },
};
const post = { id: "post", conversation: event.conversation, source: "test", by: "self", content: "notice" } as const;
const model: ModelPort = {
  async *stream() {
    yield { type: "content", delta: "ok" };
    yield { type: "metadata", model: "local", usage };
  },
};
const agents: Agent[] = [];
const stores: SqliteStore[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.close();
  for (const store of stores.splice(0)) store.close();
});

function observer(id: string, hooks: HookDeclaration[]) {
  return defineMechanism({ id, switch: { default: true, level: "green" }, mount: () => ({ hooks }) });
}

function setup(manifest: AgentManifest, plugs: Partial<AgentPlugs> = {}) {
  const store = new SqliteStore(":memory:");
  stores.push(store);
  const agent = createAgent({ turnKinds: { chat: {}, other: {} }, ...manifest },
    { model, store, clock: new SystemClock(), ...plugs });
  agents.push(agent);
  return agent;
}

it("仅机制订阅也采集失败端口的 reportUsage 和回退端口的 metadata，不等待模型观察者", async () => {
  const attempts: ModelAttemptInfo[] = [];
  const errors: Omit<ModelErrorInfo, "error">[] = [];
  const pending = new Promise<void>(() => {});
  const meter = observer("meter", [
    { id: "meter.attempt", at: "onModelAttempt", kind: "observe", run(info) { attempts.push(info); return pending; } },
    { id: "meter.error", at: "onModelError", kind: "observe", run(info) { errors.push(info); return pending; } },
  ]);
  const agent = setup({
    mechanisms: [meter], modelRetry: { primaryAttempts: 1, fallbackAttempts: 1, retryDelayMs: 1 },
  }, {
    model: { async *stream(request) {
      request.reportUsage?.(usage, "first");
      throw new ModelRequestError("private", { kind: "server", status: 503 });
    } },
    fallbackModel: model,
  });
  expect(await agent.dispatch(event).outcome).toMatchObject({ kind: "spoke", usage });
  expect(attempts).toMatchObject([
    { attempt: 1, target: "primary", status: "failed", model: "first", usage },
    { attempt: 2, target: "fallback", status: "succeeded", model: "local", usage },
  ]);
  expect(attempts[1].requestId).toBe(attempts[0].requestId);
  expect(errors).toMatchObject([{ requestId: attempts[0].requestId, attempt: 1,
    details: { kind: "server", status: 503 }, decision: { action: "fallback" } }]);
});

it("宿主先收到原始错误，机制按挂载顺序收到独立投影，同步异常和异步拒绝均只上报", async () => {
  const details = { kind: "request", status: 400, diagnostic: { message: "safe" }, raw: "private" } as const;
  const failure = new ModelRequestError("private", details);
  const order: string[] = [];
  const reports: HookErrorInfo[] = [];
  const errors: Omit<ModelErrorInfo, "error">[] = [];
  const attempts: ModelAttemptInfo[] = [];
  let raw: unknown;
  const first = observer("z", [
    { id: "z.error", at: "onModelError", kind: "observe", run(info) {
      order.push("z.error");
      Object.assign(info.details.diagnostic!, { message: "changed" });
      Object.assign(info.decision, { action: "retry" });
      throw failure;
    } },
    { id: "z.attempt", at: "onModelAttempt", kind: "observe", async run(info) {
      order.push("z.attempt");
      Object.assign(info.usage!, { inputTokens: 0 });
      throw failure;
    } },
  ]);
  const last = observer("a", [
    { id: "a.error", at: "onModelError", kind: "observe", run(info) { order.push("a.error"); errors.push(info); } },
    { id: "a.attempt", at: "onModelAttempt", kind: "observe", run(info) { order.push("a.attempt"); attempts.push(info); } },
  ]);
  const agent = setup({ mechanisms: [first, last] }, {
    selectTurnModel: () => ({ async *stream(request) { request.reportUsage?.(usage, "test"); throw failure; } }),
    onModelError(info) {
      order.push("host.error");
      raw = info.error;
      Object.assign(info.details.diagnostic!, { message: "host" });
      Object.assign(info.decision, { action: "fallback" });
    },
    onModelAttempt(info) { order.push("host.attempt"); Object.assign(info.usage!, { inputTokens: 1 }); },
    onHookError(info) { reports.push(info); throw new Error("observer"); },
  });
  expect(await agent.dispatch(event).outcome).toMatchObject({ kind: "failed", reason: "model" });
  expect(order).toEqual(["host.error", "z.error", "a.error", "host.attempt", "z.attempt", "a.attempt"]);
  expect(raw).toBe(failure);
  expect(attempts).toMatchObject([{ status: "failed", usage }]);
  expect(errors).toEqual([{
    eventId: event.id, conversation: event.conversation, purpose: "turn", turnKind: "chat",
    requestId: attempts[0].requestId, attempt: 1, target: "primary", outputStarted: false,
    decision: { action: "stop", reason: "non-retryable" },
    details: { kind: "request", status: 400, diagnostic: { message: "safe" } },
  }]);
  expect(errors[0]).not.toHaveProperty("error");
  expect(reports).toEqual([
    { at: "onModelError", hook: "z.error", error: failure },
    { at: "onModelAttempt", hook: "z.attempt", error: failure },
  ]);
});

it("开关按操作取快照，describe 保留可选过滤，未匹配或停用时不启用用量回调", async () => {
  const seen: string[] = [];
  const enabled: boolean[] = [];
  const meter = observer("meter", [
    { id: "meter.attempt", at: "onModelAttempt", kind: "observe", turnKinds: ["chat"], run() { seen.push("attempt"); } },
    { id: "meter.error", at: "onModelError", kind: "observe", turnKinds: undefined, run() {} },
    { id: "meter.out", at: "onDelivered", kind: "observe", run(message) { seen.push(message.event.id); } },
  ]);
  const agent = setup({ mechanisms: [meter] }, {
    model: { async *stream(request) {
      enabled.push(Boolean(request.reportUsage));
      if (enabled.length === 1) agent.switches.set({ mechanism: "meter" }, false);
      yield* model.stream(request);
    } },
  });
  expect(agent.describe().hooks).toEqual([
    { id: "meter.attempt", owner: "meter", at: "onModelAttempt", kind: "observe", turnKinds: ["chat"] },
    { id: "meter.error", owner: "meter", at: "onModelError", kind: "observe" },
    { id: "meter.out", owner: "meter", at: "onDelivered", kind: "observe" },
  ]);
  const deliver = (id: string, turnKind: string) =>
    agent.dispatch({ ...event, id, turnKind, reply: { to: "deliver" } }).outcome;
  await deliver("first", "chat");
  await deliver("second", "chat");
  await agent.delivery.post(post);
  agent.switches.set({ mechanism: "meter" }, true);
  await deliver("third", "other");
  await agent.delivery.post({ ...post, id: "fourth" });
  expect(enabled).toEqual([true, false, false]);
  expect(seen).toEqual(["attempt", "first", "third", "fourth"]);
});

it("压缩辅助按自身 turnKind 过滤，摘要只通知未过滤的观察者", async () => {
  const all: ModelAttemptInfo[] = [];
  const filtered: ModelAttemptInfo[] = [];
  const errors: Omit<ModelErrorInfo, "error">[] = [];
  const chatErrors: string[] = [];
  const meter = observer("meter", [
    { id: "meter.all", at: "onModelAttempt", kind: "observe", run(info) { all.push(info); } },
    { id: "meter.chat", at: "onModelAttempt", kind: "observe", turnKinds: ["chat"], run(info) { filtered.push(info); } },
    { id: "meter.errors", at: "onModelError", kind: "observe", run(info) { errors.push(info); } },
    { id: "meter.chatErrors", at: "onModelError", kind: "observe", turnKinds: ["chat"],
      run(info) { chatErrors.push(info.requestId); } },
    { id: "meter.main", at: "onCompress", kind: "gate", stage: "main", async run(ctx) {
      const messages: Message[] = [{ role: "user", content: "summary" }];
      await ctx.run({ turnKind: "chat", messages, tools: [] });
      return ctx.complete({ messages });
    } },
  ]);
  let calls = 0;
  const compression: ModelPort = { async *stream(request) {
    if (++calls % 2) throw new ModelRequestError("retry", { kind: "server" });
    yield* model.stream(request);
  } };
  const agent = setup({
    mechanisms: [meter], turnKinds: { chat: { layout: { system: ["recap"] } } },
    compress: { thresholdTokens: 100, keepRecentTurns: 1, automatic: false },
    modelRetry: { primaryAttempts: 2, retryDelayMs: 1 },
  }, { selectCompressionModel: () => compression });
  for (const id of ["a", "b"]) await agent.dispatch({ ...event, id }).outcome;
  expect(await agent.compress.now(event.conversation)).toMatchObject({ ok: true });
  expect(all).toMatchObject([
    { purpose: "turn", auxiliary: false }, { purpose: "turn", auxiliary: false },
    { purpose: "compress", auxiliary: true, turnKind: "chat", status: "failed" },
    { purpose: "compress", auxiliary: true, turnKind: "chat", usage },
    { purpose: "compress", auxiliary: false, status: "failed" },
    { purpose: "compress", auxiliary: false, usage },
  ]);
  expect(filtered).toEqual(all.slice(0, 4));
  expect(errors.map(info => info.requestId)).toEqual([all[2].requestId, all[4].requestId]);
  expect(chatErrors).toEqual([all[2].requestId]);
});

it("只有 deliver 与 post 实际写入才等待投递观察者，异常与修改不会传给后续机制", async () => {
  const messages: DeliveredMessage[] = [];
  const order: string[] = [];
  const reports: HookErrorInfo[] = [];
  const first = observer("z", [{ id: "z.out", at: "onDelivered", kind: "observe", async run(message) {
    await Promise.resolve();
    order.push("z." + message.event.source);
    message.event.source = "changed";
    throw new Error("observer");
  } }]);
  const last = observer("a", [{ id: "a.out", at: "onDelivered", kind: "observe", async run(message) {
    await new Promise<void>(resolve => setImmediate(resolve));
    order.push("a." + message.event.source);
    messages.push(message);
  } }]);
  const agent = setup({ mechanisms: [first, last] }, {
    async onDelivered(message) {
      await Promise.resolve();
      order.push("host");
      message.event.source = "host";
      throw new Error("plug");
    },
    onHookError(info) { reports.push(info); },
  });
  for (const reply of [{ to: "inline" }, { to: "caller" }, { to: "record", kind: "assistant" }] as const) {
    expect((await agent.dispatch({ ...event, id: reply.to, reply }).outcome).kind).toBe("spoke");
  }
  const reply = { to: "deliver", onceKey: "one" } as const;
  const delivered = await agent.dispatch({ ...event, reply }).outcome;
  expect(delivered).toMatchObject({ kind: "spoke", delivered: { messageId: messages[0].messageId } });
  expect(messages[0].event).toEqual({ id: event.id, source: "test", by: "user", turnKind: "chat" });
  expect(await agent.dispatch({ ...event, id: "dup", reply }).outcome).toMatchObject({ delivered: { dropped: "duplicate" } });
  expect(await agent.delivery.post({ ...post, guard: { userSpokeSince: 0 } })).toEqual({ dropped: "stale" });
  const posted = await agent.delivery.post(post);
  expect(posted).toEqual({ messageId: messages[1].messageId });
  expect(messages[1].event).toEqual({ id: post.id, source: "test", by: "self" });
  expect(order).toEqual(["host", "z.test", "a.test", "host", "z.test", "a.test"]);
  expect(reports.map(info => info.hook)).toEqual(["onDelivered", "z.out", "onDelivered", "z.out"]);
});

it("装配拒绝错误的观察种类、过滤条件和 gateOrder", () => {
  const check = (fields: { at: string; turnKinds?: string[]; kind?: string }, gateOrder?: string[]) => () => setup({
    mechanisms: [observer("meter", [{ id: "meter.watch", kind: "observe", run() {}, ...fields } as HookDeclaration])],
    gateOrder,
  });
  expect(check({ at: "onDelivered", turnKinds: ["chat"] })).toThrow(/turnKinds/);
  expect(check({ at: "onModelError", turnKinds: ["unknown"] })).toThrow(/unregistered turn kind/);
  expect(check({ at: "onModelAttempt", turnKinds: [] })).toThrow(/must not be empty/);
  expect(check({ at: "onModelError", kind: "gate" })).toThrow(/observe/);
  expect(check({ at: "onModelAttempt" }, ["meter.watch"])).toThrow(/gateOrder/);
});
