import { expect, it } from "vitest";
import { defineMechanism } from "../src/index.js";
import { assemble } from "./assembly-fixture.js";

const base = { name: "read", turnKinds: ["chat"], parameters: { type: "object" }, execute: async () => ({ content: "ok" }) };
const parameters = { properties: { action: {}, file: {}, directory: {} } };
const chat = { chat: {} };

it("registers ordinary inline templates and applies overrides without mutating tools", async () => {
  const tool = Object.freeze({ ...base, description: "Read {{source}}", descriptionVariables: { source: "mail" } });
  const feature = defineMechanism({ id: "demo", mount: () => ({ tools: [tool] }) });
  const key = "demo.tool.read";
  const { agent, send, requests } = assemble({ mechanisms: [feature], turnKinds: chat },
    { promptOverrides: { [key]: "Inspect {{source}}" } });
  expect(agent.describe().mechanisms[0].prompts).toEqual([key]);
  expect(agent.describe().prompts.find(p => p.key === key)).toMatchObject({
    owner: "demo", default: "Read {{source}}", value: "Inspect {{source}}", overridden: true, placeholders: ["source"],
  });
  expect(agent.describe().turnKinds[0].tools[0].description).toBe("Inspect mail");
  await send();
  expect(requests[0].tools?.[0].description).toBe("Inspect mail");
  expect(tool).not.toHaveProperty("descriptionKey");
});

it("supports inline and keyed actions across full and narrowed grants", () => {
  const feature = defineMechanism({ id: "demo", mount: () => ({
    prompts: [{ key: "demo.list", title: "List", purpose: "Test", level: "green", default: "List files", placeholders: [] }],
    tools: [{ ...base, description: "Choices\n{{actions}}", parameters, actions: {
      open: { description: "Open file", params: ["file"] },
      list: { descriptionKey: "demo.list", params: ["directory"] },
    } }],
  }) });
  const { agent } = assemble({ mechanisms: [feature], turnKinds: chat },
    { promptOverrides: { "demo.tool.read.action.open": "Read file" } });
  expect(agent.describe().turnKinds[0].tools[0].description).toBe("Choices\n- Read file\n- List files");
  const [narrow] = agent.tools.catalog("chat", [{ tool: "read", actions: ["open"] }]);
  expect(narrow.description).toBe("Choices\n- Read file");
  expect(narrow.parameters.properties).not.toHaveProperty("directory");
});

it.each([{}, { description: "inline", descriptionKey: "demo.key" }])("requires one description source on tools and actions (%j)", fields => {
  for (const tool of [{ ...base, ...fields }, { ...base, description: "{{actions}}", parameters, actions: { open: fields } }]) {
    // @ts-expect-error Invalid JavaScript input must also fail runtime validation.
    const feature = defineMechanism({ id: "demo", mount: () => ({ tools: [tool] }) });
    expect(() => assemble({ mechanisms: [feature], turnKinds: chat })).toThrow(/demo.tool.read.*exactly one of description or descriptionKey/);
  }
});

it("rejects duplicate generated keys and handles action placeholder rules like registered prompts", () => {
  const duplicate = defineMechanism({ id: "demo", mount: () => ({
    prompts: [{ key: "demo.tool.read", title: "Read", purpose: "Test", level: "green", default: "Read", placeholders: [] }],
    tools: [{ ...base, description: "Read" }],
  }) });
  expect(() => assemble({ mechanisms: [duplicate], turnKinds: chat })).toThrow(/Duplicate prompt.*demo.tool.read/);
  const invalid = defineMechanism({ id: "demo", mount: () => ({
    tools: [{ ...base, parameters, description: "{{actions}}", actions: { open: { description: "{{file}}" } } }],
  }) });
  expect(() => assemble({ mechanisms: [invalid], turnKinds: chat })).toThrow(/action open.*placeholders/);
});

it("points to descriptionVariables for missing values and preserves a literal placeholder", () => {
  const make = (descriptionVariables?: Record<string, string>) => defineMechanism({ id: "demo", mount: () => ({
    tools: [{ ...base, description: "Read {{source}}", descriptionVariables }],
  }) });
  expect(() => assemble({ mechanisms: [make()], turnKinds: chat }))
    .toThrow(/source.*descriptionVariables.*source: "{{source}}"/);
  const { agent } = assemble({ mechanisms: [make({ source: "{{source}}" })], turnKinds: chat });
  expect(agent.describe().turnKinds[0].tools[0].description).toBe("Read {{source}}");
});

it.each([
  ["{{actions}} {{file}}", "Read", /{{actions}} as its only placeholder.*Write out the text for {{file}}.*Action descriptions cannot use placeholders\.$/],
  ["{{actions}}", "Read {{file}}", /action read.*cannot contain placeholders.*Write out the text for {{file}}\.$/],
] as const)("explains how to fix action placeholders in %s / %s", (description, action, message) => {
  const feature = defineMechanism({ id: "demo", mount: () => ({
    tools: [{ ...base, parameters, description, actions: { read: { description: action } } }],
  }) });
  expect(() => assemble({ mechanisms: [feature], turnKinds: chat })).toThrow(message);
});
