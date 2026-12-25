import { expect, it } from "vitest";
import { historyFixture, row } from "./history-fixture.js";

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
