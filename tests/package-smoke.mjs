// Run after npm run build, or copy this file into a consumer of the packed release.
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pkg = require("firekeeper-core/package.json");
assert.equal(pkg.peerDependencies["better-sqlite3"], ">=12.10.0 <14");
assert.equal(pkg.peerDependenciesMeta["better-sqlite3"].optional, true);
const json = await import("firekeeper-core/package.json", { with: { type: "json" } });
assert.equal(json.default.version, pkg.version);
const names = {
  "firekeeper-core": "createAgent",
  "firekeeper-core/clock": "FrozenClock",
  "firekeeper-core/adapters/openai": "OpenAICompatibleModel",
  "firekeeper-core/adapters/sqlite": "SqliteStore",
  "firekeeper-core/prompts/en": "PROMPTS_EN",
};
for (const [path, name] of Object.entries(names)) {
  const cjs = require(path);
  const esm = await import(path);
  assert.ok(esm[name], path);
  assert.equal(cjs[name], esm[name], path);
}

for (const load of [require, path => import(path)]) {
  const { createAgent } = await load("firekeeper-core");
  const { FrozenClock } = await load("firekeeper-core/clock");
  const { SqliteStore } = await load("firekeeper-core/adapters/sqlite");
  const store = new SqliteStore(":memory:");
  const agent = createAgent({ system: "instructions", turnKinds: { chat: {} } }, {
    store, clock: new FrozenClock(0),
    model: { async *stream(request) { yield { type: "content", delta: request.system }; } },
  });
  try {
    const result = await agent.dispatch({
      id: "first", turnKind: "chat", conversation: "demo", by: "user",
      source: "test", input: { text: "hello" }, reply: { to: "inline" },
    }).outcome;
    assert.equal(result.text, "instructions");
    assert.equal(agent.timeline.list("demo").length, 2);
  } finally {
    await agent.close();
    store.close();
  }
}
console.log(process.version, "better-sqlite3", require("better-sqlite3/package.json").version,
  "import and require passed for all entry points", process.execArgv);
