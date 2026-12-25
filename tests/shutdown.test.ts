import { expect, it } from "vitest";
import { FrozenClock } from "../src/clock.js";
import { SqliteStore } from "../src/adapters/sqlite.js";
import { createAgent, defineMechanism } from "../src/index.js";
import { assemble } from "./assembly-fixture.js";

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

it("aborts active tools and waits for their cleanup and turn finalization before closing resources", async () => {
  const entered = barrier(), resume = barrier();
  const order: string[] = [];
  const feature = defineMechanism({ id: "pool", mount: () => ({
    tools: [{ name: "query", turnKinds: ["chat"], description: "Read data", parameters: {},
      async execute(_, { signal }) {
        signal!.addEventListener("abort", () => order.push("abort"), { once: true });
        entered.release();
        await resume.wait;
        order.push("tool");
        return { content: "finished" };
      } }],
    hooks: [{ id: "pool.turn", at: "afterTurn", kind: "observe", turnKinds: ["chat"],
      run() { order.push("turn"); } }],
    onClose() { order.push("pool"); },
  }) });
  const { agent, send } = assemble({ turnKinds: { chat: {} }, mechanisms: [feature] }, {
    model: { async *stream() { yield { type: "tool_call", call: { id: "a", name: "query", args: {} } }; } },
  });
  const outcome = send();
  await entered.wait;
  const closing = agent.close();
  try {
    expect(order).toEqual(["abort"]);
    expect(() => send()).toThrow("Agent is closed");
    await new Promise(resolve => setImmediate(resolve));
    expect(order).toEqual(["abort"]);
  } finally { resume.release(); }
  await closing;
  expect(await outcome).toMatchObject({ kind: "failed", reason: "cancelled" });
  expect(order).toEqual(["abort", "tool", "turn", "pool"]);
});

it("stops scheduling and drains a pending timer before closing its owner", async () => {
  const clock = new FrozenClock(0);
  const resume = barrier();
  const order: string[] = [];
  const feature = defineMechanism({ id: "demo", mount: ({ timers }) => ({
    exports: timers,
    timerHandlers: [{ id: "demo.tick", async run({ signal }) {
      signal.addEventListener("abort", () => order.push("abort"));
      await resume.wait;
      order.push("timer");
    } }],
    onClose() { order.push("closed"); },
  }) });
  const { agent } = assemble({ mechanisms: [feature] }, { clock });
  const timers = agent.use(feature);
  const spec = { key: "t", handler: "demo.tick", schedule: { at: 1 } };
  timers.set(spec);
  clock.advance(1);
  expect(agent.timers.inFlight()).toBe(1);
  const closing = agent.close();
  try {
    expect(() => timers.set(spec)).toThrow("Agent is closed");
    expect(() => agent.timers.resume()).toThrow("Agent is closed");
    await Promise.resolve();
    expect(order).toEqual(["abort"]);
  } finally { resume.release(); }
  await closing;
  expect(order).toEqual(["abort", "timer", "closed"]);
  expect(agent.timers.inFlight()).toBe(0);
});

it("rejects dispatch throughout async shutdown and closes dependents first exactly once", async () => {
  const entered = barrier(), resume = barrier();
  const order: string[] = [];
  const provider = defineMechanism({ id: "provider", mount: () => ({
    onClose() { order.push("provider"); },
  }) });
  const dependent = defineMechanism({ id: "dependent", needs: [provider], mount: () => ({
    async onClose() {
      order.push("dependent");
      entered.release();
      await resume.wait;
      order.push("released");
    },
  }) });
  const { agent, send } = assemble({ mechanisms: [provider, dependent], turnKinds: { chat: {} } });
  const closing = agent.close();
  await entered.wait;
  try {
    expect(agent.close()).toBe(closing);
    expect(() => send()).toThrow("Agent is closed");
    expect(order).toEqual(["dependent"]);
  } finally { resume.release(); }
  await closing;
  expect(order).toEqual(["dependent", "released", "provider"]);
  expect(agent.close()).toBe(closing);
});

it("refuses delivery and timer changes from inside onClose", async () => {
  const feature = defineMechanism({ id: "demo", mount: ({ timers }) => ({
    timerHandlers: [{ id: "demo.tick", run() {} }],
    async onClose() {
      await expect(agent.delivery.post({
        id: "final", by: "system", source: "test", conversation: "c", content: "bye",
      })).rejects.toThrow("Agent is closed");
      expect(() => timers.set({ key: "t", handler: "demo.tick", schedule: { at: 10 } })).toThrow("Agent is closed");
      expect(() => timers.cancel("t")).toThrow("Agent is closed");
    },
  }) });
  const { agent } = assemble({ mechanisms: [feature] });
  await agent.close();
  expect(agent.timeline.list("c")).toEqual([]);
});

it("reports every failing close hook and preserves the first failure across repeated closes", async () => {
  const errors: string[] = [];
  const store = new SqliteStore(":memory:");
  try {
    const agent = createAgent({ mechanisms: ["a", "b"].map(id => defineMechanism({
      id, mount: () => ({ onClose() { throw new Error(id); } }),
    })) }, {
      store, clock: new FrozenClock(0), model: { async *stream() {} },
      onHookError(info) { errors.push(info.hook); },
    });
    const closing = agent.close();
    await expect(closing).rejects.toThrow("b");
    expect(agent.close()).toBe(closing);
    expect(errors).toEqual(["b", "a"]);
  } finally { store.close(); }
});
