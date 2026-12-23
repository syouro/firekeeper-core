import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite-store.js";
import { FrozenClock } from "../src/clock.js";
import { createAgent, defineMechanism, type Mechanism } from "../src/index.js";

const cleanup: (() => Promise<void>)[] = [];

function setup(...mechanisms: Mechanism<unknown>[]) {
  const store = new SqliteStore(":memory:");
  const agent = createAgent({ mechanisms }, {
    store, clock: new FrozenClock(0), model: { async *stream() { throw new Error("unexpected request"); } },
  });
  cleanup.push(async () => {
    try { await agent.close(); } finally { store.close(); }
  });
  return agent;
}

afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

it("宿主按实例取出同一份类型化导出，多次读取不重新 mount", () => {
  const mount = vi.fn(() => ({ exports: { count: 0 } }));
  const counter = defineMechanism({ id: "counter", mount });
  const a = setup(counter);
  const b = setup(counter);
  const value = a.use(counter);
  expectTypeOf(value).toEqualTypeOf<{ count: number }>();
  expect(value).toBe(mount.mock.results[0].value.exports);
  expect(a.use(counter)).toBe(value);
  expect(b.use(counter)).not.toBe(value);
  expect(mount).toHaveBeenCalledTimes(2);
});

it("宿主区分未装配、同名异对象和缺少导出，机制间仍按 needs 的 id 读取", () => {
  const original = defineMechanism({ id: "source", mount: () => ({ exports: false }) });
  const other = defineMechanism({ id: "source", mount: () => ({ exports: 123 }) });
  const consumer = defineMechanism({
    id: "consumer", needs: [original], mount: ctx => ({ exports: ctx.use(other) }),
  });
  const empty = defineMechanism({ id: "empty", mount: () => ({}) });
  const agent = setup(original, consumer, empty);
  expect(agent.use(original)).toBe(false);
  expect(agent.use(consumer)).toBe(false);
  expect(() => agent.use({ ...original, id: "missing" })).toThrow(/missing.*not mounted/);
  expect(() => agent.use(other)).toThrow(/source.*does not match the mounted object/);
  expect(() => agent.use(empty)).toThrow(/empty.*has no exports/);
});

it.each([false, true])("关闭开始后拒绝宿主读取（有 onClose=%s）", async withHook => {
  const mech = defineMechanism({
    id: "source", mount: () => ({ exports: 0, onClose: withHook ? () => {} : undefined }),
  });
  const agent = setup(mech);
  const done = agent.close();
  expect(() => agent.use(mech)).toThrow("Agent is closed");
  await done;
  expect(() => agent.use(mech)).toThrow("Agent is closed");
});
