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
