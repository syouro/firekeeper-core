import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite.js";
import { defineMechanism } from "../src/index.js";
import { historyFixture, refs, row } from "./history-fixture.js";

const notes = defineMechanism({
  id: "notes",
  mount: () => ({
    prompts: [{ key: "notes.wrap", title: "Note", purpose: "Test", level: "green", default: "<{{content}}>", placeholders: ["content"] }],
    messageKinds: [
      { id: "notes.hidden", author: "system", role: "user", model: { as: "exclude" } },
      { id: "notes.pending", author: "user", role: "user", seen: false },
      { id: "notes.wrapped", author: "system", role: "user", model: { as: "wrap", promptKey: "notes.wrap" } },
      { id: "notes.raw", author: "system", role: "user" },
    ],
  }),
});

it.each(["keep", "exclude", "error"] as const)("checks omitted summary rows under the %s policy only through the fork anchor", async policy => {
  const { agent, store } = historyFixture({ unregisteredMessageKind: policy });
  const [first, unknown, last] = store.insertMessages("c", [
    row("first"), row("legacy", "x", "old.kind"), row("last"),
  ], 0);
  store.saveSummary("c", { upto: last, content: "summary", updatedAt: 1 });
  const result = agent.editHistory("c", edit => edit.fork("child", last, [first, last]));
  if (policy === "error") {
    await expect(result).rejects.toThrow("old.kind");
    expect(agent.conversations.get("child")).toBeUndefined();
    store.saveSummary("c", { upto: unknown, content: "first", updatedAt: 2 });
    expect(await agent.editHistory("c", edit => edit.fork("early", first, [first])))
      .toMatchObject({ ok: true, value: { rebuild: false } });
    return;
  }
  expect(await result).toMatchObject({ ok: true, value: { rebuild: policy === "keep" } });
  expect(agent.compress.summary("child")?.content).toBe(policy === "keep" ? undefined : "summary");
});

it("checks saved append and exclude readings when forking without their mechanisms", async () => {
  const { agent: initial, store } = historyFixture({ mechanisms: [refs, notes] });
  const [a, ref, , last] = store.insertMessages("c", [
    row("A", "a"), row("attached", "a", "refs.item"), row("hidden", "h", "notes.hidden"), row("last"),
  ], 0);
  store.saveSummary("c", { upto: last, content: "A and attached", updatedAt: 1 });
  await initial.close();
  const { agent } = historyFixture({ mechanisms: [], unregisteredMessageKind: "error" }, { store });
  expect(await agent.editHistory("c", edit => edit.fork("omit", last, [a, last])))
    .toMatchObject({ ok: true, value: { rebuild: true } });
  expect(await agent.editHistory("c", edit => edit.fork("copy", last, [a, ref, last])))
    .toMatchObject({ ok: true, value: { rebuild: false } });
});

