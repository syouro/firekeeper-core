import { expect, it } from "vitest";
import { defineMechanism, type BuiltinPromptKey, type Message } from "../src/index.js";
import { DEFAULTS } from "../src/prompts/defaults.js";
import { PROMPTS_EN } from "../src/prompts/en.js";
import { REGISTRY } from "../src/prompts/registry.js";
import { assemble } from "./assembly-fixture.js";

const han = /\p{Script=Han}/u;
it("defaults to English for every built-in template, title and purpose", () => {
  const defaults = assemble({}).agent.describe().prompts;
  expect(defaults).toEqual(assemble({ locale: "en" }).agent.describe().prompts);
  expect(defaults).toHaveLength(37);
  for (const entry of defaults) {
    expect(entry.title.trim()).not.toBe("");
    expect(entry.purpose.trim()).not.toBe("");
    expect(entry.value).toBe(PROMPTS_EN[entry.key as BuiltinPromptKey]);
    expect(entry.default).toBe(entry.value);
    expect(entry.overridden).toBe(false);
    expect(JSON.stringify(entry)).not.toMatch(han);
  }
  expect(() => assemble({ locale: "de" as never })).toThrow(/locale.*en.*zh-CN/);
});

it("preserves the Chinese registry, override precedence and per-agent locale isolation", () => {
  const chinese = assemble({ locale: "zh-CN" });
  const english = assemble({}, { promptOverrides: { "tools.unknown": "Custom" } });
  expect(english.agent.describe().prompts.find(p => p.key === "tools.unknown")).toMatchObject({
    overridden: true, value: "Custom", default: PROMPTS_EN["tools.unknown"],
  });
  expect(chinese.agent.describe().prompts).toEqual(REGISTRY.map(entry => ({
    ...entry, owner: "kernel", overridden: false, default: DEFAULTS[entry.key], value: DEFAULTS[entry.key],
  })));
});

it.each([undefined, "zh-CN"] as const)("localizes receipts, bare image markers and summarizer requests (%s)", async locale => {
  const templates = locale ? DEFAULTS : PROMPTS_EN;
  const feature = defineMechanism({ id: "probe", mount: () => ({
    tools: [{ name: "show", description: "Show", turnKinds: ["chat"], parameters: { type: "object" },
      async execute() { return { content: [{ type: "image", mediaType: "image/png", data: "AAAA" }] }; } }],
  }) });
  const requests: Message[][] = [];
  const summaries: Message[][] = [];
  const { agent, send } = assemble({
    locale, mechanisms: [feature], maxToolRounds: 1, images: { toolImageBatch: "images-only" },
    turnKinds: { chat: { layout: { system: ["recap"] } } },
    compress: { automatic: false, thresholdTokens: 500, keepRecentTurns: 1, maxSummaryChars: 100 },
  }, {
    model: { async *stream({ messages, tools }) {
      requests.push(messages);
      if (tools?.length) yield { type: "tool_call", call: { id: "image", name: "show", args: {} } };
      else yield { type: "content", delta: "done" };
    } },
    selectCompressionModel: () => ({ async *stream({ messages }) {
      summaries.push(messages);
      yield { type: "content", delta: "summary" };
    } }),
  });
  for (let i = 0; i < 2; i++) expect(await send()).toMatchObject({ kind: "spoke" });
  const receipt = requests[1].find(m => m.role === "tool")?.content;
  expect(receipt).toContain(locale ? "[图片]" : "[Image]");
  expect(receipt).toContain(templates["tools.roundsExhausted"]);
  expect(await agent.compress.now("c")).toMatchObject({ ok: true });
  expect(summaries[0].at(-1)?.content).toContain(templates["compress.instruction"].replace("{{merge}}", "").replace("{{maxChars}}", "100"));
  expect(summaries[0][0].content).toContain(templates["compress.speaker.tool"]);
  if (!locale) expect(JSON.stringify({ requests, summaries })).not.toMatch(han);
});

it.each([undefined, "zh-CN"] as const)("localizes saved retry source labels (%s)", async locale => {
  const feature = defineMechanism({ id: "notes", mount: () => ({
    slots: ["pre", "post"].map(id => ({ id: "notes." + id, refresh: { mode: "persisted" as const }, provide: () => id })),
  }) });
  const labels: string[] = [];
  let fail = true;
  const { send } = assemble({
    locale, mechanisms: [feature], turnKinds: { chat: { layout: { prefix: ["notes.pre"], suffix: ["notes.post"] } } },
  }, {
    onContextAttempt(info) {
      if (info.eventId === "2") labels.push(...info.sources.map(source => source.id));
      return undefined;
    },
    model: { async *stream() {
      if (fail) { fail = false; throw new Error("offline"); }
      yield { type: "content", delta: "done" };
    } },
  });
  expect(await send()).toMatchObject({ kind: "failed" });
  expect(await send("chat", "1")).toMatchObject({ kind: "spoke" });
  expect(labels).toEqual(locale ? ["已保存前缀", "已保存后缀"] : ["Saved prefix", "Saved suffix"]);
});
