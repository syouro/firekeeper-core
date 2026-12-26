import { expect, it, vi } from "vitest";
import { defineMechanism } from "../src/index.js";
import { historyFixture, refs, row } from "./history-fixture.js";

function forkFixture() {
  const fork = vi.fn();
  const invalidate = vi.fn();
  const notes = defineMechanism({ id: "notes", mount: () => ({
    summaryLifecycle: { fork, invalidate },
    messageKinds: [{ id: "notes.hidden", role: "user", author: "system", model: { as: "exclude" } }],
  }) });
  const { agent, store } = historyFixture({ mechanisms: [notes, refs] });
  const [first, anchor, ref, hidden, orphan, cutoff, last] = store.insertMessages("c", [
    row("first", "a"), row("secret", "b"), row("attached", "b", "refs.item"),
    row("hidden", "h", "notes.hidden"), row("orphan", "a", "refs.item"), row("visible"), row("last"),
  ], 0);
  const summary = { upto: cutoff, content: "first, secret and attached", updatedAt: 1 };
  store.saveSummary("c", summary);
  return { agent, store, fork, invalidate, summary, first, anchor, ref, hidden, orphan, cutoff, last };
}

it("withholds the summary and its mechanism state when summarized rows or attachments are missing", async () => {
  const { agent, fork, invalidate, summary, first, anchor, ref, last } = forkFixture();
  const result = await agent.editHistory("c", edit => [
    edit.fork("omit-first", last, [anchor, ref, last]),
    edit.fork("omit-anchor", last, [first, ref, last]),
    edit.fork("omit-ref", last, [first, anchor, last]),
  ]);
  if (!result.ok) throw new Error("Expected idle conversation");
  for (const child of result.value) {
    expect(child.rebuild).toBe(true);
    expect(agent.compress.summary(child.conversation.id)).toBeUndefined();
  }
  expect([...result.value[1].sourceToTarget.keys()]).toEqual([first, last]);
  expect(agent.compress.summary("c")).toEqual(summary);
  expect(fork).not.toHaveBeenCalled();
  expect(invalidate).not.toHaveBeenCalled();
});

it("remaps a safe summary past omitted excluded, orphan and unsummarized rows", async () => {
  const { agent, fork, invalidate, summary, first, anchor, ref, orphan, last } = forkFixture();
  const result = await agent.editHistory("c", edit => edit.fork("child", last, [first, anchor, ref, orphan, last]));
  if (!result.ok) throw new Error("Expected idle conversation");
  expect(result.value.rebuild).toBe(false);
  expect([...result.value.sourceToTarget.keys()]).toEqual([first, anchor, ref, last]);
  const target = { ...summary, upto: result.value.sourceToTarget.get(last) };
  expect(agent.compress.summary("child")).toEqual(target);
  expect(fork).toHaveBeenCalledExactlyOnceWith({ from: "c", to: "child", source: summary, target });
  expect(invalidate).not.toHaveBeenCalled();
});

it("preserves cutoff equality but rebuilds past the anchor even if the covered tail was deleted", async () => {
  const { agent, store, fork, first, anchor, ref, hidden, cutoff, last, summary } = forkFixture();
  store.saveSummary("c", { ...summary, upto: last, content: "includes deleted tail" });
  store.deleteMessages("c", [cutoff]);
  const ids = [first, anchor, ref, hidden];
  expect(await agent.editHistory("c", edit => edit.fork("overrun", hidden, ids)))
    .toMatchObject({ ok: true, value: { rebuild: true } });
  expect(agent.compress.summary("overrun")).toBeUndefined();
  store.saveSummary("c", { ...summary, upto: hidden + 1 });
  const result = await agent.editHistory("c", edit => edit.fork("equal", hidden, ids));
  if (!result.ok) throw new Error("Expected idle conversation");
  expect(result.value.rebuild).toBe(false);
  expect(agent.compress.summary("equal")?.upto).toBe(result.value.sourceToTarget.get(hidden)! + 1);
  expect(fork).toHaveBeenCalledTimes(1);
});

it("rolls back the entire edit if copying a safe summary fails", async () => {
  const { agent, fork, summary, first, anchor, ref, last } = forkFixture();
  fork.mockImplementation(() => { throw new Error("copy failed"); });
  await expect(agent.editHistory("c", edit => {
    edit.fork("unsafe", last, [last]);
    edit.fork("safe", last, [first, anchor, ref, last]);
  })).rejects.toThrow("copy failed");
  expect(fork).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: "safe" }));
  expect(agent.conversations.get("unsafe")).toBeUndefined();
  expect(agent.conversations.get("safe")).toBeUndefined();
  expect(agent.compress.summary("c")).toEqual(summary);
});

