import { defineMechanism } from "../src/index.js";
import { expect, it, vi } from "vitest";
import { historyFixture, refs, row } from "./history-fixture.js";

it("checks each event before grouping adjacent references and isolates warning failures", async () => {
  const onWarning = vi.fn(() => { throw new Error("observer"); });
  const { store, requests, send } = historyFixture({}, { onWarning });
  const [first, , , bad] = store.insertMessages("c", [
    row("alone", "a", "refs.item"), row("B", "b"), row("ok", "b", "refs.item"),
    row("wrong", "a", "refs.item"), row("also", "b", "refs.item"),
  ], 0);
  expect(await send("new")).toMatchObject({ kind: "spoke" });
  expect(requests[0].map(m => m.content)).toEqual(["B[ok,also]", "hello[auto]"]);
  for (const messageId of [first, bad]) expect(onWarning).toHaveBeenCalledWith(expect.objectContaining({
    code: "ORPHAN_APPEND_TO_USER", conversation: "c", messageId, kind: "refs.item",
  }));
});

it("keeps the accepted ID on retry even with a new event ID", async () => {
  const inputs: unknown[] = [];
  const { agent, send, warnings } = historyFixture({}, { model: { async *stream({ messages }) {
    inputs.push(messages[0].content);
    if (inputs.length === 1) throw new Error("offline");
    yield { type: "content", delta: "ok" };
  } } });
  expect(await send("original")).toMatchObject({ kind: "failed", reason: "model" });
  expect(await send("retry", "original")).toMatchObject({ kind: "spoke", acceptedInput: { id: "original" } });
  expect(inputs).toEqual(["hello[auto]", "hello[auto]"]);
  expect(agent.timeline.list("c", { kinds: ["refs.item"] })).toHaveLength(1);
  expect(warnings).toEqual([]);
});

it("attaches legacy and handwritten mechanism rows to the nearest visible user", async () => {
  const { agent, store, requests, send, warnings } = historyFixture();
  store.insertMessages("c", [row("legacy"), row("old", "x", "refs.item"), row("B", "b"), row("anon", undefined, "refs.item")], 0);
  agent.use(refs).append("c", { kind: "refs.item", content: "job", origin: { by: "system", source: "test", event: "job-1" } });
  await send("new");
  expect(requests[0].map(m => m.content)).toEqual(["legacy[old]", "B[anon,job]", "hello[auto]"]);
  expect(warnings).toEqual([]);
});

it("keeps orphans out of the actual summarizer request and compression boundary", async () => {
  const { agent, store, requests, warnings } = historyFixture();
  const [, barrier] = store.insertMessages("c", [
    row("A", "a"), row("pending", "p", "refs.wait"), row("secret", "b", "refs.item"), row("B", "b"),
  ], 0);
  expect(await agent.compress.now("c")).toMatchObject({ ok: true });
  expect(agent.compress.summary("c")?.upto).toBe(barrier);
  expect(JSON.stringify(requests[0])).not.toContain("secret");
  expect(warnings[0].code).toBe("ORPHAN_APPEND_TO_USER");
});

it("preserves a valid anchor across an unseen barrier and excludes orphan summary material", async () => {
  const { agent, store, requests } = historyFixture();
  const [, , , anchor] = store.insertMessages("c", [
    row("A", "a"), row("allowed", "a", "refs.item"), row("secret", "b", "refs.item"),
    row("B", "b"), row("pending", "p", "refs.wait"), row("linked", "b", "refs.item"), row("C", "c"),
  ], 0);
  await agent.compress.now("c");
  expect(agent.compress.summary("c")?.upto).toBe(anchor);
  expect(JSON.stringify(requests[0])).toContain("allowed");
  expect(JSON.stringify(requests[0])).not.toMatch(/secret|linked/);
});

