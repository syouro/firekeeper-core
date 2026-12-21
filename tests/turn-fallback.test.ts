import { expect, it, vi } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite.js";
import { SystemClock } from "../src/clock.js";
import {
  createAgent, defineMechanism, ModelRequestError, type AgentPlugs, type ModelPort, type ModelRetryPolicy, type TurnEvent,
} from "../src/index.js";

const policy = { primaryAttempts: 1, fallbackAttempts: 1, retryDelayMs: 1 } as const;
const event: TurnEvent = {
  id: "event", conversation: "demo", turnKind: "chat", by: "user", source: "test",
  input: { text: "hello" }, reply: { to: "inline" },
};

interface Scenario {
  reader?: AgentPlugs["readModelRetry"];
  selector?: "port" | "none" | "throw" | "primary";
  selected?: boolean;
  noGlobal?: boolean;
  turn?: Partial<TurnEvent>;
  allowDynamicFallback?: boolean;
  modelRetry?: ModelRetryPolicy;
}

async function run(options: Scenario) {
  const calls: string[] = [];
  function model(name: string): ModelPort {
    return { async *stream() {
      calls.push(name);
      if (name === "base" || name === "selected") throw new ModelRequestError("busy", { kind: "server" });
      yield { type: "content", delta: name };
    } };
  }
  const base = model("base");
  const selected = options.selected ? model("selected") : undefined;
  const selector = vi.fn(() => {
    if (options.selector === "throw") throw new Error("unavailable");
    if (options.selector === "primary") return selected ?? base;
    if (options.selector === "port") return model("dynamic");
    return undefined;
  });
  const store = new SqliteStore(":memory:");
  const input = { ...event, ...options.turn };
  try {
    const agent = createAgent({
      turnKinds: { [input.turnKind]: { allowDynamicFallback: options.allowDynamicFallback } },
      modelRetry: options.modelRetry ?? policy,
    }, {
      model: base, clock: new SystemClock(), store, selectTurnModel: () => selected,
      fallbackModel: options.noGlobal ? undefined : model("global"),
      selectFallbackModel: options.selector ? selector : undefined, readModelRetry: options.reader,
    });
    try {
      const outcome = await agent.dispatch(input, { stream: false }).outcome;
      return { calls, selections: selector.mock.calls.length, outcome };
    } finally { await agent.close(); }
  } finally { store.close(); }
}

const reader = () => policy;
const cases: [string, Scenario, string | undefined, number][] = [
  ["静态策略与全局备用", {}, "global", 0],
  ["静态策略与选择器", { selector: "port" }, "dynamic", 1],
  ["静态策略仅配选择器", { selector: "port", noGlobal: true }, "dynamic", 1],
  ["热读策略与全局备用", { reader }, "global", 0],
  ["热读策略独立启用全局备用", { reader, modelRetry: { primaryAttempts: 1 } }, "global", 0],
  ["热读策略与选择器", { reader, selector: "port" }, "dynamic", 1],
  ["自定义回合显式开启", {
    reader, selector: "port", turn: { turnKind: "work" }, allowDynamicFallback: true,
  }, "dynamic", 1],
  ["自定义回合默认关闭", { reader, selector: "port", turn: { turnKind: "work" } }, undefined, 0],
  ["关闭动态备用时热读策略不能启用全局备用", { reader, allowDynamicFallback: false }, undefined, 0],
  ["静态策略允许全局备用用于其他种类", { turn: { turnKind: "work" } }, "global", 0],
  ["热读不扩大到后台", { reader, turn: { by: "self" } }, undefined, 0],
  ["热读不扩大到 caller", { reader, turn: { reply: { to: "caller" } } }, undefined, 0],
  ["静态策略选择器明确禁用", { selector: "none" }, undefined, 1],
  ["热读选择器明确禁用", { reader, selector: "none" }, undefined, 1],
  ["选择器异常", { selector: "throw" }, undefined, 1],
  ["选择器返回主端口", { reader, selector: "primary" }, undefined, 1],
  ["预设隔离全局备用", { selected: true }, undefined, 0],
  ["热读时预设隔离全局备用", { selected: true, reader }, undefined, 0],
  ["预设允许显式备用", { selected: true, selector: "port" }, "dynamic", 1],
  ["热读异常", { reader: () => { throw new Error("invalid"); } }, undefined, 0],
  ["热读缺失", { reader: () => undefined, selector: "port" }, undefined, 0],
  ["热读损坏", { reader: () => ({ ...policy, retryDelayMs: -1 }), selector: "port" }, undefined, 0],
  ["热读损坏不能沿用全局备用", { reader: () => ({ ...policy, maxWaitMs: 0 }) }, undefined, 0],
  ["热读关闭备用", { reader: () => ({ primaryAttempts: 1 }), selector: "port" }, undefined, 0],
];

