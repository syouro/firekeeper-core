import assert from "node:assert/strict";
import { SqliteStore } from "../../src/adapters/sqlite.js";
import { SystemClock } from "../../src/clock.js";
import { createAgent, defineMechanism, ModelRequestError } from "../../src/index.js";

const mode = process.argv[2];
const store = new SqliteStore(":memory:");
const clock = new SystemClock();
const controller = new AbortController();
const schedule = defineMechanism({
  id: "demo",
  mount: ctx => ({
    timerHandlers: [{ id: "demo.tick", run() { assert.fail("timer fired"); } }],
    exports: ctx.timers,
  }),
});
const calls: string[] = [];
const agent = createAgent({
  turnKinds: { chat: {} }, mechanisms: [schedule],
  modelRetry: {
    primaryAttempts: mode === "retry" ? 2 : 1, fallbackAttempts: 1,
    retryDelayMs: mode === "abort" || mode === "close" ? 60_000 : 1, maxWaitMs: 60_000,
  },
}, {
  store, clock,
  model: { async *stream() {
    calls.push("primary");
    throw new ModelRequestError("busy", { kind: "server" });
  } },
  fallbackModel: { async *stream() {
    calls.push("fallback");
    yield { type: "content", delta: "ok" };
  } },
  onModelError() {
    // 等本轮微任务排好退避定时器，再从外面打断。成功路径不借用额外句柄。
    if (mode === "abort") setImmediate(() => controller.abort());
    if (mode === "close") setImmediate(() => { void agent.close(); });
  },
});

if (mode === "schedule") {
  const timer = agent.use(schedule).set({ key: "later", handler: "demo.tick", schedule: { every: 60_000 } });
  assert.equal(timer.active, true);
  // 刻意保留已排定的周期任务，验证进程能自行退出。
} else {
  const turn = agent.dispatch({
    id: "e", conversation: "test", turnKind: "chat", source: "test", by: "user",
    input: { text: "hello" }, reply: { to: "inline" }, signal: controller.signal,
  });
  const outcome = await turn.outcome;
  if (mode === "abort" || mode === "close") {
    assert.equal(outcome.kind, "failed");
    assert.equal(outcome.reason, "cancelled");
    assert.deepEqual(calls, ["primary"]);
  } else {
    assert.equal(outcome.kind, "spoke");
    assert.equal(outcome.text, "ok");
    assert.deepEqual(calls, mode === "retry" ? ["primary", "primary", "fallback"] : ["primary", "fallback"]);
  }
  await agent.close();
  store.close();
}
process.stdout.write("done");
