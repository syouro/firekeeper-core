import { expect, it, vi } from "vitest";
import { defineMechanism, type CompressBeforeResult, type CompressContext, type CompressObserveContext } from "../src/index.js";
import { historyFixture, refs, row } from "./history-fixture.js";

const rebuild = { rebuild: true } as const;
const key = { owner: "memo", key: "active" };

function fixture() {
  const order: string[] = [];
  const onHookError = vi.fn();
  const invalidate = vi.fn((_conversation: string, _revisions: boolean) => {
    order.push("invalidate");
    store.deleteKv("agent", key);
  });
  const second = vi.fn(() => { order.push("second"); });
  const beforeCommit = vi.fn(() => {
    order.push("before commit");
    store.writeKv("agent", key, "new", 2);
  });
  const mainCommit = vi.fn(() => { order.push("main commit"); });
  const before = vi.fn((_ctx: CompressContext): CompressBeforeResult => {
    order.push("before");
    return { commit: beforeCommit };
  });
  const main = vi.fn(async (_ctx: CompressContext) => {
    order.push("main");
    return { content: "rebuilt", commit: mainCommit };
  });
  const observe = vi.fn((_ctx: CompressObserveContext) => { order.push("observe"); });
  const memo = defineMechanism({ id: "memo", mount: () => ({
    summaryLifecycle: { invalidate },
    hooks: [
      { id: "memo.before", at: "onCompress", kind: "gate", stage: "before", run: before },
      { id: "memo.main", at: "onCompress", kind: "gate", stage: "main", run: main },
      { id: "memo.observe", at: "onCompress", kind: "observe", run: observe },
    ],
  }) });
  const more = defineMechanism({ id: "more", mount: () => ({
    summaryLifecycle: { invalidate: second },
    messageKinds: [{ id: "more.hidden", role: "user", author: "system", model: { as: "exclude" } }],
  }) });
  const { agent, store, requests } = historyFixture({
    mechanisms: [memo, more, refs], gateOrder: ["memo.before"], offload: { autoMinChars: 10 },
  }, { onHookError });
  const [first, , last] = store.insertMessages("c", [row("original"), row("next"), row("recent")], 0);
  const original = { upto: last, content: "old summary", updatedAt: 1 };
  store.saveSummary("c", original);
  store.writeKv("agent", key, "old", 1);
  store.saveConversationUsage("c", { inputTokens: 10, outputTokens: 2, updatedAt: 1 });
  const revisions = () => store.sql.all("SELECT content FROM summary_revisions WHERE conversation_id = 'c' ORDER BY id");
  return { agent, store, requests, order, before, main, beforeCommit, mainCommit, observe, invalidate,
    second, onHookError, revisions, first, last, original };
}

it("rebuilds from the start and commits lifecycle changes, revisions and hook writes in order", async () => {
  const f = fixture();
  const { agent, store } = f;
  expect(await agent.compress.now("c")).toEqual({ ok: false, reason: "nothing-to-compress" });
  expect(agent.compress.canRebuildFromStoredRows("c")).toBe(true);
  expect(f.order).toEqual([]);
  f.mainCommit.mockImplementationOnce(() => {
    f.order.push("main commit");
    expect(store.loadSummary("c")?.content).toBe("rebuilt");
    expect(store.readKv("agent", key)).toBe("new");
  });
  expect(await agent.compress.now("c", rebuild)).toEqual({ ok: true });
  expect(f.order).toEqual(["before", "main", "invalidate", "second", "before commit", "main commit", "observe"]);
  expect(f.invalidate).toHaveBeenCalledExactlyOnceWith("c", false);
  expect(f.second).toHaveBeenCalledTimes(1);
  for (const hook of [f.before, f.main, f.observe]) {
    expect(hook.mock.calls[0][0].rebuild).toBe(true);
    expect(hook.mock.calls[0][0]).not.toHaveProperty("previous");
  }
  expect(f.main.mock.calls[0][0].slice.map(e => e.message.content)).toEqual(["original", "next"]);
  expect(f.revisions()).toEqual([{ content: "old summary" }]);
  expect(store.loadConversationUsage("c")).toBeUndefined();
  expect(store.loadSummary("c")).toMatchObject({ upto: f.last, content: "rebuilt" });
  expect(f.onHookError).not.toHaveBeenCalled();
});