it("uses saved readings after a physical reopen for anchors, projection, forks and compression", async () => {
  const dir = mkdtempSync(join(tmpdir(), "core-kinds-"));
  const path = join(dir, "test.db");
  let store = new SqliteStore(path);
  try {
    const initial = historyFixture({ mechanisms: [notes, refs] }, { store });
    const ids = store.insertMessages("c", [
      row("raw", "r", "notes.raw"), row("$&", "w", "notes.wrapped"), row("A", "a"),
      row("private", "h", "notes.hidden"), row("linked", "a", "refs.item"),
      row("unseen", "u", "notes.pending"), row("B", "b"),
    ], 0);
    await initial.agent.close();
    store.close();
    store = new SqliteStore(path);
    const { agent, requests, send, warnings } = historyFixture({ unregisteredMessageKind: "error" }, { store });
    const info = agent.describe().unregisteredMessageKinds;
    expect(info).toEqual([
      { id: "notes.hidden", seen: true, source: "saved", reading: "exclude" },
      { id: "notes.pending", seen: false, source: "saved", reading: "exclude" },
      { id: "notes.raw", seen: true, source: "saved", reading: "raw" },
      { id: "notes.wrapped", seen: true, source: "saved", reading: "wrap" },
    ]);
    await agent.conversations.fork("c", { id: "child" });
    const fork = await agent.editHistory("c", edit => edit.fork("prefix", ids.at(-1)!, ids));
    if (!fork.ok) throw new Error("Expected idle conversation");
    expect(fork.value.sourceToTarget.get(ids[3])).toBe(agent.timeline.list("prefix")[3].id);
    const contents = (id: string) => agent.timeline.list(id).map(e => e.message.content);
    expect(contents("child")).toEqual(["raw", "$&", "A", "linked", "B"]);
    expect(contents("prefix")).toEqual(["raw", "$&", "A", "private", "linked", "unseen", "B"]);
    await agent.conversations.fork("prefix", { id: "visible" });
    expect(contents("visible")).toEqual(contents("child"));
    expect(await send("new")).toMatchObject({ kind: "spoke" });
    expect(requests[0].map(m => m.content)).toEqual(["raw", "<$&>", "A[linked]", "B", "hello[auto]"]);
    expect(await agent.compress.now("c")).toMatchObject({ ok: true });
    expect(agent.compress.summary("c")?.upto).toBe(ids[5]);
    const material = JSON.stringify(requests[1]);
    expect(material).toContain("<$&>");
    expect(material).toContain("linked");
    expect(material).not.toMatch(/private|unseen/);
    expect(warnings.map(w => w.code)).toEqual(Array(4).fill("UNREGISTERED_MESSAGE_KIND"));
    expect(agent.timeline.get("c", ids[3])?.message.content).toBe("private");
    await agent.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps an unloaded append reading linked and never treats it as standalone user text", async () => {
  const { agent: initial, store } = historyFixture();
  const [a] = store.insertMessages("c", [row("A", "a"), row("context", "a", "refs.item")], 0);
  await initial.close();
  const { agent, requests, send } = historyFixture({ mechanisms: [] }, { store });
  expect(agent.describe().unregisteredMessageKinds[0].reading).toBe("appendToUser");
  await send("b");
  expect(requests[0].map(m => m.content)).toEqual(["A", "hello"]);
  await Promise.resolve(); // Wait for queue cleanup.
  expect(await agent.editHistory("c", edit => edit.deleteMessages([a]))).toMatchObject({ ok: true });
  expect(agent.timeline.list("c", { kinds: ["refs.item"] })).toEqual([]);
});

it.each([undefined, "keep", "exclude"] as const)("applies the %s fallback consistently without rewriting rows", async policy => {
  const { store, agent, requests, send, warnings } = historyFixture({ unregisteredMessageKind: policy });
  store.insertMessages("c", [row("A", "a"), row("unknown", "u", "legacy.kind"), row("ref", "a", "refs.item"), row("B", "b")], 0);
  const exclude = policy === "exclude";
  expect(agent.describe().unregisteredMessageKinds).toEqual([
    { id: "legacy.kind", source: "policy", reading: policy ?? "keep", seen: true },
  ]);
  await agent.conversations.fork("c", { id: "fork" });
  expect(agent.timeline.list("fork").map(e => e.message.content)).toEqual(exclude ? ["A", "ref", "B"] : ["A", "unknown", "B"]);
  await send("new");
  expect(requests[0][0].content).toBe(exclude ? "A[ref]" : "A");
  await agent.compress.now("c");
  for (const request of requests) expect(JSON.stringify(request).includes("unknown")).toBe(!exclude);
  expect(warnings.filter(w => w.code === "UNREGISTERED_MESSAGE_KIND")).toHaveLength(1);
  expect(agent.timeline.list("c", { kinds: ["legacy.kind"] })).toHaveLength(1);
});

it("rejects model reads under error policy while retaining raw diagnostics", async () => {
  const { store, agent, requests, send } = historyFixture({ unregisteredMessageKind: "error" });
  store.insertMessages("c", [row("private", "a", "old.kind")], 0);
  expect(await send("new")).toMatchObject({ kind: "failed", error: expect.stringContaining("old.kind") });
  await expect(agent.conversations.fork("c")).rejects.toThrow("old.kind");
  await expect(agent.compress.now("c")).rejects.toThrow("old.kind");
  expect(requests).toEqual([]);
  expect(agent.describe().unregisteredMessageKinds[0].reading).toBe("error");
  expect(agent.timeline.list("c")).toHaveLength(1);
});

it("persists only successful assemblies and uses the last registered reading", async () => {
  const { agent, store } = historyFixture({ mechanisms: [notes] });
  store.insertMessages("c", [row("private", "a", "notes.hidden")], 0);
  await agent.close();
  const replacement = defineMechanism({ id: "notes", mount: () => ({
    messageKinds: [{ id: "notes.hidden", author: "user", role: "user" }],
  }) });
  const start = vi.spyOn(store, "listTimers").mockImplementationOnce(() => { throw new Error("startup"); });
  expect(() => historyFixture({ mechanisms: [replacement] }, { store })).toThrow("startup");
  start.mockRestore();
  const previous = historyFixture({}, { store });
  expect(previous.agent.describe().unregisteredMessageKinds[0].reading).toBe("exclude");
  await previous.agent.close();
  await historyFixture({ mechanisms: [replacement] }, { store }).agent.close();
  expect(historyFixture({}, { store }).agent.describe().unregisteredMessageKinds[0].reading).toBe("raw");
  expect(() => historyFixture({ unregisteredMessageKind: "ignore" as never }, { store })).toThrow(/unregisteredMessageKind/);
});

it("keeps an explicitly selected unseen row and its compression barrier across unloads", async () => {
  const { agent: initial, store } = historyFixture({ mechanisms: [notes] });
  const ids = store.insertMessages("c", [row("A", "a"), row("QUEUED", "q", "notes.pending"), row("B", "b")], 0);
  await initial.editHistory("c", edit => edit.fork("loaded", ids[2], ids));
  await initial.close();
  const { agent, requests } = historyFixture({ mechanisms: [] }, { store });
  const fork = await agent.editHistory("c", edit => edit.fork("unloaded", ids[2], ids));
  if (!fork.ok) throw new Error("Expected idle conversation");
  const target = fork.value.sourceToTarget.get(ids[1]);
  expect(target).toBeDefined();
  for (const id of ["loaded", "unloaded"]) {
    expect(agent.timeline.list(id).map(e => e.message.content)).toEqual(["A", "QUEUED", "B"]);
  }
  await agent.dispatch({ id: "new", conversation: "unloaded", turnKind: "chat", source: "test", by: "user",
    input: { text: "next" }, reply: { to: "inline" } }).outcome;
  expect(requests[0].map(m => m.content)).toEqual(["A", "B", "next"]);
  expect(await agent.compress.now("unloaded")).toMatchObject({ ok: true });
  expect(agent.compress.summary("unloaded")?.upto).toBe(target);
  expect(JSON.stringify(requests[1])).not.toContain("QUEUED");
});

it.each([
  ["invalid JSON", "{"],
  ["invalid shape", JSON.stringify({ author: "system", seen: false, model: { as: "raw" } })],
  ["missing wrapper", JSON.stringify({ author: "system", seen: true, model: { as: "wrap" } })],
])("keeps corrupt saved readings hidden and unseen (%s)", async (_, value) => {
  const { agent: initial, store } = historyFixture({ mechanisms: [notes] });
  const [, barrier] = store.insertMessages("c", [
    row("A", "a"), row("sensitive", "q", "notes.pending"), row("B", "b"),
  ], 0);
  await initial.close();
  const key = { owner: "kernel", key: "message-kind:notes.pending" };
  store.writeKv("agent", key, value, 0);
  const { agent, send, requests, warnings } = historyFixture({ mechanisms: [], unregisteredMessageKind: "error" }, { store });
  expect(agent.describe().unregisteredMessageKinds).toEqual([
    { id: "notes.pending", seen: false, source: "saved", reading: "exclude" },
  ]);
  expect(await send("new")).toMatchObject({ kind: "spoke" });
  expect(requests[0].map(m => m.content)).toEqual(["A", "B", "hello"]);
  await agent.conversations.fork("c", { id: "child" });
  expect(agent.timeline.list("child", { kinds: ["notes.pending"] })).toEqual([]);
  expect(await agent.compress.now("c")).toMatchObject({ ok: true });
  expect(agent.compress.summary("c")?.upto).toBe(barrier);
  expect(JSON.stringify(requests[1])).not.toContain("sensitive");
  expect(warnings).toEqual([expect.objectContaining({
    code: "CORRUPT_MESSAGE_KIND_READING", kind: "notes.pending", message: expect.stringContaining("exclude"),
  })]);
  expect(store.readKv("agent", key)).toBe(value);
});
