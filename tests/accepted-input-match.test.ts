import { expect, it } from "vitest";
import { createAgent, matchesAcceptedInput } from "../src/index.js";
import type { AcceptedInputRef, TimelineEntry, TurnEvent } from "../src/index.js";
import { SqliteStore } from "../src/adapters/sqlite-store.js";
import { FrozenClock } from "../src/clock.js";

const reference: Readonly<AcceptedInputRef> = Object.freeze({
  id: "original", conversation: "main", messageId: 1, acceptedAt: 1000,
});
const entry: TimelineEntry = Object.freeze({
  id: 1, conversation: "main", createdAt: 1000, kind: "user",
  message: Object.freeze({ role: "user", content: "合成输入" }),
  origin: Object.freeze({ by: "user", event: "original", source: "test" }),
});

it("40 T03 公开校验收窄缺行类型，不修改冻结行或引用", () => {
  const before = structuredClone({ entry, reference });
  const maybeEntry: TimelineEntry | undefined = [entry].find(row => row.id === reference.messageId);
  expect(matchesAcceptedInput(maybeEntry, reference, "main")).toBe(true);
  if (!matchesAcceptedInput(maybeEntry, reference, "main")) throw new Error("应当匹配");
  expect(maybeEntry.message.content).toBe("合成输入");
  expect({ entry, reference }).toEqual(before);
});

const invalid: [string, TimelineEntry | undefined, Readonly<AcceptedInputRef>, string][] = [
  ["预期会话", entry, reference, "other"],
  ["引用会话", entry, { ...reference, conversation: "other" }, "main"],
  ["行会话", { ...entry, conversation: "other" }, reference, "main"],
  ["id", { ...entry, id: 2 }, reference, "main"],
  ["createdAt", { ...entry, createdAt: 1001 }, reference, "main"],
  ["kind", { ...entry, kind: "assistant" }, reference, "main"],
  ["role", { ...entry, message: { role: "assistant", content: "合成输入" } }, reference, "main"],
  ["origin.by", { ...entry, origin: { by: "self", event: "original", source: "test" } }, reference, "main"],
  ["origin.event", { ...entry, origin: { by: "user", event: "retry", source: "test" } }, reference, "main"],
  ["缺行", undefined, reference, "main"],
  ["缺origin", { ...entry, origin: undefined }, reference, "main"],
];

it.each(invalid)("40 T02 T03 单独失配或缺失应拒绝：%s", (_field, row, ref, conversation) => {
  expect(matchesAcceptedInput(row, ref, conversation)).toBe(false);
});

it("40 T01 T04 原生接纳行及安全重试沿用原引用匹配", async () => {
  const store = new SqliteStore(":memory:");
  const clock = new FrozenClock(1000);
  let shouldFail = true;
  const agent = createAgent({ turnKinds: { chat: {} } }, {
    store, clock,
    model: { async *stream() {
      if (shouldFail) throw new Error("首次模型失败");
      yield { type: "content", delta: "完成" };
    } },
  });
  const event: TurnEvent = {
    id: "original", by: "user", source: "test", conversation: "main", turnKind: "chat",
    input: { text: "合成输入" }, reply: { to: "inline" },
  };
  try {
    const first = await agent.dispatch(event).outcome;
    expect(first.kind).toBe("failed");
    const ref = first.acceptedInput;
    if (!ref) throw new Error("缺少原生引用");
    const row = agent.timeline.get(ref.conversation, ref.messageId);
    expect(matchesAcceptedInput(row, ref, "main")).toBe(true);
    shouldFail = false;
    clock.advance(5000);
    const retried = await agent.dispatch({ ...event, id: "retry" }, { retryOf: "original" }).outcome;
    expect(retried.kind).toBe("spoke");
    expect(retried.acceptedInput).toEqual(ref);
    expect(matchesAcceptedInput(row, ref, "main")).toBe(true);
    expect(matchesAcceptedInput(row, { ...ref, id: "retry", acceptedAt: clock.now() }, "main")).toBe(false);
  } finally {
    await agent.close();
    store.close();
  }
});
