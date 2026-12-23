import { expect, it, vi } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite.js";
import { FrozenClock } from "../src/clock.js";
import { createAgent, defineMechanism, type TurnDiagnostic, type TurnEvent, type TurnKindDeclaration } from "../src/index.js";

const cases: [string, TurnKindDeclaration, boolean, boolean][] = [
  ["chat", {}, true, true],
  ["group-chat", {}, false, true],
  ["work", {}, false, false],
  ["work", { allowSpokeCommit: true }, true, false],
  ["work", { allowDynamicFallback: true }, false, true],
  ["chat", { allowSpokeCommit: false, allowDynamicFallback: false }, false, false],
  ["group-chat", { allowSpokeCommit: true, allowDynamicFallback: false }, true, false],
];

it.each(cases)("%s 的提交与动态备用分别按 %j 生效", async (turnKind, declaration, commit, fallback) => {
  const store = new SqliteStore(":memory:");
  const selectFallbackModel = vi.fn(() => undefined);
  const available: boolean[] = [];
  const wrote = vi.fn(() => undefined);
  const feature = defineMechanism({
    id: "test", mount: () => ({
      prompts: [{ key: "test.save", title: "save", purpose: "test", level: "green", default: "save", placeholders: [] }],
      tools: [{
        name: "save", descriptionKey: "test.save", turnKinds: [turnKind], parameters: { type: "object" },
        async execute(_args, ctx) {
          available.push(Boolean(ctx.onSpokeCommit));
          ctx.onSpokeCommit?.(wrote);
          return { content: "ok" };
        },
      }],
    }),
  });
  const agent = createAgent({ mechanisms: [feature], turnKinds: { [turnKind]: declaration } }, {
    store, clock: new FrozenClock(0), selectFallbackModel,
    readModelRetry: () => ({ primaryAttempts: 1, fallbackAttempts: 1 }),
    model: { async *stream({ messages }) {
      if (messages.at(-1)?.role === "tool") yield { type: "content", delta: "done" };
      else yield { type: "tool_call", call: { id: "call", name: "save", args: {} } };
    } },
  });
  try {
    const event: TurnEvent = {
      id: "user", conversation: "demo", turnKind, by: "user", source: "test",
      input: { text: "save" }, reply: { to: "inline" },
    };
    const events: TurnEvent[] = [
      event, { ...event, id: "self", by: "self" }, { ...event, id: "caller", reply: { to: "caller" } },
    ];
    for (const input of events) {
      expect(await agent.dispatch(input, { stream: false }).outcome).toMatchObject({ kind: "spoke" });
    }
    expect(available).toEqual([commit, false, false]);
    expect(wrote).toHaveBeenCalledTimes(commit ? 1 : 0);
    expect(selectFallbackModel).toHaveBeenCalledTimes(fallback ? 2 : 0);
    expect(agent.describe().turnKinds).toMatchObject([{
      id: turnKind, allowSpokeCommit: commit, allowDynamicFallback: fallback,
    }]);
  } finally {
    await agent.close();
    store.close();
  }
});

it.each(["allowSpokeCommit", "allowDynamicFallback"])("启动时拒绝非布尔值 %s", key => {
  const store = new SqliteStore(":memory:");
  try {
    expect(() => createAgent({ turnKinds: { work: { [key]: "false" } } }, {
      model: { async *stream() {} }, clock: new FrozenClock(0), store,
    })).toThrow(key);
  } finally { store.close(); }
});

it.each(["reading image settings", "beginOperation"])("pairs turn diagnostics and closes the stream when %s fails", async phase => {
  const store = new SqliteStore(":memory:");
  const failure = new Error("startup failed");
  const finish = vi.fn();
  const diagnostics: TurnDiagnostic[] = [];
  const beginOperation = vi.fn(() => finish);
  if (phase === "beginOperation") beginOperation.mockImplementationOnce(() => { throw failure; });
  const stream = vi.fn(async function* () { yield { type: "content" as const, delta: "ok" }; });
  const agent = createAgent({ turnKinds: { chat: {} } }, {
    store, clock: new FrozenClock(0), model: { stream },
    onTurnDiagnostic: info => diagnostics.push(info), beginOperation,
  });
  try {
    const event: TurnEvent = {
      id: "first", conversation: "demo", turnKind: "chat", by: "user", source: "test",
      input: { text: "hello" }, reply: { to: "inline" },
    };
    if (phase === "reading image settings") vi.spyOn(store, "readKv").mockImplementationOnce(() => { throw failure; });
    const turn = agent.dispatch(event);
    await expect(turn.outcome).resolves.toMatchObject({ kind: "failed", reason: "internal", error: failure.message });
    const chunks = [];
    for await (const chunk of turn.stream) chunks.push(chunk);
    expect(chunks).toEqual([{ type: "done" }]);
    expect(diagnostics).toMatchObject([
      { phase: "started", eventId: "first", conversation: "demo", turnKind: "chat", source: "test" },
      { phase: "settled", eventId: "first", conversation: "demo", outcome: "failed", reason: "internal" },
    ]);
    expect(agent.conversations.get("demo")).toBeUndefined();
    expect(stream).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
    expect((await agent.dispatch({ ...event, id: "second" }).outcome).kind).toBe("spoke");
    expect(finish).toHaveBeenCalledOnce();
  } finally {
    await agent.close();
    store.close();
  }
});