it.each(cases)("%s", async (_name, options, backup, selections) => {
  const result = await run(options);
  const primary = options.selected ? "selected" : "base";
  expect(result.calls).toEqual(backup ? [primary, backup] : [primary]);
  expect(result.selections).toBe(selections);
  expect(result.outcome).toMatchObject(backup ? { kind: "spoke", text: backup } : { kind: "failed", reason: "model" });
});

it("备用选择失败仍按有效策略重试主端口", async () => {
  const result = await run({ selector: "throw", modelRetry: { ...policy, primaryAttempts: 2 } });
  expect(result.calls).toEqual(["base", "base"]);
  expect(result.selections).toBe(1);
});

it.each([
  { hot: false, select: false, auxiliary: "global", compression: true },
  { hot: false, select: true, auxiliary: undefined, compression: true },
  { hot: true, select: false, auxiliary: undefined, compression: false },
  { hot: true, select: true, auxiliary: "dynamic", compression: false },
])("热读 $hot、选择器 $select 时工具续轮、辅助和压缩各自使用允许的端口", async scenario => {
  const calls: string[] = [];
  const feature = defineMechanism({
    id: "demo", mount: () => ({
      prompts: [{ key: "demo.ask", title: "ask", purpose: "test", level: "green", default: "ask", placeholders: [] }],
      tools: [{
        name: "ask", descriptionKey: "demo.ask", turnKinds: ["chat"], parameters: { type: "object" },
        async execute(_args, ctx) {
          await ctx.runAuxiliary?.({
            system: "aux", messages: [{ role: "user", content: "question" }], confirmation: "inherit", tools: [],
          });
          return { content: "ok" };
        },
      }],
    }),
  });
  const store = new SqliteStore(":memory:");
  function port(name: string): ModelPort {
    return { async *stream({ turnKind, system, messages }) {
      const purpose = turnKind ? system ?? "turn" : "compress";
      calls.push(name + "/" + purpose);
      if (name !== "base") yield { type: "content", delta: name };
      else if (purpose === "turn" && messages.at(-1)?.role === "user") {
        yield { type: "tool_call", call: { id: "call", name: "ask", args: {} } };
      } else throw new ModelRequestError("busy", { kind: "server" });
    } };
  }
  const select = vi.fn(() => port("dynamic"));
  const agent = createAgent({
    mechanisms: [feature], modelRetry: policy, turnKinds: { chat: { layout: { system: ["recap"] } } },
    compress: { thresholdTokens: 100, keepRecentTurns: 1, maxSummaryChars: 100, automatic: false },
  }, {
    store, clock: new SystemClock(), model: port("base"), fallbackModel: port("global"),
    readModelRetry: scenario.hot ? reader : undefined, selectFallbackModel: scenario.select ? select : undefined,
  });
  try {
    const target = scenario.select ? "dynamic" : "global";
    for (const id of ["a", "b"]) {
      expect(await agent.dispatch({ ...event, id }).outcome).toMatchObject({ kind: "spoke", text: target });
    }
    expect(await agent.compress.now(event.conversation)).toMatchObject({ ok: scenario.compression });
    const turn = [
      "base/turn", "base/aux", ...(scenario.auxiliary ? [scenario.auxiliary + "/aux"] : []),
      "base/turn", target + "/turn",
    ];
    expect(calls).toEqual([...turn, ...turn, "base/compress", ...(scenario.compression ? ["global/compress"] : [])]);
    const selectionsPerTurn = scenario.hot ? 3 : 2;
    expect(select).toHaveBeenCalledTimes(scenario.select ? 2 * selectionsPerTurn : 0);
  } finally {
    await agent.close();
    store.close();
  }
});
