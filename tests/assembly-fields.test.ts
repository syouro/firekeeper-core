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

it("rejects misspelled compression and tool grant fields before mounting", () => {
  const compress = { thresholdTokens: 500, keepRecentTurn: 3 };
  const grant = { tool: "read", limits: 1 };
  expect(() => assemble({ compress })).toThrow(/keepRecentTurn.*manifest.compress.*keepRecentTurns/);
  expect(() => assemble({ turnKinds: { chat: { tools: [grant] } } })).toThrow(/limits.*chat.*tools\[0\].*limit/);
  const { agent } = assemble({ turnKinds: { chat: {} } });
  expect(() => agent.tools.catalog("chat", [grant])).toThrow(/limits.*grants.*limit/);
});

it.each([
  [{ tools: [{ name: "read", confirms: true }] }, /confirms.*demo.*read.*confirm/],
  [{ tools: [{ name: "read", actions: { open: { parameters: [] } } }] }, /parameters.*read.*open.*params/],
  [{ slots: [{ id: "demo.slot", provider: () => "data" }] }, /provider.*demo.slot.*provide/],
])("checks declaration fields with owner and correction hints (%j)", (value, pattern) => {
  const feature = defineMechanism({ id: "demo", mount: () => value as never });
  expect(() => assemble({ mechanisms: [feature] })).toThrow(pattern);
});

it("allows arbitrary tool schema properties and validates class instance fields on mount results", () => {
  const feature = defineMechanism({ id: "demo", mount: () => ({ tools: [{
    name: "read", description: "Read", parameters: { custom: true, properties: { confirms: {} } },
    turnKinds: ["chat"], execute: async () => ({ content: "ok" }),
  }] }) });
  const { agent } = assemble({ mechanisms: [feature], turnKinds: { chat: {} } });
  expect(agent.describe().turnKinds[0].tools[0].parameters.custom).toBe(true);
  class Extra { exports = true; debug = false; }
  const invalid = defineMechanism({ id: "extra", mount: () => new Extra() });
  expect(() => assemble({ mechanisms: [invalid] })).toThrow(/debug.*extra.*mount/);
});

it.each([
  async () => ({ exports: true }),
  async () => { throw new Error("deferred failure"); },
  () => ({ then() {} }),
])("rejects asynchronous mount results synchronously", mount => {
  const feature = defineMechanism({ id: "async", mount: mount as never });
  expect(() => assemble({ mechanisms: [feature] })).toThrow(/async.*mount.*synchronously.*Promise or thenable/);
});