it.each(["gate", "model", "invalidate", "async invalidate", "async commit", "commit", "abort", "abort in commit"])(
  "preserves the active summary, mechanism writes, revisions and usage on %s failure", async failure => {
    const f = fixture();
    const ctrl = new AbortController();
    const fail = () => { throw new Error("failure"); };
    if (failure === "gate") f.before.mockImplementationOnce(() => ({ cancel: true }));
    if (failure === "model") f.main.mockRejectedValueOnce(new Error("model"));
    if (failure === "invalidate") f.second.mockImplementationOnce(fail);
    if (failure === "async invalidate") f.second.mockImplementationOnce(async () => {});
    if (failure === "async commit") f.beforeCommit.mockImplementationOnce(async () => {});
    if (failure === "commit") f.mainCommit.mockImplementationOnce(fail);
    if (failure === "abort") f.main.mockImplementationOnce(async () => {
      ctrl.abort(new Error("stop"));
      return { content: "cancelled", commit: f.mainCommit };
    });
    if (failure === "abort in commit") f.mainCommit.mockImplementationOnce(() => { ctrl.abort(new Error("stop")); });
    const pending = f.agent.compress.now("c", { ...rebuild, signal: ctrl.signal });
    if (failure.startsWith("abort")) await expect(pending).rejects.toThrow("stop");
    else expect(await pending).toEqual({ ok: false, reason: "failed" });
    expect(f.store.loadSummary("c")).toEqual(f.original);
    expect(f.store.readKv("agent", key)).toBe("old");
    expect(f.store.loadConversationUsage("c")?.inputTokens).toBe(10);
    expect(f.revisions()).toEqual([]);
    expect(f.observe).not.toHaveBeenCalled();
  });

it("detects a changed version before invalidating, even with identical cutoff and timestamp", async () => {
  const f = fixture();
  const newer = { ...f.original, content: "concurrent change" };
  f.main.mockImplementationOnce(async () => {
    expect(f.agent.compress.summary("c")).toEqual(f.original);
    f.store.saveSummary("c", newer);
    return { content: "loser", commit: f.mainCommit };
  });
  expect(await f.agent.compress.now("c", rebuild)).toEqual({ ok: false, reason: "failed" });
  expect(f.store.loadSummary("c")).toEqual(newer);
  expect(f.invalidate).not.toHaveBeenCalled();
  expect(f.beforeCommit).not.toHaveBeenCalled();
});

it("allows guarded observer replacement without repeating invalidation or rolling back on observer failure", async () => {
  const f = fixture();
  f.observe.mockImplementationOnce(ctx => {
    ctx.replaceSummary!({ content: "refined" });
    throw new Error("observer");
  });
  expect(await f.agent.compress.now("c", rebuild)).toEqual({ ok: true });
  expect(f.store.loadSummary("c")?.content).toBe("refined");
  expect(f.invalidate).toHaveBeenCalledTimes(1);
  expect(f.revisions()).toEqual([{ content: "old summary" }, { content: "rebuilt" }]);
  expect(f.onHookError).toHaveBeenCalledWith(expect.objectContaining({ hook: "memo.observe" }));
});

it("reports a committed rebuild when an observer aborts", async () => {
  const f = fixture();
  const ctrl = new AbortController();
  const onProgress = vi.fn();
  f.observe.mockImplementationOnce(() => { ctrl.abort(new Error("late")); });
  await expect(f.agent.compress.now("c", { ...rebuild, signal: ctrl.signal, onProgress })).rejects.toThrow("late");
  expect(onProgress).toHaveBeenLastCalledWith("end", true);
  expect(f.store.loadSummary("c")?.content).toBe("rebuilt");
});

