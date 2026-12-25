import { expect, expectTypeOf, it } from "vitest";
import { defineMechanism, type PromptEntry, type PromptInfo } from "../src/index.js";
import { assemble } from "./assembly-fixture.js";

it("derives unique variables and returns fully populated prompt metadata", () => {
  const minimal: PromptEntry = { key: "demo.greet", default: "{{who}} at {{at}} for {{who}}" };
  const feature = defineMechanism({ id: "demo", mount: ctx => ({
    exports: ctx.prompts, prompts: [minimal, { key: "demo.plain", default: "Hello" }],
  }) });
  const { agent } = assemble({ mechanisms: [feature] }, { promptOverrides: { "demo.greet": "Hello {{who}}" } });
  expect(agent.use(feature).get("demo.greet", { who: "Sam" })).toBe("Hello Sam");
  const entries = agent.describe().prompts.filter(p => p.owner === "demo");
  expectTypeOf<PromptInfo>().toMatchTypeOf<Required<PromptEntry>>();
  expect(entries[0]).toMatchObject({
    title: "demo.greet", level: "green", purpose: expect.stringMatching(/\S/), placeholders: ["at", "who"],
    default: minimal.default, value: "Hello {{who}}", overridden: true,
  });
  expect(entries[1].placeholders).toEqual([]);
  expect(minimal).not.toHaveProperty("placeholders");
});

it("retains explicit metadata and validates declared and derived variables", () => {
  const entry = { key: "demo.note", default: "{{content}}", title: "Note", purpose: "Label", level: "red" } as const;
  const feature = (placeholders?: string[]) => defineMechanism({ id: "demo", mount: () => ({
    prompts: [{ ...entry, placeholders }],
  }) });
  const { agent } = assemble({ mechanisms: [feature()] });
  expect(agent.describe().prompts.find(p => p.key === entry.key)).toMatchObject({ ...entry, placeholders: ["content"] });
  expect(() => assemble({ mechanisms: [feature([])] })).toThrow(/placeholders differ/);
  expect(() => assemble({ mechanisms: [feature()] }, { promptOverrides: { [entry.key]: "{{other}}" } })).toThrow(/undeclared.*other/);
});
