import { expect, it, vi } from "vitest";
import { CACHE_BREAK, defineMechanism } from "../src/index.js";
import { assemble } from "./assembly-fixture.js";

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
