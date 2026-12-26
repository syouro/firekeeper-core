import { expect, it } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite.js";
import { FrozenClock } from "../src/clock.js";
import { checkRuntimePrompt, createAgent, defineMechanism, type BuiltinPromptKey } from "../src/index.js";
import { DEFAULTS } from "../src/prompts/defaults.js";
import { PROMPTS_EN } from "../src/prompts/en.js";

it("英文文案覆盖全部 39 个内置键，严格保留中文模板的占位符集合", () => {
  expect(Object.keys(PROMPTS_EN)).toHaveLength(39);
  expect(Object.keys(PROMPTS_EN).sort()).toEqual(Object.keys(DEFAULTS).sort());
  for (const key of Object.keys(DEFAULTS) as BuiltinPromptKey[]) {
    const variables = [...DEFAULTS[key].matchAll(/\{\{(\w+)\}\}/g)].map(match => match[1]);
    expect(PROMPTS_EN[key].trim(), key).not.toBe("");
    expect(checkRuntimePrompt(PROMPTS_EN[key], variables), key).toBe(true);
  }
  // @ts-expect-error 内置键不能拼错。
  const typo = { "compress.system": "Summary" } satisfies Partial<Record<BuiltinPromptKey, string>>;
  expect(Object.hasOwn(PROMPTS_EN, Object.keys(typo)[0])).toBe(false);
});

it("整包英文覆盖可与类型化覆盖和机制自定义文案一起装配、渲染并运行", async () => {
  const custom = { "compress.recapLead": "Recap" } satisfies Partial<Record<BuiltinPromptKey, string>>;
  const feature = defineMechanism({
    id: "demo", mount: ({ prompts }) => ({
      exports: prompts,
      prompts: [{ key: "demo.hint", title: "Hint", purpose: "Test", level: "green", default: "Default", placeholders: [] }],
      slots: [{ id: "demo.info", refresh: { mode: "perTurn" }, provide: () => prompts.get("demo.hint") }],
    }),
  });
  const store = new SqliteStore(":memory:");
  const agent = createAgent({
    mechanisms: [feature], turnKinds: { chat: { layout: { system: ["demo.info"] } } },
  }, {
    store, clock: new FrozenClock(0),
    promptOverrides: { ...PROMPTS_EN, ...custom, "demo.hint": "Ready" },
    model: { async *stream({ system }) {
      yield { type: "content", delta: system ?? "missing" };
      yield { type: "metadata", model: "local" };
    } },
  });
  try {
    const prompts = agent.use(feature);
    expect(prompts.get("tools.unknown", { name: "test" })).toBe("No tool named test is available this turn.");
    expect(prompts.get("compress.recapLead")).toBe("Recap");
    expect(await agent.dispatch({
      id: "event", conversation: "demo", by: "user", source: "test", turnKind: "chat",
      input: { text: "hello" }, reply: { to: "inline" },
    }, { stream: false }).outcome).toMatchObject({ kind: "spoke", text: "Ready" });
  } finally {
    await agent.close();
    store.close();
  }
});