it("omits orphan rows from both forks and avoids rebinding a selectively omitted anchor", async () => {
  const { agent, store } = historyFixture();
  const [a, b, ref, bad, c] = store.insertMessages("c", [
    row("A", "a"), row("B", "b"), row("legacy", undefined, "refs.item"), row("wrong", "a", "refs.item"), row("C", "c"),
  ], 0);
  await agent.conversations.fork("c", { id: "child" });
  await agent.editHistory("c", edit => edit.fork("prefix", c, [a, ref, bad, c]));
  const contents = (id: string) => agent.timeline.list(id).map(r => r.message.content);
  expect(contents("child")).toEqual(["A", "B", "legacy", "C"]);
  expect(contents("prefix")).toEqual(["A", "C"]);
  expect(agent.timeline.list("c").map(r => r.id)).toEqual([a, b, ref, bad, c]);
});

it("links retry afterTurn context in the parent and both forks without copying retry state", async () => {
  const notes = defineMechanism({ id: "notes", mount: ctx => ({
    messageKinds: [{ id: "notes.ref", role: "user", author: "system", model: {
      as: "appendToUser", render: entries => `[${entries[0].message.content}]`,
    } }],
    hooks: [{ id: "notes.after", kind: "observe", at: "afterTurn", turnKinds: ["chat"], run({ event }) {
      if (event.id === "retry") ctx.timeline.append(event.conversation, {
        kind: "notes.ref", content: "note-retry", origin: { by: event.by, event: event.id, source: event.source },
      });
    } }],
  }) });
  const inputs: unknown[] = [];
  const { agent, store, send, warnings } = historyFixture({ mechanisms: [notes] }, {
    model: { async *stream({ messages }) {
      inputs.push(messages[0].content);
      if (inputs.length === 1) throw new Error("offline");
      yield { type: "content", delta: "ok" };
    } },
  });
  expect(await send("orig")).toMatchObject({ kind: "failed", reason: "model" });
  expect(await send("retry", "orig")).toMatchObject({ kind: "spoke" });
  const ids = agent.timeline.list("c").map(e => e.id);
  await agent.conversations.fork("c", { id: "child" });
  await agent.editHistory("c", edit => edit.fork("prefix", ids.at(-1)!, ids));
  for (const conversation of ["c", "child", "prefix"]) {
    const outcome = await agent.dispatch({
      conversation, id: "next", turnKind: "chat", source: "test", by: "user",
      input: { text: "next" }, reply: { to: "inline" },
    }).outcome;
    expect(outcome.kind).toBe("spoke");
    expect(inputs.at(-1)).toBe("hello[note-retry]");
    expect(agent.timeline.list(conversation, { kinds: ["notes.ref"] })[0].origin?.event)
      .toBe(conversation === "c" ? "retry" : "orig");
    if (conversation !== "c") expect(store.acceptedInput(conversation, "orig")).toBeUndefined();
  }
  expect(warnings).toEqual([]);
  await agent.editHistory("c", edit => edit.deleteMessages([ids[0]]));
  expect(agent.timeline.list("c", { kinds: ["notes.ref"] })).toEqual([]);
});

it("warns once per orphan across repeated turns, compression and forks, independently per agent", async () => {
  const onHookError = vi.fn();
  const { agent, send, warnings, store } = historyFixture({}, { onHookError });
  const [first, , second] = store.insertMessages("c", [
    row("missing", "a", "refs.item"), row("B", "b"), row("mismatch", "a", "refs.item"),
  ], 0);
  for (const id of ["one", "two", "three"]) expect(await send(id)).toMatchObject({ kind: "spoke" });
  await agent.conversations.fork("c");
  expect(warnings.map(w => w.messageId)).toEqual([first, second]);
  expect(onHookError).not.toHaveBeenCalled();
  await agent.close();
  const reopened = historyFixture({}, { store });
  await reopened.agent.compress.now("c");
  expect(reopened.warnings.map(w => w.messageId)).toEqual([first, second]);
});
