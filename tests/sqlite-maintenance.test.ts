import { existsSync, linkSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FrozenClock } from "../src/clock.js";
import { createAgent, defineMechanism, type AgentPlugs, type AgentManifest, type SqlHandle } from "../src/index.js";
import { SqliteStore } from "../src/adapters/sqlite.js";

let dir: string;
const stores: SqliteStore[] = [];
function open(path: string, options?: { busyTimeoutMs?: number }) {
  const store = new SqliteStore(path, options);
  stores.push(store);
  return store;
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "firekeeper-sqlite-")); });
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  rmSync(dir, { recursive: true, force: true });
});

it("文件库保持默认锁等待时间，可在构造时设为 0 或自定义毫秒数", () => {
  const path = join(dir, "agent.db");
  for (const busyTimeoutMs of [undefined, 0, 1234, 2147483647]) {
    const store = open(path, busyTimeoutMs === undefined ? undefined : { busyTimeoutMs });
    expect(store.sql.get("PRAGMA busy_timeout")).toEqual({ timeout: busyTimeoutMs ?? 5000 });
    store.close();
  }
});

it("reports a rolled-back usage write once and still commits the reply", async () => {
  const store = open(":memory:");
  const errors: unknown[] = [];
  const agent = createAgent({ turnKinds: { chat: {} } }, {
    store, clock: new FrozenClock(1), onHookError(info) { errors.push(info); },
    model: { async *stream() {
      yield { type: "metadata", model: "test", usage: { inputTokens: 9, outputTokens: 1 } };
      yield { type: "content", delta: "done" };
    } },
  });
  try {
    store.sql.exec(`
      CREATE TEMP TRIGGER reject_usage BEFORE INSERT ON conversation_usage
      BEGIN SELECT RAISE(ROLLBACK, 'usage rejected'); END;
    `);
    const outcome = await agent.dispatch({ id: "first", conversation: "c", turnKind: "chat", source: "test",
      input: { text: "hello" }, by: "user", reply: { to: "inline" } }).outcome;
    expect(outcome).toMatchObject({ kind: "spoke", text: "done", usage: { inputTokens: 9 } });
    expect(store.acceptedInput("c", "first")?.state).toBe("spoke");
    expect(store.loadConversationUsage("c")).toBeUndefined();
    expect(errors).toMatchObject([{ hook: "compress.usage", at: "onCompress", error: { message: "usage rejected" } }]);
  } finally { await agent.close(); }
});

it("无效 busyTimeoutMs 在建库前被拒绝", () => {
  const path = join(dir, "invalid.db");
  for (const busyTimeoutMs of [-1, 1.5, NaN, Infinity, 2147483648, Number.MAX_SAFE_INTEGER + 1, "0", null]) {
    expect(() => Reflect.construct(SqliteStore, [path, { busyTimeoutMs }])).toThrow(/busyTimeoutMs/);
  }
  expect(existsSync(path)).toBe(false);
});

it("checkpoint 只接受四种模式，默认返回 WAL 帧统计，TRUNCATE 后帧数归零", () => {
  const store = open(join(dir, "wal.db"));
  store.ensureConversation("example", 42);
  expect(store.checkpoint().log).toBeGreaterThan(0);
  for (const mode of ["PASSIVE", "FULL", "RESTART"] as const) {
    const result = store.checkpoint(mode);
    expect(result.busy).toBe(0);
    expect(result.checkpointed).toBe(result.log);
  }
  expect(store.checkpoint("TRUNCATE")).toEqual({ busy: 0, log: 0, checkpointed: 0 });
  expect(() => Reflect.apply(store.checkpoint, store, ["INVALID"])).toThrow(/checkpoint/);
});

it.each(["file", "memory"])("%s 库可直接备份，重开副本还原备份时的状态", async source => {
  const store = open(source === "memory" ? ":memory:" : join(dir, "agent.db"));
  if (source === "memory") expect(store.checkpoint()).toEqual({ busy: 0, log: -1, checkpointed: -1 });
  const id = store.getAgentId();
  store.ensureConversation("demo", 42);
  const address = { owner: "trial", key: "claimed", conversation: "demo" };
  store.writeKv("session", address, "42", 42);
  const copy = join(dir, "backup.db");
  await expect(store.backup(copy)).resolves.toBeUndefined();
  store.writeKv("session", address, "43", 43);
  store.close();
  const restored = open(copy);
  expect(restored.getAgentId()).toBe(id);
  expect(restored.conversation("demo")).toMatchObject({ id: "demo", createdAt: 42 });
  expect(restored.readKv("session", address)).toBe("42");
});