it("can build the missing recap of a selective fork using only copied rows", async () => {
  const f = fixture();
  const { agent } = f;
  expect(await agent.editHistory("c", edit => edit.fork("partial", f.last, [f.first, f.last])))
    .toMatchObject({ ok: true, value: { rebuild: true } });
  expect(agent.compress.canRebuildFromStoredRows("partial")).toBe(true);
  expect(await agent.compress.now("partial", rebuild)).toEqual({ ok: true });
  expect(f.main.mock.calls[0][0].slice.map(e => e.message.content)).toEqual(["original"]);
  expect(f.invalidate).toHaveBeenCalledExactlyOnceWith("partial", false);
  expect(agent.compress.summary("c")).toEqual(f.original);
});

it("refuses a view fork with an inherited recap even if its visible suffix is long enough", async () => {
  const f = fixture();
  await f.agent.conversations.fork("c", { id: "child" });
  f.store.insertMessages("child", [row("new")], 1);
  expect(f.agent.compress.canRebuildFromStoredRows("child")).toBe(false);
  expect(await f.agent.compress.now("child", rebuild)).toEqual({ ok: false, reason: "not-rebuildable" });
  expect(f.store.loadSummary("child")).toMatchObject({ content: "old summary", upto: 0 });
  expect(f.order).toEqual([]);
});

it.each(["prefix", "incremental", "observer"] as const)("protects the inherited recap after %s changes its cutoff", async path => {
  const f = fixture();
  const { agent, store } = f;
  await agent.conversations.fork("c", { id: "kid" });
  store.insertMessages("kid", [row("four"), row("five")], 1);
  if (path !== "prefix") {
    if (path === "observer") f.observe.mockImplementationOnce(ctx => { ctx.replaceSummary!({ content: "refined" }); });
    expect(await agent.compress.now("kid")).toEqual({ ok: true });
    expect(f.main.mock.calls[0][0].previous?.content).toBe("old summary");
    expect(store.loadSummary("kid")?.content).toBe(path === "observer" ? "refined" : "rebuilt");
  }
  const ids = agent.timeline.list("kid").map(entry => entry.id);
  expect(await agent.editHistory("kid", edit => edit.fork("grand", ids.at(-1)!, ids)))
    .toMatchObject({ ok: true, value: { rebuild: false } });
  const before = [...f.order];
  for (const id of ["kid", "grand"]) {
    const summary = store.loadSummary(id)!;
    if (id === "grand" || path !== "prefix") expect(summary.upto).toBeGreaterThan(0);
    expect(agent.compress.canRebuildFromStoredRows(id)).toBe(false);
    expect(await agent.compress.now(id, rebuild)).toEqual({ ok: false, reason: "not-rebuildable" });
    expect(store.loadSummary(id)).toEqual(summary);
    expect(summary.inherited).toBe(true);
  }
  expect(f.order).toEqual(before);
  expect(store.loadSummary("c")).toEqual(f.original);

  // Explicit invalidation discards the inherited content. Archive rows must not block a fresh recap.
  expect(await agent.editHistory("kid", edit => edit.invalidateSummary(false))).toEqual({ ok: true, value: undefined });
  expect(agent.compress.canRebuildFromStoredRows("kid")).toBe(true);
  expect(await agent.compress.now("kid", rebuild)).toEqual({ ok: true });
  expect(store.loadSummary("kid")).not.toHaveProperty("inherited");
  expect(agent.compress.canRebuildFromStoredRows("grand")).toBe(false);
});

