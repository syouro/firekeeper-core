import { existsSync, linkSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FrozenClock } from "../src/clock.js";
import { createAgent, defineMechanism, type AgentPlugs, type AgentManifest } from "../src/index.js";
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