it("备份用同一个去除首尾空白的路径检查源文件和调用驱动", async () => {
  const source = join(dir, "source.db");
  const dest = join(dir, "backup copy.db");
  const store = open(source);
  const agentId = store.getAgentId();
  const backup = vi.spyOn(Database.prototype, "backup");
  try {
    await expect(store.backup(`  ${source} `)).rejects.toThrow(/same file/);
    expect(backup).not.toHaveBeenCalled();
    await store.backup(`  ${dest} \t`);
    expect(backup).toHaveBeenCalledWith(dest);
    expect(open(dest).getAgentId()).toBe(agentId);
  } finally {
    backup.mockRestore();
  }
});

it("拒绝备份到同一文件，保留驱动的目标路径错误", async () => {
  const path = join(dir, "source.db");
  const store = open(path);
  const alias = join(dir, "alias.db");
  linkSync(path, alias);
  await expect(store.backup(path)).rejects.toThrow(/same file/);
  await expect(store.backup(alias)).rejects.toThrow(/same file/);
  await expect(store.backup(path + "\0copy")).rejects.toThrow(/destination file path/);
  await expect(store.backup(join(dir, "missing", "backup.db"))).rejects.toThrow(/directory/);
});

it("关闭打断未完成的备份，稍后等待仍能拿到拒绝，关闭后两个操作都明确报错", async () => {
  const store = open(join(dir, "source.db"));
  const dest = join(dir, "interrupted.db");
  const pending = store.backup(dest);
  store.close();
  await new Promise<void>(resolve => setImmediate(resolve));
  await expect(pending).rejects.toThrow(/SqliteStore is closed.*backup/);
  expect(() => store.checkpoint()).toThrow(/SqliteStore is closed.*checkpoint/);
  await expect(store.backup(dest)).rejects.toThrow(/SqliteStore is closed.*backup/);
  expect(existsSync(dest)).toBe(false);
});

function start(store: SqliteStore, onWarning: AgentPlugs["onWarning"], manifest: AgentManifest = {}) {
  return createAgent(manifest, {
    store, clock: new FrozenClock(0), onWarning,
    model: { async *stream() { throw new Error("unexpected request"); } },
  });
}

function openLegacy(path: string) {
  const legacy = open(path);
  // Restore the pre-011 summary schema before populating the legacy columns.
  legacy.sql.exec(`
    ALTER TABLE summaries DROP COLUMN inherited;
    ALTER TABLE summary_revisions DROP COLUMN inherited;
    DELETE FROM _migrations WHERE owner = 'kernel' AND id = '011';
  `);
  return legacy;
}

const message = (content: string) => ({ kind: "user", payload: JSON.stringify({ role: "user", content }) });

it("upgrades zero-cutoff recaps and preserves inherited active and archived summaries across reopen", async () => {
  const path = join(dir, "legacy.db");
  const legacy = openLegacy(path);
  legacy.ensureConversation("kid", 1);
  legacy.ensureConversation("local", 1);
  legacy.insertMessages("local", [message("covered")], 1);
  legacy.sql.exec(`
    INSERT INTO summaries VALUES ('kid', 0, 'parent', 1), ('local', 8, 'local history', 2);
    INSERT INTO summary_revisions (conversation_id, upto, content, updated_at, archived_at)
      VALUES ('kid', 0, 'earlier', 0, 1), ('local', 3, 'local revision', 1, 2);
  `);
  legacy.close();
  const upgraded = open(path);
  expect(upgraded.loadSummary("kid")).toEqual({ upto: 0, content: "parent", updatedAt: 1, inherited: true });
  expect(upgraded.loadSummary("local")).toEqual({ upto: 8, content: "local history", updatedAt: 2 });
  const agent = start(upgraded, undefined, { compress: { thresholdTokens: 100, keepRecentTurns: 1 } });
  try {
    expect(await agent.compress.now("kid", { rebuild: true })).toEqual({ ok: false, reason: "not-rebuildable" });
  } finally { await agent.close(); }
  upgraded.saveSummary("kid", { upto: 9, content: "merged", updatedAt: 3, inherited: true });
  upgraded.saveSummary("kid", { upto: 12, content: "latest", updatedAt: 4, inherited: true });
  upgraded.close();

  const reopened = open(path);
  expect(reopened.appliedMigrations("kernel").filter(id => id === "011")).toHaveLength(1);
  expect(reopened.loadSummary("kid")).toEqual({ upto: 12, content: "latest", updatedAt: 4, inherited: true });
  expect(reopened.sql.all("SELECT content, inherited FROM summary_revisions ORDER BY id")).toEqual([
    { content: "earlier", inherited: 1 }, { content: "local revision", inherited: 0 },
    { content: "parent", inherited: 1 }, { content: "merged", inherited: 1 },
  ]);
  expect(reopened.sql.all("PRAGMA foreign_key_check")).toEqual([]);
});

