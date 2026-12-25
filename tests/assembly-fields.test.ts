import { expect, it, vi } from "vitest";
import { defineMechanism, type AgentManifest } from "../src/index.js";
import { assemble } from "./assembly-fixture.js";

it.each([
  [{ tools: [] }, /tools.*manifest.*declare tools inside a mechanism/i],
  [{ turnKinds: { chat: { system: [] } } }, /system.*turnKinds\["chat"\].*layout.system/],
  [{ turnKinds: { chat: { layout: { sufix: [] } } } }, /sufix.*chat.*layout.*suffix/],
  [{ constructor: undefined }, /constructor.*manifest.*Allowed fields/],
] as const)("rejects misplaced fields before mounting (%j)", (value, error) => {
  const mount = vi.fn(() => ({}));
  expect(() => assemble({ ...value, mechanisms: [defineMechanism({ id: "demo", mount })] } as AgentManifest)).toThrow(error);
  expect(mount).not.toHaveBeenCalled();
});

it("checks defineMechanism inputs before dropping unknown properties", () => {
  const config = { id: "demo", tools: [], mount: () => ({}) };
  expect(() => defineMechanism(config)).toThrow(/tools.*defineMechanism.*demo.*mount/);
});

it("checks mount results and identifies the owner and correct location", () => {
  const feature = defineMechanism({ id: "demo", mount: () => ({ storage: {}, exports: true }) });
  expect(() => assemble({ mechanisms: [feature] })).toThrow(/storage.*demo.*mount.*defineMechanism/);
});

it("allows wider host plugs and arbitrary mechanism exports", async () => {
  const feature = defineMechanism({ id: "demo", mount: () => ({ exports: { custom: true } }) });
  const plugs = { customHost: 1, onWarning: vi.fn() };
  const { agent, send } = assemble({ mechanisms: [feature], turnKinds: { chat: {} } }, plugs);
  expect(agent.use(feature)).toEqual({ custom: true });
  expect(await send()).toMatchObject({ kind: "spoke" });
});
