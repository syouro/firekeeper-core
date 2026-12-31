import { fork, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite.js";
import { FrozenClock } from "../src/clock.js";
import { createAgent, defineMechanism, type Agent, type AgentManifest, type ModelPort } from "../src/index.js";
import { compileFixture, compileHookTimeout } from "./compile-fixture.js";
import { refs } from "./history-fixture.js";

let root: string;
beforeAll(() => {
  mkdirSync("dist", { recursive: true });
  root = mkdtempSync(resolve("dist/crash-test-"));
  copyFileSync("package.json", join(root, "package.json"));
  copyFileSync("tests/fixtures/crash-input.mjs", join(root, "crash-input.mjs"));
  copyFileSync("tests/fixtures/journal.mjs", join(root, "journal.mjs"));
  copyFileSync("examples/crash-journal.mjs", join(root, "crash-journal.mjs"));
  compileFixture("tsconfig.build.json", join(root, "dist"));
}, compileHookTimeout);
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const event = { id: "first", conversation: "c", turnKind: "chat", source: "test",
  input: { text: "hello" }, by: "user", reply: { to: "inline" } } as const;
const status = (agent: Agent, attempt = "first") => agent.inputRetryStatus("c", "first", attempt, "test", "chat");
const retry = (agent: Agent, id = "retry") => agent.dispatch({ ...event, id }, { retryOf: "first" }).outcome;
const marker = { owner: "kernel", key: "preToolRetry", conversation: "c" };
function open(path: string, manifest: AgentManifest = {}, override?: ModelPort) {
  const store = new SqliteStore(path);
  const inputs: unknown[] = [];
  const agent = createAgent({ turnKinds: { chat: {} }, mechanisms: [refs], ...manifest }, {
    store, clock: new FrozenClock(2), onWarning() {},
    model: override ?? { async *stream({ messages }) {
      inputs.push(messages.at(-1)?.content);
      yield { type: "content", delta: "ok" };
    } },
  });
  cleanup.push(async () => { try { await agent.close(); } finally { store.close(); } });
  return { agent, store, inputs, saved: () => store.readKv("session", marker) };
}

let serial = 0;
function crash(phase = "model") {
  const path = join(root, ++serial + ".db");
  const child = spawnSync(process.execPath, ["crash-input.mjs", path, phase], { cwd: root, timeout: 10_000, encoding: "utf8" });
  expect(child.error).toBeUndefined();
  expect(child.signal, child.stderr).toBe("SIGKILL");
  return path;
}

it("retries a killed model request explicitly with the original complete context", async () => {
  const { agent, store, inputs, saved } = open(crash());
  const accepted = store.acceptedInput("c", "first")!;
  expect(accepted).toMatchObject({ state: "active", toolPipelineStarted: false });
  expect(status(agent)).toBe("ready");
  expect(status(agent, "older")).toBe("retry_state_changed");
  expect(await agent.dispatch({ ...event, id: "bad", input: { text: "changed" } }, { retryOf: "first" }).outcome)
    .toMatchObject({ kind: "failed", reason: "invalid" });
  expect(await retry(agent)).toMatchObject({ kind: "spoke", acceptedInput: { messageId: accepted.messageId } });
  expect(inputs).toEqual(["hello[one,two]"]);
  expect(saved()).toBeUndefined();
  expect(agent.timeline.list("c", { kinds: ["user"] })).toHaveLength(1);
  expect(await retry(agent, "again")).toMatchObject({ kind: "failed", reason: "invalid" });
}, 15_000);

it.each(["context", "tool"])("rejects a kill during %s without exposing a retry marker", async phase => {
  const { agent, store, inputs, saved } = open(crash(phase));
  expect(agent.timeline.list("c", { kinds: ["refs.item"] })).toHaveLength(phase === "context" ? 1 : 2);
  expect(saved()).toBeUndefined();
  expect(status(agent)).toBe(phase === "context" ? "retry_state_changed" : "retry_tool_started");
  expect(await retry(agent)).toMatchObject({ kind: "failed", reason: "invalid" });
  expect(inputs).toEqual([]);
  if (phase === "tool") {
    const id = store.acceptedInput("c", "first")!.messageId;
    store.expireRetryForMessage("c", id);
    expect(() => store.updateAcceptedInput("c", "first", {
      state: "failed", failureReason: "model", lastEventId: "first", toolPipelineStarted: false,
    })).toThrow(/tool pipeline/);
    expect(store.acceptedInput("c", "first")).toMatchObject({ state: "active", toolPipelineStarted: true });
  }
}, 15_000);

it.each(["replace", "delete", "context"])("invalidates crash eligibility on a %s edit", async mode => {
  const { agent, store, saved } = open(crash());
  const id = store.acceptedInput("c", "first")!.messageId;
  expect(status(agent)).toBe("ready");
  expect(await agent.editHistory("c", editor => {
    if (mode === "replace") editor.replaceText(id, "changed");
    else editor.deleteMessages([mode === "delete" ? id : agent.timeline.list("c").at(-1)!.id]);
  })).toMatchObject({ ok: true });
  if (mode === "replace") expect(store.acceptedInput("c", "first")).toMatchObject({ state: "failed", failureReason: "invalid" });
  if (mode === "delete") expect(store.acceptedInput("c", "first")).toBeUndefined();
  expect(saved()).toBeUndefined();
  expect(await retry(agent)).toMatchObject({ kind: "failed", reason: "invalid" });
}, 15_000);

it("fails closed on legacy, malformed and mismatched markers", async () => {
  const { agent, store, saved } = open(crash());
  const value = JSON.parse(saved()!);
  for (const patch of [{ version: 2 }, { messageId: -1 }, { acceptedId: "other" }, { lastEventId: "other" }, { instance: "" }]) {
    store.writeKv("session", marker, JSON.stringify({ ...value, ...patch }), 1);
    expect(status(agent)).toBe("retry_state_changed");
  }
  store.writeKv("session", marker, "{", 1);
  expect(status(agent)).toBe("retry_state_changed");
  store.deleteKv("session", marker);
  expect(status(agent)).toBe("retry_state_changed");
  expect(await retry(agent)).toMatchObject({ kind: "failed", reason: "invalid" });
}, 15_000);

it("rechecks tool evidence after gates before claiming a retry", async () => {
  const gate = defineMechanism({ id: "guard", mount: () => ({
    hooks: [{ at: "beforeTurn", kind: "gate", turnKinds: ["chat"], id: "guard.check",
      run() {
        store.updateAcceptedInput("c", "first", { state: "active", lastEventId: "first", toolPipelineStarted: true });
        return { pass: true };
      } }],
  }) });
  const { agent, store } = open(crash(), { mechanisms: [refs, gate], gateOrder: ["guard.check"] });
  expect(status(agent)).toBe("ready");
  expect(await retry(agent)).toMatchObject({ kind: "failed", reason: "invalid" });
  expect(status(agent)).toBe("retry_tool_started");
}, 15_000);

it("rejects a live attempt on the same instance and a second SQLite connection", async () => {
  const path = join(root, "live.db");
  let release!: () => void, entered!: () => void;
  const wait = new Promise<void>(r => { release = r; });
  const started = new Promise<void>(r => { entered = r; });
  const { agent, saved } = open(path, {}, { async *stream() {
    entered();
    await wait;
    yield { type: "content", delta: "done" };
  } });
  const turn = agent.dispatch(event);
  try {
    await started;
    expect(saved()).toBeDefined();
    expect(status(agent)).toBe("retry_state_changed");
    const other = open(path);
    expect(status(other.agent)).toBe("retry_state_changed");
    expect(await retry(other.agent)).toMatchObject({ kind: "failed", reason: "invalid" });
  } finally { release(); }
  expect((await turn.outcome).kind).toBe("spoke");
  expect(saved()).toBeUndefined();
});

it("preserves ordinary failed/model retry without a marker", async () => {
  let fail = true;
  const { agent, saved } = open(":memory:", {}, { async *stream() {
    if (fail) throw new Error("model error");
    yield { type: "content", delta: "done" };
  } });
  expect(await agent.dispatch(event).outcome).toMatchObject({ kind: "failed", reason: "model" });
  expect(saved()).toBeUndefined();
  expect(status(agent)).toBe("ready");
  fail = false;
  expect((await retry(agent)).kind).toBe("spoke");
});

it.each(["tool", "spoke", "failure", "usage"])("does not write or run a tool after losing the attempt during model I/O (%s)", async mode => {
  const path = join(root, "claim-" + mode + ".db");
  const peer = new SqliteStore(path);
  cleanup.push(async () => peer.close());
  let executions = 0;
  const steps = defineMechanism({ id: "steps", mount: () => ({
    tools: [{ name: "step", turnKinds: ["chat"], description: "Step", parameters: {},
      async execute() { executions++; return { content: "unexpected" }; } }],
  }) });
  let winnerMarker: string | undefined;
  let writesBefore: unknown;
  const { agent, store, saved } = open(path, { mechanisms: [steps] }, { async *stream() {
    if (!winnerMarker) {
      // Simulate the claim and subsequent marker of a replacement process on a separate connection.
      const value = JSON.stringify({ ...JSON.parse(saved()!), lastEventId: "winner", instance: randomUUID() });
      peer.sql.transaction(() => {
        peer.updateAcceptedInput("c", "first", { state: "active", toolPipelineStarted: false, lastEventId: "winner" });
        peer.writeKv("session", marker, value, 3);
      });
      winnerMarker = value;
      writesBefore = store.sql.get("SELECT total_changes() AS n");
      if (mode === "failure") throw new Error("late model failure");
      if (mode === "tool") {
        yield { type: "tool_call", call: { name: "step", id: "a", args: {} } };
        return;
      }
      if (mode === "usage") yield { type: "metadata", model: "test", usage: { inputTokens: 9, outputTokens: 1 } };
    }
    yield { type: "content", delta: "late reply" };
  } });
  const turn = agent.dispatch(event);
  const outcome = await turn.outcome;
  expect(winnerMarker).toBeDefined();
  for await (const chunk of turn.stream) expect(chunk.type).not.toBe("metadata");
  expect(executions).toBe(0);
  expect(outcome).toMatchObject({ kind: "failed", reason: "invalid", error: expect.stringContaining("no longer owns") });
  expect(saved()).toBe(winnerMarker);
  expect(store.acceptedInput("c", "first")).toMatchObject({
    state: "active", lastEventId: "winner", toolPipelineStarted: false,
  });
  expect(agent.timeline.list("c").map(r => r.kind)).toEqual(["user"]);
  expect(store.loadConversationUsage("c")).toBeUndefined();
  expect(store.sql.get("SELECT total_changes() AS n")).toEqual(writesBefore);
});

it.each(["reply", "tool", "usage", "failure"])("waits for a competing SQLite writer before %s", async mode => {
  const path = join(root, ++serial + ".db");
  let executions = 0;
  const steps = defineMechanism({ id: "steps", mount: () => ({
    tools: [{ name: "step", turnKinds: ["chat"], description: "Step", parameters: {},
      async execute() { executions++; return { content: "done" }; } }],
  }) });
  let exit: Promise<unknown[]> | undefined;
  let locked = false;
  const released = () => store.sql.get("SELECT value FROM agent_meta WHERE key = 'lock-test'");
  const { agent, store, saved } = open(path, { mechanisms: [steps] }, { async *stream() {
    if (!exit) {
      // Start contention after acceptance, just before the first guarded write.
      const child = fork(new URL("./fixtures/sqlite-lock.mjs", import.meta.url), [path],
        { execArgv: [], timeout: 5000, killSignal: "SIGKILL" });
      exit = once(child, "exit");
      const [message] = await Promise.race([once(child, "message"), exit]);
      if (message !== "locked") throw new Error("Lock fixture exited before acquiring the lock");
      locked = !released();
      child.send("release");
      if (mode === "failure") throw new Error("model failed");
      if (mode === "tool") {
        yield { type: "tool_call", call: { name: "step", id: "a", args: {} } };
        return;
      }
      if (mode === "usage") yield { type: "metadata", model: "test", usage: { inputTokens: 9, outputTokens: 1 } };
    }
    yield { type: "content", delta: "done" };
  } });
  const outcome = await agent.dispatch(event).outcome;
  const visibleAtFinish = released();
  expect(await exit).toEqual([0, null]);
  expect(locked).toBe(true);
  expect(visibleAtFinish).toEqual({ value: "released" });
  expect(saved()).toBeUndefined();
  expect(executions).toBe(mode === "tool" ? 1 : 0);
  if (mode === "failure") {
    expect(outcome).toMatchObject({ kind: "failed", reason: "model" });
    expect(status(agent)).toBe("ready");
  } else {
    expect(outcome.kind).toBe("spoke");
    expect(store.acceptedInput("c", "first")).toMatchObject({ state: "spoke", toolPipelineStarted: mode === "tool" });
    if (mode === "usage") expect(store.loadConversationUsage("c")).toMatchObject({ inputTokens: 9 });
  }
}, 15_000);

it.each(["silent", "spoke"])("checks ownership before %s commit and its callbacks", async mode => {
  let calls = 0, commits = 0;
  const steps = defineMechanism({ id: "steps", mount: () => ({
    tools: [{ name: "step", turnKinds: ["chat"], description: "Step", parameters: {},
      async execute(_, ctx) {
        calls++;
        ctx.onSpokeCommit!(() => { commits++; });
        // Force an ownership mismatch after tool start to isolate the final transaction.
        store.updateAcceptedInput("c", "first", { state: "active", toolPipelineStarted: true, lastEventId: "winner" });
        return { content: "done", end: mode === "silent" ? { kind: "silent" as const } : undefined };
      } }],
  }) });
  const { agent, store } = open(":memory:", { mechanisms: [steps] }, { async *stream() {
    if (!calls) yield { type: "tool_call", call: { name: "step", id: "a", args: {} } };
    else yield { type: "content", delta: "late reply" };
  } });
  expect(await agent.dispatch(event).outcome).toMatchObject({ kind: "failed", reason: "invalid" });
  expect(calls).toBe(1);
  expect(commits).toBe(0);
  expect(store.acceptedInput("c", "first")).toMatchObject({ lastEventId: "winner", state: "active", toolPipelineStarted: true });
  expect(agent.timeline.list("c").map(r => r.kind)).toEqual(["user"]);
});

it("blocks both local agents while a database has two owners and rechecks ownership after close", async () => {
  const path = crash();
  const a = open(path), b = open(path);
  expect(status(a.agent)).toBe("retry_state_changed");
  expect(status(b.agent)).toBe("retry_state_changed");
  await b.agent.close();
  expect(status(a.agent)).toBe("ready");
  expect((await retry(a.agent)).kind).toBe("spoke");
}, 15_000);

it("consumes the old marker at claim and binds a new one to the retry before I/O", async () => {
  const store = new SqliteStore(crash());
  const read = () => store.readKv("session", marker);
  const old = JSON.parse(read()!);
  const observed: unknown[] = [];
  const agent = createAgent({ turnKinds: { chat: {} }, mechanisms: [refs] }, {
    store, clock: new FrozenClock(3),
    onTurnDiagnostic(info) { if (info.phase === "accepted") observed.push(read()); },
    model: { async *stream() {
      observed.push(JSON.parse(read()!));
      yield { type: "content", delta: "done" };
    } },
  });
  try {
    expect((await retry(agent)).kind).toBe("spoke");
    expect(observed).toEqual([undefined, { ...old, instance: expect.not.stringMatching(old.instance), lastEventId: "retry" }]);
    expect(read()).toBeUndefined();
  } finally { await agent.close(); store.close(); }
}, 15_000);

function journalProcess(mode: string, destination: string) {
  const child = spawnSync(process.execPath, ["journal.mjs", destination + ".db", mode, destination],
    { cwd: root, timeout: 10_000, encoding: "utf8" });
  expect(child.error).toBeUndefined();
  if (mode === "kill" || mode === "committed") expect(child.signal, child.stderr).toBe("SIGKILL");
  else expect(child.status, child.stderr).toBe(0);
}

it.each(["inline", "deliver", "caller"])("recovers one factual notice after SIGKILL during %s", destination => {
  journalProcess("kill", destination);
  journalProcess("recover", destination);
}, 25_000);

it.each(["cancel", "model-failure"])("keeps direct tools independent and skips notices for saved rounds after %s", mode => {
  journalProcess(mode, mode);
}, 15_000);

it("clears the example journal after a normal turn and recognizes a reply committed before SIGKILL", () => {
  journalProcess("normal", "normal");
  journalProcess("committed", "committed");
  journalProcess("recover", "committed");
}, 35_000);