it.each(["compressed", "selective", "selective then compressed", "empty"])("protects a legacy %s fork when its cutoff is positive", async scenario => {
  const path = join(dir, "legacy-fork.db");
  const legacy = openLegacy(path);
  legacy.ensureConversation("parent", 1);
  legacy.insertMessages("parent", [message("only in parent")], 1);
  legacy.createConversation({ id: "child", createdAt: 2, updatedAt: 2, forkFrom: "parent" });
  const ids = scenario === "empty" ? [] : legacy.insertMessages("child", [message("visible"), message("recent")], 2);
  const compressed = scenario === "compressed" || scenario === "selective then compressed";
  const upto = compressed ? ids[1] : ids[0] ?? 1;
  if (compressed) {
    // A selective fork remaps the view fork's zero cutoff to its first local ID before compression archives it.
    const previous = scenario === "compressed" ? 0 : ids[0];
    legacy.sql.run(`INSERT INTO summary_revisions (conversation_id, upto, content, updated_at, archived_at)
      VALUES ('child', ?, 'parent recap', 2, 3)`, previous);
  }
  legacy.sql.run("INSERT INTO summaries VALUES ('child', ?, 'inherited recap', 3)", upto);
  legacy.close();

  const store = open(path);
  // Even an empty fork can later accumulate enough local rows to pass the ordinary size check.
  if (scenario === "empty") store.insertMessages("child", [message("new"), message("latest")], 4);
  const agent = start(store, undefined, { compress: { thresholdTokens: 100, keepRecentTurns: 1 } });
  try {
    expect(agent.compress.canRebuildFromStoredRows("child")).toBe(false);
    expect(await agent.compress.now("child", { rebuild: true })).toEqual({ ok: false, reason: "not-rebuildable" });
    expect(store.loadSummary("child")).toEqual({ upto, content: "inherited recap", updatedAt: 3, inherited: true });
    if (compressed) expect(store.sql.get("SELECT inherited FROM summary_revisions WHERE conversation_id = 'child'"))
      .toEqual({ inherited: 1 });
  } finally { await agent.close(); }
});

it("warns the second active agent across connections and releases each agent exactly once", async () => {
  const path = join(dir, "shared.db");
  const a = open(path), b = open(path);
  const warn = vi.fn();
  const first = start(a, warn);
  expect(warn).not.toHaveBeenCalled();
  const second = start(b, warn);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "SQLITE_MULTIPLE_AGENTS" }));
  await Promise.all([first.close(), first.close()]);
  const third = start(b, warn);
  expect(warn).toHaveBeenCalledTimes(2);
  await Promise.all([second.close(), third.close()]);
  await start(open(path), warn).close();
  expect(warn).toHaveBeenCalledTimes(2);
});

it("does not warn after close even when a close hook fails or assembly previously failed", async () => {
  const store = open(join(dir, "retry.db"));
  const warn = vi.fn();
  expect(() => start(store, warn, { maxToolRounds: 0 })).toThrow();
  const cleanup = defineMechanism({ id: "cleanup", mount: () => ({
    onClose() { throw new Error("hook failure"); },
  }) });
  await expect(start(store, warn, { mechanisms: [cleanup] }).close()).rejects.toThrow("hook failure");
  await start(store, warn).close();
  expect(warn).not.toHaveBeenCalled();
});

it("skips memory stores and independent files including a backup with the same agent id", async () => {
  const warn = vi.fn();
  const memory = open(":memory:");
  const file = open(join(dir, "file.db"));
  const copy = join(dir, "copy.db");
  const agents = [start(memory, warn), start(memory, warn), start(file, warn)];
  await file.backup(copy);
  agents.push(start(open(copy), warn));
  expect(warn).not.toHaveBeenCalled();
  await Promise.all(agents.map(agent => agent.close()));
});

const firstMigration = {
  id: "1",
  up(sql: SqlHandle) {
    sql.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes VALUES(1, 'original')");
  },
};
const secondMigration = {
  id: "2",
  up(sql: SqlHandle) {
    sql.exec("ALTER TABLE notes ADD COLUMN revision INTEGER DEFAULT 2; UPDATE notes SET body = 'upgraded'");
  },
};
const localModel = { async *stream() {} };

