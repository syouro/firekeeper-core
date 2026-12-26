import { expect, it, vi } from "vitest";
import { CACHE_BREAK, defineMechanism } from "../src/index.js";
import { assemble } from "./assembly-fixture.js";
import { FrozenClock } from "../src/clock.js";
import { SqliteStore } from "../src/adapters/sqlite.js";
import { createPromptResolver } from "../src/prompts/resolver.js";
import { Slots } from "../src/slots.js";

function latch() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

it.each(["snapshot", "baselineDelta"] as const)("invalidates in-flight %s reads across conversations only for named slots", async mode => {
  const bothStarted = latch();
  const resume = latch();
  const stable = vi.fn(() => "stable");
  let reads = 0;
  const feature = defineMechanism({ id: "demo", mount: () => ({ slots: [
    { id: "demo.stable", refresh: { mode: "snapshot" }, provide: stable },
    { id: "demo.value", refresh: { mode }, async provide() {
      if (++reads > 2) return "fresh";
      if (reads === 2) bothStarted.release();
      await resume.ready;
      return "old";
    } },
  ] }) });
  const layout = { system: ["demo.stable", "demo.value"], prefix: mode === "snapshot" ? [] : ["demo.value"] };
  const { agent, requests } = assemble({ mechanisms: [feature], turnKinds: { chat: { layout } } });
  const turn = (id: string) => Promise.all(["a", "b"].map(conversation => agent.dispatch({
    id, conversation, turnKind: "chat", by: "user", source: "test", input: { text: "hi" }, reply: { to: "inline" },
  }).outcome));
  const pending = turn("first");
  await bothStarted.ready;
  agent.context.invalidateSlots(["demo.value", "unknown"]);
  resume.release();
  await pending;
  await turn("next");
  expect(requests.map(request => request.system)).toEqual(["stable\n\nold", "stable\n\nold", "stable\n\nfresh", "stable\n\nfresh"]);
  expect(requests.map(request => request.messages.at(-1)?.content)).toEqual(["hi", "hi", "hi", "hi"]);
  expect(stable).toHaveBeenCalledTimes(2);
  expect(reads).toBe(4);
});

it("does not replay a cached system read as a persisted delta after invalidation between areas", async () => {
  const value = vi.fn().mockReturnValueOnce("old").mockReturnValue("new");
  const feature = defineMechanism({ id: "demo", mount: () => ({ slots: [
    { id: "demo.value", refresh: { mode: "baselineDelta" }, provide: value },
    { id: "demo.reset", refresh: { mode: "perTurn" }, provide() {
      agent.context.invalidateSlots(["demo.value"]);
      return undefined;
    } },
  ] }) });
  const layout = { system: ["demo.value", "demo.reset"], prefix: ["demo.value"] };
  const { agent, requests, send } = assemble({ mechanisms: [feature], turnKinds: { chat: { layout } } });
  await send();
  await send();
  expect(requests.map(r => r.system)).toEqual(["old", "new"]);
  expect(agent.timeline.list("c", { kinds: ["user"] }).map(r => r.prefix)).toEqual([undefined, undefined]);
  expect(value).toHaveBeenCalledTimes(2);
});

it("skips an invalidated async delta when the baseline was already frozen", async () => {
  const started = latch();
  const resume = latch();
  const value = vi.fn().mockReturnValueOnce("base").mockImplementationOnce(async () => {
    started.release();
    await resume.ready;
    return "stale delta";
  }).mockReturnValue("fresh");
  const feature = defineMechanism({ id: "demo", mount: () => ({ slots: [
    { id: "demo.value", refresh: { mode: "baselineDelta" }, provide: value },
  ] }) });
  const layout = { system: ["demo.value"], prefix: ["demo.value"] };
  const { agent, requests, send } = assemble({ mechanisms: [feature], turnKinds: { chat: { layout } } });
  await send();
  const pending = send();
  await started.ready;
  agent.context.invalidateSlots(["demo.value"]);
  resume.release();
  await pending;
  await send();
  expect(requests.map(r => r.system)).toEqual(["base", "base", "fresh"]);
  expect(requests.map(r => r.messages.at(-1)?.content)).toEqual(["hello", "hello", "hello"]);
  expect(agent.timeline.list("c", { kinds: ["user"] })[1].prefix).toBeUndefined();
});

it.each(["day", "compression", "forget"])("ignores delayed seen commits after %s reset", async reset => {
  const store = new SqliteStore(":memory:");
  try {
    const slots = new Slots();
    let value = "base";
    slots.registerKernel({ id: "value", refresh: { mode: "baselineDelta" }, provide: () => value });
    slots.planLayouts({ chat: { layout: { system: ["value"], prefix: ["value"] } } });
    slots.seal();
    const prompts = createPromptResolver();
    const clock = new FrozenClock(0);
    const read = (day: string) => slots.assemble({
      conversation: "c", turnKind: "chat", day, store, clock, prompts, historyLength: 0,
      view: { id: day, conversation: "c", turnKind: "chat", by: "user", source: "test",
        input: { text: "hi" }, reply: { to: "inline" } },
    });
    await read("today");
    value = "delta";
    const old = await read("today");
    expect(old.prefix).toBe("delta");
    if (reset === "forget") slots.forget("c");
    if (reset === "compression") slots.invalidate("c");
    const day = reset === "day" ? "tomorrow" : "today";
    value = "new baseline";
    expect((await read(day)).system).toBe(value);
    slots.commitSeen(old.pending);
    slots.commit(old.pending);
    expect((await read(day)).prefix).toBeUndefined();
  } finally { store.close(); }
});

