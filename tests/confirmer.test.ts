import { expect, it, vi } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite.js";
import { FrozenClock } from "../src/clock.js";
import { createAgent, defineMechanism, type HookErrorInfo, type Message } from "../src/index.js";
import { PROMPTS_EN } from "../src/prompts/en.js";

it.each(["private /home/test/credentials", "once", "always"])("确认器异常不会送入模型或变成许可（%s）", async text => {
  const failure = new Error(text);
  const errors: HookErrorInfo[] = [];
  const execute = vi.fn(async () => ({ content: "executed" }));
  const feature = defineMechanism({
    id: "demo", mount: () => ({
      prompts: [{ key: "demo.send", title: "Send", purpose: "Test", level: "green", default: "Send", placeholders: [] }],
      tools: [{ name: "send", descriptionKey: "demo.send", turnKinds: ["chat"], parameters: { type: "object" },
        confirm: () => ({ describe: "send email", grantKey: "mail" }), execute }],
    }),
  });
  const store = new SqliteStore(":memory:");
  let receipt: Message | undefined;
  const agent = createAgent({ mechanisms: [feature], turnKinds: { chat: {} } }, {
    store, clock: new FrozenClock(0), promptOverrides: PROMPTS_EN,
    onHookError(info) { errors.push(info); throw new Error("reporter failed"); },
    model: { async *stream({ messages }) {
      if (messages.at(-1)?.role === "tool") {
        receipt = messages.at(-1);
        yield { type: "content", delta: "ok" };
      } else {
        yield { type: "tool_call", call: { id: "call", name: "send", args: {} } };
      }
      yield { type: "metadata", model: "local" };
    } },
  });
  try {
    const turn = agent.dispatch({
      id: "event", conversation: "demo", turnKind: "chat", by: "user", source: "test",
      input: { text: "send" }, reply: { to: "inline" },
      confirmer() { if (text === "once") throw failure; return Promise.reject(failure); },
    }, { stream: false });
    expect((await turn.outcome).kind).toBe("spoke");
    expect(execute).not.toHaveBeenCalled();
    expect(agent.toolPermits.list()).toEqual([]);
    expect(receipt?.content).toBe(PROMPTS_EN["tools.confirmUndelivered"].replace("{{describe}}", "send email"));
    expect(JSON.stringify(agent.timeline.list("demo"))).not.toContain(text);
    expect(errors).toMatchObject([{ at: "confirmer", hook: "send" }]);
    expect(errors[0].error).toBe(failure);
  } finally {
    await agent.close();
    store.close();
  }
});