it("cascades accepted, handwritten and legacy context without deleting the next input", async () => {
  const { agent, send, store } = historyFixture();
  await send("a");
  const [a] = agent.timeline.list("c");
  store.insertMessages("c", [row("manual", "job", "refs.item", "self"), row("legacy", undefined, "refs.item")], 0);
  await send("b");
  await Promise.resolve(); // Let the completed turn leave the conversation queue.
  expect(await agent.editHistory("c", edit => edit.deleteMessages([a.id]))).toMatchObject({ ok: true });
  expect(agent.timeline.list("c").map(e => e.message.content)).toEqual(["summary", "hello", "auto", "summary"]);
});

function rounds() {
  const fixture = historyFixture();
  const batch = (event: string) => [
    { role: "assistant", content: "", toolCalls: ["x", "y"].map(id => ({ id, name: "read", args: {} })) },
    { role: "tool", content: "first", toolCallId: "x" },
    { role: "tool", content: "second", toolCallId: "y" },
  ].map(message => ({ kind: message.role, payload: JSON.stringify(message),
    origin: { by: "user" as const, source: "test", event } }));
  const ids = fixture.store.insertMessages("c", [row("A", "a"), ...batch("a"), ...batch("b")], 0);
  return { ...fixture, ids };
}

it("permits separate deletes of an entire batch in one edit, including reused IDs in the next batch", async () => {
  const { agent, ids } = rounds();
  await agent.editHistory("c", edit => {
    for (const id of ids.slice(1, 4)) edit.deleteMessages([id]);
  });
  expect(agent.timeline.list("c").map(e => e.id)).toEqual([ids[0], ...ids.slice(4)]);
  await agent.editHistory("c", edit => edit.deleteMessages());
  expect(agent.timeline.list("c")).toEqual([]);
});

it.each([[1], [2], [3], [2, 3, 4]])("rolls back edits that leave an incomplete round (%i)", async (...indices) => {
  const { agent, ids } = rounds();
  const before = agent.timeline.list("c");
  let completed = false;
  await expect(agent.editHistory("c", edit => {
    edit.replaceText(ids[0], "mutated");
    edit.deleteMessages(indices.map(i => ids[i]));
    completed = true;
  })).rejects.toThrow(/tool round/);
  expect(completed).toBe(true);
  expect(agent.timeline.list("c")).toEqual(before);
});

it("tolerates a legacy split while detecting a new split later in the same conversation", async () => {
  const { agent, ids, store } = rounds();
  store.deleteMessages("c", [ids[2]]);
  const [later] = store.insertMessages("c", [row("unrelated", "later")], 0);
  expect(await agent.editHistory("c", edit => edit.deleteMessages([later]))).toMatchObject({ ok: true });
  expect(agent.timeline.get("c", later)).toBeUndefined();
  await expect(agent.editHistory("c", edit => edit.deleteMessages([ids[6]])))
    .rejects.toThrow(new RegExp(`tool round.*\\b${ids[4]}\\b`));
  expect(agent.timeline.get("c", ids[6])).toBeDefined();
  await expect(agent.editHistory("c", edit => edit.deleteMessages([ids[4]])))
    .rejects.toThrow(new RegExp(`tool round.*${ids[5]}.*${ids[6]}`));
});

it("keeps legacy duplicate calls and orphan receipts from blocking unrelated repairs", async () => {
  const { agent, store } = historyFixture();
  const call = { id: "duplicate", name: "read", args: {} };
  const [, , id] = store.insertMessages("c", [
    { kind: "assistant", payload: JSON.stringify({ role: "assistant", content: "", toolCalls: [call, call] }) },
    { kind: "tool", payload: JSON.stringify({ role: "tool", content: "legacy", toolCallId: "other" }) },
    row("unrelated", "later"),
  ], 0);
  expect(await agent.editHistory("c", edit => edit.deleteMessages([id]))).toMatchObject({ ok: true });
  expect(agent.timeline.get("c", id)).toBeUndefined();
});

it("allows deleting an unknown row under error policy while preserving linked context", async () => {
  const { agent, store, send } = historyFixture({ unregisteredMessageKind: "error" });
  const [a, unknown, ref] = store.insertMessages("c", [
    row("A", "a"), row("legacy", "x", "old.kind"), row("note", "a", "refs.item"),
  ], 0);
  expect(await agent.editHistory("c", edit => edit.deleteMessages([unknown]))).toMatchObject({ ok: true });
  expect(agent.timeline.list("c").map(e => e.id)).toEqual([a, ref]);
  expect(await send("new")).toMatchObject({ kind: "spoke" });
});