it("warns once per unused mechanism slot across all resolved layouts and groups", async () => {
  const unused = vi.fn(() => "invisible");
  const feature = defineMechanism({ id: "demo", mount: () => ({
    slots: [
      { id: "demo.direct", refresh: { mode: "snapshot" }, provide: () => "direct" },
      { id: "demo.grouped", refresh: { mode: "perTurn" }, provide: () => "grouped" },
      { id: "demo.pre", refresh: { mode: "persisted" }, provide: () => "pre" },
      { id: "demo.post", refresh: { mode: "persisted" }, provide: () => "post" },
      { id: "demo.unused", refresh: { mode: "perTurn" }, provide: unused },
    ],
  }) });
  const { agent, send, warnings } = assemble({ mechanisms: [feature], turnKinds: {
    chat: { layout: { system: ["demo.direct", CACHE_BREAK, { group: "info", slots: ["demo.grouped"] }] } },
    other: { layout: { extends: "chat", prefix: ["demo.pre"], suffix: ["demo.post"] } },
  } });
  expect(await send()).toMatchObject({ kind: "spoke" });
  expect(await send("other")).toMatchObject({ kind: "spoke" });
  expect(warnings).toEqual([{ code: "UNUSED_SLOT", slot: "demo.unused", message: expect.stringContaining("demo.unused") }]);
  expect(agent.describe().slots.some(slot => slot.id === "demo.unused")).toBe(true);
  expect(unused).not.toHaveBeenCalled();
});

it("warns for dormant slots even without turn kinds and tolerates a failing reporter", () => {
  const feature = defineMechanism({ id: "demo", mount: () => ({
    slots: [{ id: "demo.post", refresh: { mode: "oneShot" } }],
  }) });
  const onWarning = vi.fn(() => { throw new Error("host"); });
  assemble({ mechanisms: [feature] }, { onWarning });
  expect(onWarning).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "UNUSED_SLOT", slot: "demo.post" }));
  expect(assemble({}).warnings).toEqual([]);
});

const guidance = defineMechanism({ id: "guide", mount: () => ({
  slots: [{ id: "guide.text", refresh: { mode: "snapshot" }, provide: () => "local" }],
}) });

it("prepends static instructions across layouts and records actual order in the ledger", async () => {
  const layout = { system: ["guide.text"] };
  const manifest = { system: "global", mechanisms: [guidance], turnKinds: { chat: { layout }, other: {} } };
  const { agent, requests, send, warnings } = assemble(manifest);
  manifest.system = "later";
  expect(layout.system).toEqual(["guide.text"]);
  expect(agent.describe().slots).toContainEqual({ id: "system", refresh: { mode: "snapshot" }, owner: "kernel" });
  expect(agent.describe().turnKinds.map(k => k.layout.system)).toEqual([["system", "guide.text"], ["system"]]);
  await send();
  expect(requests[0].system).toBe("global\n\nlocal");
  expect(agent.context.ledger("c")?.rows[0]).toMatchObject({
    slot: "system", area: "system", result: "included", chars: 6, refresh: "snapshot",
  });
  await send("other");
  expect(requests[1].system).toBe("global");
  expect(warnings).toEqual([]);
});

it("honors explicit placement in groups, inherited layouts and replacements with recap", async () => {
  const { agent, requests, send } = assemble({
    system: "global", mechanisms: [guidance], compress: { thresholdTokens: 100 },
    turnKinds: {
      chat: { layout: { system: ["guide.text", CACHE_BREAK, "system", "recap"] } },
      copy: { layout: { extends: "chat" } },
      group: { layout: { system: [{ group: "both", slots: ["guide.text", "system"], separator: "/" }, "recap"] } },
      replace: { layout: { extends: "chat", system: ["recap", "guide.text"] } },
    },
  });
  for (const kind of ["chat", "copy", "group", "replace"]) expect((await send(kind)).kind).toBe("spoke");
  expect(requests.map(r => r.system)).toEqual(["local\n\nglobal", "local\n\nglobal", "local/global", "global\n\nlocal"]);
  expect(requests[0].cacheBreaks).toEqual([7]);
  expect(agent.describe().turnKinds[3].layout.system).toEqual(["system", "recap", "guide.text"]);
});

it.each([undefined, "", "  "])("omits absent or blank system text (%j)", async system => {
  const { agent, send, requests } = assemble({ system, turnKinds: { chat: {} } });
  await send();
  expect(requests[0].system).toBeUndefined();
  expect(agent.describe().slots.map(s => s.id)).not.toContain("system");
  expect(agent.context.ledger("c")?.rows).toEqual([]);
});

it("rejects invalid system values and ambiguous placements", () => {
  expect(() => assemble({ system: 123 as never })).toThrow(/manifest.system.*string/);
  expect(() => assemble({ system: "x", turnKinds: { chat: { layout: { system: ["system", "system"] } } } })).toThrow(/duplicate/);
  expect(() => assemble({ system: "x", turnKinds: { chat: { layout: { prefix: ["system"] } } } })).toThrow(/cannot appear/);
});

it.each([undefined, "", "   "])("treats explicit system placements as empty when unset (%j)", async system => {
  const { agent, send, requests } = assemble({ system, mechanisms: [guidance], turnKinds: {
    chat: { layout: { system: ["system", "guide.text"] } },
    group: { layout: { system: [{ group: "rules", slots: ["system"], open: "[", close: "]" }] } },
    other: {},
  } });
  await send();
  expect(requests[0].system).toBe("local");
  expect(agent.context.ledger("c")?.rows[0]).toMatchObject({ slot: "system", result: "empty" });
  await send("group");
  expect(requests[1].system).toBeUndefined();
  expect(agent.describe().turnKinds[2].layout.system).toEqual([]);
});