it("recognizes legacy zero cutoffs returned by custom stores before remapping or advancing them", async () => {
  const { agent, store } = fixture();
  const load = store.loadSummary.bind(store);
  vi.spyOn(store, "loadSummary").mockImplementation(id => {
    const summary = load(id);
    if (id === "c" && summary?.upto === 0) return { upto: 0, content: summary.content, updatedAt: summary.updatedAt };
    return summary;
  });
  store.saveSummary("c", { upto: 0, content: "inherited", updatedAt: 0 });
  expect(agent.compress.canRebuildFromStoredRows("c")).toBe(false);
  expect(await agent.compress.now("c", rebuild)).toEqual({ ok: false, reason: "not-rebuildable" });
  const ids = agent.timeline.list("c").map(entry => entry.id);
  expect(await agent.editHistory("c", edit => edit.fork("prefix", ids.at(-1)!, ids)))
    .toMatchObject({ ok: true, value: { rebuild: false } });
  expect(await agent.compress.now("c")).toEqual({ ok: true });
  for (const id of ["c", "prefix"]) {
    expect(store.loadSummary(id)).toMatchObject({ inherited: true });
    expect(agent.compress.canRebuildFromStoredRows(id)).toBe(false);
  }
});

it("checks the inherited flag in the summary version before committing a rebuild", async () => {
  const f = fixture();
  f.main.mockImplementationOnce(async () => {
    f.store.saveSummary("c", { ...f.original, inherited: true });
    return { content: "local only", commit: f.mainCommit };
  });
  expect(await f.agent.compress.now("c", rebuild)).toEqual({ ok: false, reason: "failed" });
  expect(f.store.loadSummary("c")).toEqual({ ...f.original, inherited: true });
  expect(f.invalidate).not.toHaveBeenCalled();
});

it.each(["no cutoff", "excluded slice"])("skips rebuilds with %s without invoking model or hooks", async scenario => {
  const f = fixture();
  f.store.deleteMessages("c");
  if (scenario === "excluded slice") {
    f.store.insertMessages("c", [row("hidden", "a", "more.hidden"), row("wait", "w", "refs.wait"), row("a"), row("b")], 0);
  }
  expect(f.agent.compress.canRebuildFromStoredRows("c")).toBe(false);
  expect(await f.agent.compress.now("c", rebuild)).toEqual({ ok: false, reason: "nothing-to-compress" });
  expect(f.order).toEqual([]);
  expect(f.requests).toEqual([]);
  expect(f.store.loadSummary("c")).toEqual(f.original);
  expect(f.revisions()).toEqual([]);
});

it("uses the normal unseen and anchor barriers and offloads only the projected material", async () => {
  const f = fixture();
  f.store.deleteMessages("c");
  const content = "large tool receipt";
  const [, , anchor] = f.store.insertMessages("c", [
    row("first"), { kind: "tool", payload: JSON.stringify({ role: "tool", content, toolCallId: "x" }) },
    row("anchor", "a"), row("pending", "p", "refs.wait"), row("linked", "a", "refs.item"), row("latest"),
  ], 0);
  expect(await f.agent.compress.now("c", rebuild)).toEqual({ ok: true });
  const ctx = f.main.mock.calls[0][0];
  expect(ctx.upto).toBe(anchor);
  expect(ctx.material[1].content).not.toContain(content);
  expect(ctx.slice[1].message.content).toBe(content);
});

it("uses the fresh default prompt, refreshes recap and plans again after queued input", async () => {
  const { agent, store, send, requests } = historyFixture();
  const [id] = store.insertMessages("c", [row("source")], 0);
  store.saveSummary("c", { upto: id + 1, content: "obsolete".repeat(100), updatedAt: 0 });
  expect(agent.compress.canRebuildFromStoredRows("c")).toBe(false);
  const turn = send("new");
  const queued = agent.compress.now("c", rebuild);
  await turn;
  expect(await queued).toEqual({ ok: true });
  expect(JSON.stringify(requests.at(-1))).toContain("source");
  expect(JSON.stringify(requests.at(-1))).not.toContain("obsolete");
  expect(agent.compress.summary("c")?.content).toBe("summary");
  const before = agent.context.ledger("c")!.systemChars;
  await send("after");
  expect(agent.context.ledger("c")!.systemChars).toBeLessThan(before);
});