it.each(["mount", "layout"] as const)("rolls back migrations and writes on %s failure and reopens with v1", async stage => {
  const path = join(dir, "upgrade.db");
  const clock = new FrozenClock(0);
  const v1 = defineMechanism({ id: "notes", storage: { tables: ["notes"], migrations: [firstMigration] },
    mount: ({ storage }) => ({ exports: storage.sql.get("SELECT * FROM notes") }) });
  const initial = open(path);
  const original = createAgent({ mechanisms: [v1] }, { store: initial, clock, model: localModel });
  expect(original.use(v1)).toEqual({ id: 1, body: "original" });
  await original.close();
  initial.close();

  const store = open(path);
  const v2 = defineMechanism({ id: "notes", storage: {
    tables: ["notes"], migrations: [firstMigration, secondMigration],
    keys: { version: { category: "state", scope: "agent" } },
  }, mount({ storage }) {
    expect(storage.sql.get("SELECT * FROM notes")).toEqual({ id: 1, body: "upgraded", revision: 2 });
    storage.kv.set("version", 2);
    storage.sql.transaction(() => storage.sql.run("INSERT INTO notes VALUES (2, 'mounted', 2)"));
    if (stage === "mount") throw new Error("mount failed");
    return {};
  } });
  expect(() => createAgent({
    mechanisms: [v2], turnKinds: { chat: { layout: { system: ["missing"] } } },
  }, { store, clock, model: localModel })).toThrow(stage === "mount" ? /mount failed/ : /unregistered slot/);
  store.close();

  const reopened = open(path);
  const restored = createAgent({ mechanisms: [v1] }, { store: reopened, clock, model: localModel });
  try {
    expect(reopened.appliedMigrations("notes")).toEqual(["1"]);
    expect(reopened.sql.all("SELECT * FROM notes")).toEqual([{ id: 1, body: "original" }]);
    expect(reopened.readKv("agent", { owner: "notes", key: "version" })).toBeUndefined();
  } finally { await restored.close(); }
});

it("rolls back earlier mechanisms when a later migration fails ownership validation", () => {
  const store = open(":memory:");
  const earlier = defineMechanism({ id: "notes", storage: { tables: ["notes"], migrations: [firstMigration] }, mount: () => ({}) });
  const later = defineMechanism({ id: "later", storage: {
    migrations: [{ id: "1", up(sql) { sql.exec("ALTER TABLE notes ADD COLUMN unexpected TEXT"); } }],
  }, mount: () => ({}) });
  expect(() => createAgent({ mechanisms: [earlier, later] }, { store, clock: new FrozenClock(0), model: localModel }))
    .toThrow(/unowned table/);
  expect(store.appliedMigrations("notes")).toEqual([]);
  expect(store.schemaObjects().some(o => o.table === "notes")).toBe(false);
});

it("disarms timers and releases the database when deferred constraints fail at startup commit", async () => {
  const store = open(join(dir, "deferred.db"));
  const clock = new FrozenClock(0);
  const onWarning = vi.fn();
  const plugs = { store, clock, model: localModel, onWarning };
  const fired = vi.fn();
  const timer = defineMechanism({ id: "demo", mount: ({ timers }) => ({
    exports: timers, timerHandlers: [{ id: "demo.tick", run: fired }],
  }) });
  const seed = createAgent({ mechanisms: [timer] }, plugs);
  seed.use(timer).set({ key: "t", handler: "demo.tick", schedule: { at: 20 } });
  await seed.close();

  const invalid = defineMechanism({ id: "bad", storage: {
    tables: ["parents", "children"],
    migrations: [{ id: "1", up(sql) {
      sql.exec("CREATE TABLE parents(id INTEGER PRIMARY KEY);" +
        "CREATE TABLE children(parent INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED)");
    } }],
  }, mount({ storage }) {
    storage.sql.run("INSERT INTO children VALUES(1)");
    return {};
  } });
  expect(() => createAgent({ mechanisms: [timer, invalid] }, plugs)).toThrow(/FOREIGN KEY/i);
  expect(store.appliedMigrations("bad")).toEqual([]);
  clock.advance(20);
  expect(fired).not.toHaveBeenCalled();
  const retry = createAgent({ mechanisms: [timer] }, plugs);
  try {
    clock.advance(0);
    expect(fired).toHaveBeenCalledOnce();
    expect(onWarning).not.toHaveBeenCalled();
  } finally { await retry.close(); }
});

it("rejects missing transaction support before any mechanism can write", () => {
  const store = open(":memory:");
  const mount = vi.fn(() => ({}));
  const feature = defineMechanism({ id: "demo", mount });
  Object.defineProperty(store.sql, "transaction", { value: undefined });
  expect(() => createAgent({ mechanisms: [feature] }, { store, clock: new FrozenClock(0), model: localModel }))
    .toThrow(/AgentStore.sql.transaction.*atomic/);
  expect(mount).not.toHaveBeenCalled();
});
