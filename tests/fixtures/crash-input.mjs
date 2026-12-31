import { createAgent, defineMechanism } from "firekeeper-core";
import { SqliteStore } from "firekeeper-core/adapters/sqlite";
import { FrozenClock } from "firekeeper-core/clock";

const [db, phase] = process.argv.slice(2);
const stop = () => process.kill(process.pid, "SIGKILL");
const refs = defineMechanism({
  id: "refs", mount: () => ({
    messageKinds: [{ id: "refs.item", author: "system", role: "user",
      model: { as: "appendToUser", render: entries => entries.map(e => e.message.content).join() } }],
    inputContext: ["one", "two"].map(name => ({
      id: "refs." + name, turnKinds: ["chat"], resolve() {
        if (phase === "context" && name === "two") stop();
        return [{ kind: "refs.item", content: name }];
      },
    })),
    tools: [{ name: "step", turnKinds: ["chat"], description: "Step", parameters: {}, execute: stop }],
  }),
});
const agent = createAgent({ turnKinds: { chat: {} }, mechanisms: [refs] }, {
  store: new SqliteStore(db), clock: new FrozenClock(1),
  model: { async *stream() {
    if (phase === "model") stop();
    yield { type: "tool_call", call: { id: "step", name: "step", args: {} } };
  } },
});
const outcome = await agent.dispatch({ id: "first", conversation: "c", turnKind: "chat", source: "test",
  input: { text: "hello" }, by: "user", reply: { to: "inline" } }).outcome;
throw new Error("Expected SIGKILL, got " + JSON.stringify(outcome));
