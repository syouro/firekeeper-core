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
