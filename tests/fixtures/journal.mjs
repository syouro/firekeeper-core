import assert from "node:assert/strict";
import { createAgent, defineMechanism } from "firekeeper-core";
import { SqliteStore } from "firekeeper-core/adapters/sqlite";
import { FrozenClock } from "firekeeper-core/clock";
import { crashJournal } from "./crash-journal.mjs";

const [path, mode, destination] = process.argv.slice(2);
const store = new SqliteStore(path);
const pending = () => store.readKv("session", { owner: "journal", key: "pending", conversation: "c" });
const journal = crashJournal(["chat"], (_, result) => result.content);
const stop = () => process.kill(process.pid, "SIGKILL");
const controller = new AbortController();
let executions = 0;
const steps = defineMechanism({ id: "steps", mount: () => ({
  tools: [{ name: "step", turnKinds: ["chat"], description: "Step", parameters: {},
    async execute() {
      if (++executions === 20) stop();
      if (mode === "cancel" && executions === 1) {
        controller.abort();
        throw new Error("cancelled during execution");
      }
      return { content: "done step " + executions };
    } }],
  hooks: [{ id: "steps.stop", at: "afterTurn", kind: "observe", turnKinds: ["chat"],
    run({ outcome }) { if (mode === "committed" && outcome.kind === "spoke") stop(); } }],
}) });
const requests = [];
const agent = createAgent({
  turnKinds: { chat: {} }, maxToolRounds: 50, mechanisms: [steps, journal],
  gateOrder: ["journal.recover", "journal.call"],
}, {
  store, clock: new FrozenClock(1), model: { async *stream({ messages }) {
    requests.push(messages);
    if (mode === "model-failure" && requests.length === 2) throw new Error("model failed after tool");
    if (mode === "kill" || (!executions && mode !== "recover")) {
      yield { type: "tool_call", call: { id: "reused", name: "step", args: {} } };
    } else yield { type: "content", delta: "ok" };
  } },
});
const send = (id, to = "inline", signal) => agent.dispatch({
  id, source: "test", by: to === "inline" ? "user" : "self", turnKind: "chat", conversation: "c",
  input: { text: id }, reply: { to }, signal,
}).outcome;

if (mode === "kill" || mode === "committed") throw Error(JSON.stringify(await send("job", mode === "committed" ? "inline" : destination)));
if (mode === "cancel" || mode === "model-failure") {
  const outcome = await send("job", "inline", controller.signal);
  assert.equal(outcome.reason, mode === "cancel" ? "cancelled" : "model");
  assert.equal(agent.timeline.list("c", { kinds: ["tool"] }).length, 1);
  const saved = pending();
  assert.ok(saved);
  if (mode === "cancel") {
    const result = await agent.tools.run({
      conversation: "c", source: "test", turnKind: "chat",
      grants: [{ tool: "step" }], call: { name: "step", args: {} },
    });
    assert.equal(result.content, "done step 2");
    assert.equal(pending(), saved);
  }
  assert.equal((await send("continue")).kind, "spoke");
  assert.equal(agent.timeline.list("c", { kinds: ["journal.notice"] }).length, 0);
} else if (mode === "recover") {
  // Force the delete to fail after insertion and check that both writes roll back.
  const saved = pending();
  assert.ok(saved);
  store.sql.exec(`CREATE TEMP TRIGGER block_cleanup BEFORE DELETE ON kv_session WHEN OLD.owner='journal'
    BEGIN SELECT RAISE(ABORT, 'cleanup failed'); END`);
  assert.equal((await send("blocked")).kind, "failed");
  assert.equal(requests.length, 0);
  assert.equal(pending(), saved);
  assert.equal(agent.timeline.list("c", { kinds: ["journal.notice"] }).length, 0);
  store.sql.exec("DROP TRIGGER block_cleanup");
  assert.equal((await send("continue")).kind, "spoke");
  assert.equal((await send("again")).kind, "spoke");
  assert.equal(executions, 0);
  const notices = agent.timeline.list("c", { kinds: ["journal.notice"] });
  if (destination === "committed") assert.equal(notices.length, 0);
  else {
    assert.equal(notices.length, 1);
    const content = notices[0].message.content;
    for (const request of requests) assert.equal(request.filter(m => m.content === content).length, 1);
    assert.deepEqual(content.split("\n").slice(1), [
      ...Array.from({ length: 19 }, (_, i) => `${i + 1}. step: returned done step ${i + 1}`),
      "20. step: OUTCOME UNKNOWN",
    ]);
  }
} else {
  assert.equal((await send("ordinary")).kind, "spoke");
  assert.equal(executions, 1);
}
assert.equal(pending(), undefined);
await agent.close();
store.close();
