import { sqliteFiles } from "./sqlite-agents.js";
import { hasInheritedRecap } from "../summary.js";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { AcceptedInputRow, AcceptedInputState, AgentStore, AuxiliaryExecution, AuxiliaryExecutionStart, ConversationUsage, ConversationRow, ConversationSummary, KvAddress, KvSpace, MessageFilter, MessageOrigin, MessageRow, SchemaObject, SqlHandle, SqlRow, SqlValue, StoredRow, TimerRow, ToolPermit } from "../types.js";

// 核自己的迁移在构造时跑，new 之后会话方法就能直接用；机制的迁移由核在 createAgent 里跑。
const KERNEL_MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: "001",
    sql: `
      CREATE TABLE agent_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE conversations (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        payload TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX messages_conversation ON messages(conversation_id, id);
    `,
  },
  {
    // agent 键与 session 键分表：SQLite 主键里的 NULL 互不相等，同一个 agent 键会被写出多行。
    id: "002",
    sql: `
      CREATE TABLE kv_agent (
        owner TEXT NOT NULL, key TEXT NOT NULL,
        value TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, key)
      );
      CREATE TABLE kv_session (
        owner TEXT NOT NULL, key TEXT NOT NULL,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        value TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, key, conversation_id)
      );
      CREATE INDEX kv_session_conversation ON kv_session(conversation_id);
      CREATE TABLE kv_secret (
        owner TEXT NOT NULL, key TEXT NOT NULL,
        value TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, key)
      );
    `,
  },
  {
    // SQLite 加 NOT NULL 列必须给默认值；写口每次都显式给种类，默认值只为这条 ALTER 存在。
    // 列名不用 by：BY 是 SQL 关键字。
    id: "003",
    sql: `
      ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'user';
      UPDATE messages SET kind = json_extract(payload, '$.role');
      ALTER TABLE messages ADD COLUMN origin_by TEXT;
      ALTER TABLE messages ADD COLUMN origin_source TEXT;
      ALTER TABLE messages ADD COLUMN origin_event TEXT;
      ALTER TABLE messages ADD COLUMN once_key TEXT;
      CREATE UNIQUE INDEX messages_once_key ON messages(once_key);
    `,
  },
  {
    // 主键是（工具，键）两项：只比键的话，批过写某目录，删同目录也放行了。
    id: "004",
    sql: `
      CREATE TABLE tool_permits (
        tool TEXT NOT NULL, key TEXT NOT NULL, granted_at INTEGER NOT NULL,
        PRIMARY KEY (tool, key)
      );
    `,
  },
  {
    // 覆盖前归档，避免摘要退化时只能靠整库备份恢复。
    id: "005",
    sql: `
      CREATE TABLE summaries (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        upto INTEGER NOT NULL, content TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE summary_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        upto INTEGER NOT NULL, content TEXT NOT NULL,
        updated_at INTEGER NOT NULL, archived_at INTEGER NOT NULL
      );
      CREATE INDEX summary_revisions_conversation ON summary_revisions(conversation_id, id);
    `,
  },
  {
    // fork 的来源只作记录：分支不读父会话，所以不加外键，父会话照样能删。
    id: "006",
    sql: `
      ALTER TABLE conversations ADD COLUMN fork_from TEXT;
      ALTER TABLE conversations ADD COLUMN fork_at INTEGER;
    `,
  },
  {
    // 不加外键：卸掉的机制的定时器要留着，装回来照旧。
    id: "007",
    sql: `
      CREATE TABLE timers (
        owner TEXT NOT NULL, key TEXT NOT NULL, handler TEXT NOT NULL,
        schedule TEXT NOT NULL, payload TEXT, missed TEXT NOT NULL,
        next_at INTEGER NOT NULL, last_run_at INTEGER, revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, key)
      );
      CREATE INDEX timers_next_at ON timers(next_at);
    `,
  },
  {
    id: "008",
    sql: `
      CREATE TABLE accepted_inputs (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        input_id TEXT NOT NULL,
        message_id INTEGER NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
        accepted_at INTEGER NOT NULL,
        source TEXT NOT NULL, turn_kind TEXT NOT NULL, input_digest TEXT NOT NULL,
        last_event_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('active', 'spoke', 'silent', 'failed')),
        failure_reason TEXT CHECK (failure_reason IN ('cancelled', 'invalid', 'model', 'mechanism', 'internal')),
        tool_pipeline_started INTEGER NOT NULL DEFAULT 0 CHECK (tool_pipeline_started IN (0, 1)),
        PRIMARY KEY (conversation_id, input_id)
      );
    `,
  },
  {
    id: "009",
    sql: `
      CREATE TABLE conversation_usage (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
        cache_hit_tokens INTEGER, updated_at INTEGER NOT NULL
      );
      CREATE TABLE auxiliary_tool_executions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL, request_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        call_id TEXT NOT NULL, tool_name TEXT NOT NULL, args_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('started','returned','failed')),
        result_json TEXT, started_at INTEGER NOT NULL, finished_at INTEGER
      );
      CREATE INDEX auxiliary_tool_executions_operation ON auxiliary_tool_executions(operation_id, ordinal);
      CREATE INDEX auxiliary_tool_executions_conversation ON auxiliary_tool_executions(conversation_id, id);
    `,
  },
  { id: "010", sql: "ALTER TABLE messages ADD COLUMN origin_speaker TEXT;" },
  {
    id: "011",
    sql: `
      ALTER TABLE summaries ADD COLUMN inherited INTEGER NOT NULL DEFAULT 0 CHECK (inherited IN (0, 1));
      ALTER TABLE summary_revisions ADD COLUMN inherited INTEGER NOT NULL DEFAULT 0 CHECK (inherited IN (0, 1));
      -- A selective fork can remap zero to its first local ID. A later merge archives that cutoff.
      UPDATE summary_revisions AS r SET inherited = 1
      WHERE r.upto = 0 OR NOT EXISTS (
        SELECT 1 FROM messages m WHERE m.conversation_id = r.conversation_id AND m.id < r.upto
      );
      UPDATE summaries SET inherited = 1
      WHERE upto = 0
         OR conversation_id IN (SELECT conversation_id FROM summary_revisions WHERE inherited = 1)
         OR NOT EXISTS (
           SELECT 1 FROM messages
           WHERE messages.conversation_id = summaries.conversation_id AND messages.id < summaries.upto
         );
    `,
  },
];

interface RawTimerRow {
  owner: string; key: string; handler: string; schedule: string; payload: string | null; missed: string;
  next_at: number; last_run_at: number | null; revision: number; created_at: number; updated_at: number;
}

function timerRow(row: RawTimerRow): TimerRow {
  return {
    owner: row.owner, key: row.key, handler: row.handler, schedule: row.schedule,
    ...(row.payload !== null ? { payload: row.payload } : {}),
    missed: row.missed, nextAt: row.next_at,
    ...(row.last_run_at !== null ? { lastRunAt: row.last_run_at } : {}),
    revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

const MESSAGE_COLUMNS = "id, conversation_id, kind, payload, origin_by, origin_source, origin_event, origin_speaker, once_key, created_at";

interface RawMessageRow {
  id: number;
  conversation_id: string;
  kind: string;
  payload: string;
  origin_by: string | null;
  origin_source: string | null;
  origin_event: string | null;
  origin_speaker: string | null;
  once_key: string | null;
  created_at: number;
}

function storedRow(row: RawMessageRow): StoredRow {
  return {
    id: row.id,
    conversation: row.conversation_id,
    kind: row.kind,
    payload: row.payload,
    ...(row.origin_by !== null && row.origin_source !== null
      ? { origin: { by: row.origin_by as MessageOrigin["by"], source: row.origin_source,
        ...(row.origin_event !== null ? { event: row.origin_event } : {}),
        ...(row.origin_speaker !== null ? { speaker: JSON.parse(row.origin_speaker) as MessageOrigin["speaker"] } : {}) } }
      : {}),
    ...(row.once_key !== null ? { onceKey: row.once_key } : {}),
    createdAt: row.created_at,
  };
}

const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ");

const KERNEL_TABLES = ["_migrations", "agent_meta", "conversations", "messages", "kv_agent", "kv_session", "kv_secret", "tool_permits", "summaries", "summary_revisions", "timers", "accepted_inputs", "conversation_usage", "auxiliary_tool_executions"] as const;

function checkInputState(state: AcceptedInputState): void {
  if (!["active", "spoke", "silent", "failed"].includes(state.state)
    || (state.state === "failed") !== (state.failureReason !== undefined)
    || (state.failureReason !== undefined && !["cancelled", "invalid", "model", "mechanism", "internal"].includes(state.failureReason))
    || typeof state.toolPipelineStarted !== "boolean" || !state.lastEventId?.trim()) throw new Error("Invalid input attempt state");
}

function sqlHandle(db: Database.Database): SqlHandle {
  return {
    exec(sql) { db.exec(sql); },
    run(sql, ...params) {
      const result = db.prepare(sql).run(...params);
      return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
    },
    get(sql, ...params) { return db.prepare(sql).get(...params) as SqlRow | undefined; },
    all(sql, ...params) { return db.prepare(sql).all(...params) as SqlRow[]; },
    transaction(fn) { return db.transaction(fn).immediate(); },
  };
}

interface FileConnection {
  fileId: string;
  database: WeakRef<Database.Database>;
}

// 按文件身份匹配不同路径。弱引用让连接的寿命仍由持有者决定。
const fileConnections = new Set<FileConnection>();
const collectedConnection = new FinalizationRegistry<FileConnection>(entry => fileConnections.delete(entry));

function fileId(path: string): string {
  const { dev, ino } = statSync(path, { bigint: true });
  return `${dev}:${ino}`;
}

// 宿主核验借用本进程已打开的业务库。只读快照不执行迁移，也不接管连接的关闭。
export function withExistingSqlite<T>(path: string, mode: "read", work: (sql: Pick<SqlHandle, "get" | "all">) => T): T;
export function withExistingSqlite<T>(path: string, mode: "write", work: (sql: SqlHandle) => T): T;
export function withExistingSqlite<T>(path: string, mode: "read" | "write", work: (sql: SqlHandle) => T): T {
  const id = fileId(path.trim());
  let borrowed: Database.Database | undefined;
  for (const entry of fileConnections) {
    if (entry.fileId !== id) continue;
    borrowed = entry.database.deref();
    if (borrowed?.open) break;
    borrowed = undefined;
  }
  const db = borrowed ?? new Database(path, {
    fileMustExist: true,
    ...(mode === "read" ? { readonly: true, timeout: 0 } : {}),
  });
  try {
    const run = db.transaction(() => work(sqlHandle(db)));
    return mode === "read" ? run.deferred() : run.immediate();
  } finally {
    if (!borrowed) db.close();
  }
}

const CHECKPOINT_MODES = ["PASSIVE", "FULL", "RESTART", "TRUNCATE"] as const;
type CheckpointResult = { busy: number; log: number; checkpointed: number };

// 从 Hearth 的 sqlite-open 与会话 repo 抽取建库、稳定排序和事务写入；不带机制表。
/** SQLite persistence for one active agent instance per database. Close the agent before the store. */
export class SqliteStore implements AgentStore {
  private readonly db: Database.Database;
  private readonly fileConnection?: FileConnection;
  readonly sql: SqlHandle;
  readonly kernelTables = KERNEL_TABLES;

  /** Open a file or :memory: database. The default busy timeout is 5000 ms. */
  constructor(path: string, { busyTimeoutMs = 5000 }: { busyTimeoutMs?: number } = {}) {
    // better-sqlite3 以有符号 32 位毫秒数设置 SQLite 的锁等待时间。
    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 0x7fffffff) {
      throw new RangeError("busyTimeoutMs must be an integer from 0 to 2147483647");
    }
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { timeout: busyTimeoutMs });
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.sql = sqlHandle(this.db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        owner TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (owner, id)
      );
    `);
    for (const migration of KERNEL_MIGRATIONS) {
      this.db.transaction(() => {
        if (this.appliedMigrations("kernel").includes(migration.id)) return;
        this.db.exec(migration.sql);
        this.recordMigration("kernel", migration.id);
      })();
    }
    if (!this.db.memory) {
      this.fileConnection = { fileId: fileId(path.trim()), database: new WeakRef(this.db) };
      sqliteFiles.set(this, this.fileConnection.fileId);
      fileConnections.add(this.fileConnection);
      collectedConnection.register(this.db, this.fileConnection, this.fileConnection);
    }
  }

  getAgentId(): string {
    this.db.prepare("INSERT OR IGNORE INTO agent_meta (key, value) VALUES ('agent_id', ?)").run(randomUUID());
    const row = this.db.prepare("SELECT value FROM agent_meta WHERE key = 'agent_id'").get() as { value: string };
    return row.value;
  }

  ensureConversation(id: string, at: number): void {
    this.db.prepare("INSERT OR IGNORE INTO conversations (id, created_at, updated_at) VALUES (?, ?, ?)").run(id, at, at);
  }

  hasConversation(id: string): boolean {
    return this.db.prepare("SELECT 1 FROM conversations WHERE id = ?").get(id) !== undefined;
  }

  conversation(id: string): ConversationRow | undefined {
    const row = this.db.prepare("SELECT id, created_at, updated_at, fork_from, fork_at FROM conversations WHERE id = ?").get(id) as
      { id: string; created_at: number; updated_at: number; fork_from: string | null; fork_at: number | null } | undefined;
    if (!row) return undefined;
    return this.conversationRow(row);
  }

  listConversations(): ConversationRow[] {
    const rows = this.db.prepare(
      "SELECT id, created_at, updated_at, fork_from, fork_at FROM conversations ORDER BY created_at ASC, id COLLATE BINARY ASC",
    ).all() as Array<{
      id: string; created_at: number; updated_at: number; fork_from: string | null; fork_at: number | null;
    }>;
    return rows.map(row => this.conversationRow(row));
  }

  private conversationRow(row: {
    id: string; created_at: number; updated_at: number; fork_from: string | null; fork_at: number | null;
  }): ConversationRow {
    return {
      id: row.id, createdAt: row.created_at, updatedAt: row.updated_at,
      ...(row.fork_from !== null ? { forkFrom: row.fork_from } : {}),
      ...(row.fork_at !== null ? { forkAt: row.fork_at } : {}),
    };
  }

  createConversation(row: ConversationRow): void {
    this.db.prepare("INSERT INTO conversations (id, created_at, updated_at, fork_from, fork_at) VALUES (?, ?, ?, ?, ?)")
      .run(row.id, row.createdAt, row.updatedAt, row.forkFrom ?? null, row.forkAt ?? null);
  }

  deleteConversation(id: string): void {
    this.db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
  }

  insertMessages(conversation: string, rows: MessageRow[], at: number): number[] {
    return this.db.transaction(() => {
      const insert = this.db.prepare(`
        INSERT INTO messages (conversation_id, kind, payload, origin_by, origin_source, origin_event,
          origin_speaker, once_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const ids = rows.map(row => Number(insert.run(
        conversation, row.kind, row.payload,
        row.origin?.by ?? null, row.origin?.source ?? null, row.origin?.event ?? null,
        row.origin?.speaker ? JSON.stringify(row.origin.speaker) : null, row.onceKey ?? null, row.createdAt ?? at,
      ).lastInsertRowid));
      this.db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(at, conversation);
      return ids;
    })();
  }

  listMessages(conversation: string, filter: MessageFilter = {}): StoredRow[] {
    if (filter.kinds?.length === 0) return [];
    const where = ["conversation_id = ?"];
    const params: SqlValue[] = [conversation];
    if (filter.kinds) { where.push(`kind IN (${marks(filter.kinds)})`); params.push(...filter.kinds); }
    if (filter.excludeKinds?.length) { where.push(`kind NOT IN (${marks(filter.excludeKinds)})`); params.push(...filter.excludeKinds); }
    if (filter.before !== undefined) { where.push("id < ?"); params.push(filter.before); }
    if (filter.after !== undefined) { where.push("id > ?"); params.push(filter.after); }
    if (filter.from !== undefined) { where.push("id >= ?"); params.push(filter.from); }
    const newestFirst = filter.limit !== undefined && filter.after === undefined;
    const ordering = newestFirst ? "DESC" : "ASC";
    const limitClause = filter.limit === undefined ? "" : " LIMIT ?";
    const sql = `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE ${where.join(" AND ")} ORDER BY id ${ordering}${limitClause}`;
    const rows = this.db.prepare(sql).all(...params, ...(filter.limit === undefined ? [] : [filter.limit])) as RawMessageRow[];
    if (newestFirst) rows.reverse();
    return rows.map(storedRow);
  }

  listMessageKinds(): string[] {
    return this.db.prepare("SELECT DISTINCT kind FROM messages").pluck().all() as string[];
  }

  messagesByIds(conversation: string, ids: number[]): StoredRow[] {
    if (!ids.length) return [];
    const rows = this.db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE conversation_id = ? AND id IN (${marks(ids)}) ORDER BY id`).all(conversation, ...ids) as RawMessageRow[];
    return rows.map(storedRow);
  }

  messageByOnceKey(onceKey: string): StoredRow | undefined {
    const row = this.db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE once_key = ?`).get(onceKey) as RawMessageRow | undefined;
    return row && storedRow(row);
  }

  latestMessage(filter: { conversation?: string; kinds: string[] }): StoredRow | undefined {
    if (!filter.kinds.length) return undefined;
    const where = [`kind IN (${marks(filter.kinds)})`];
    const params: SqlValue[] = [...filter.kinds];
    if (filter.conversation !== undefined) { where.push("conversation_id = ?"); params.push(filter.conversation); }
    const row = this.db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT 1`).get(...params) as RawMessageRow | undefined;
    return row && storedRow(row);
  }

  updateKind(conversation: string, ids: number[], kind: string): void {
    if (!ids.length) return;
    this.db.prepare(`UPDATE messages SET kind = ? WHERE conversation_id = ? AND id IN (${marks(ids)})`).run(kind, conversation, ...ids);
  }

  acceptedInput(conversation: string, id: string): AcceptedInputRow | undefined {
    const row = this.db.prepare(`SELECT input_id AS id, conversation_id AS conversation, message_id AS messageId,
      accepted_at AS acceptedAt, source, turn_kind AS turnKind, input_digest AS inputDigest,
      last_event_id AS lastEventId, state, failure_reason AS failureReason, tool_pipeline_started AS toolPipelineStarted
      FROM accepted_inputs WHERE conversation_id = ? AND input_id = ?`).get(conversation, id) as
      (Omit<AcceptedInputRow, "failureReason" | "toolPipelineStarted"> & { failureReason: AcceptedInputRow["failureReason"] | null; toolPipelineStarted: number }) | undefined;
    if (!row) return undefined;
    const { failureReason, toolPipelineStarted, ...rest } = row;
    const result: AcceptedInputRow = { ...rest, toolPipelineStarted: toolPipelineStarted === 1, ...(failureReason !== null ? { failureReason } : {}) };
    checkInputState(result);
    return result;
  }

  insertAcceptedInput(row: AcceptedInputRow): void {
    checkInputState(row);
    if (!/^sha256-v1:[a-f0-9]{64}$/.test(row.inputDigest)) throw new Error("Invalid input digest version or content");
    const message = this.messagesByIds(row.conversation, [row.messageId])[0];
    if (!message || message.kind !== "user" || message.origin?.by !== "user" || message.origin.event !== row.id
      || message.createdAt !== row.acceptedAt) throw new Error("The accepted input does not match the user message");
    this.db.prepare(`INSERT INTO accepted_inputs (conversation_id, input_id, message_id, accepted_at, source, turn_kind,
      input_digest, last_event_id, state, failure_reason, tool_pipeline_started) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.conversation, row.id, row.messageId, row.acceptedAt, row.source, row.turnKind, row.inputDigest,
        row.lastEventId, row.state, row.failureReason ?? null, Number(row.toolPipelineStarted));
  }

  updateAcceptedInput(conversation: string, id: string, state: AcceptedInputState): void {
    checkInputState(state);
    // No later attempt or stale finalizer may erase evidence of a started tool.
    const started = Number(state.toolPipelineStarted);
    const result = this.db.prepare(`UPDATE accepted_inputs SET last_event_id = ?, state = ?, failure_reason = ?,
      tool_pipeline_started = ? WHERE conversation_id = ? AND input_id = ? AND tool_pipeline_started <= ?`)
      .run(state.lastEventId, state.state, state.failureReason ?? null, started, conversation, id, started);
    if (result.changes !== 1) throw new Error("Accepted input not found or tool pipeline already started");
  }

  updateMessagePayload(conversation: string, id: number, payload: string): void {
    const result = this.db.prepare("UPDATE messages SET payload = ? WHERE conversation_id = ? AND id = ?").run(payload, conversation, id);
    if (result.changes !== 1) throw new Error("User message to update not found");
  }

  deleteMessages(conversation: string, ids?: readonly number[]): void {
    if (!ids) {
      this.db.prepare("DELETE FROM messages WHERE conversation_id = ?").run(conversation);
      return;
    }
    const remove = this.db.prepare("DELETE FROM messages WHERE conversation_id = ? AND id = ?");
    for (const id of ids) remove.run(conversation, id);
  }

  expireRetryForMessage(conversation: string, id: number): void {
    this.db.prepare(`UPDATE accepted_inputs SET state = 'failed', failure_reason = 'invalid'
      WHERE conversation_id = ? AND message_id = ? AND tool_pipeline_started = 0
        AND (state = 'active' OR (state = 'failed' AND failure_reason = 'model'))`)
      .run(conversation, id);
  }

  schemaObjects(): SchemaObject[] {
    return this.db.prepare(`SELECT type, name, tbl_name AS "table", sql FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name`).all() as SchemaObject[];
  }

  appliedMigrations(owner: string): string[] {
    const rows = this.db.prepare("SELECT id FROM _migrations WHERE owner = ? ORDER BY rowid").all(owner) as Array<{ id: string }>;
    return rows.map(row => row.id);
  }

  recordMigration(owner: string, id: string): void {
    this.db.prepare("INSERT INTO _migrations (owner, id) VALUES (?, ?)").run(owner, id);
  }

  readKv(space: KvSpace, at: KvAddress): string | undefined {
    const { where, params } = this.address(space, at);
    const row = this.db.prepare(`SELECT value FROM kv_${space} WHERE ${where}`).get(...params) as { value: string } | undefined;
    return row?.value;
  }

  writeKv(space: KvSpace, at: KvAddress, value: string, now: number): void {
    const { params } = this.address(space, at);
    if (space === "session" && !this.hasConversation(at.conversation as string)) {
      throw new Error(`Conversation not found: ${at.conversation}`);
    }
    const columns = space === "session" ? "owner, key, conversation_id" : "owner, key";
    this.db.prepare(`
      INSERT INTO kv_${space} (${columns}, value, updated_at) VALUES (${marks(params)}, ?, ?)
      ON CONFLICT (${columns}) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(...params, value, now);
  }

  deleteKv(space: KvSpace, at: KvAddress): void {
    const { where, params } = this.address(space, at);
    this.db.prepare(`DELETE FROM kv_${space} WHERE ${where}`).run(...params);
  }

  kvConversations(owner: string, key: string): string[] {
    const rows = this.db.prepare("SELECT conversation_id FROM kv_session WHERE owner = ? AND key = ? ORDER BY conversation_id").all(owner, key) as Array<{ conversation_id: string }>;
    return rows.map(row => row.conversation_id);
  }

  listToolPermits(): ToolPermit[] {
    const rows = this.db.prepare("SELECT tool, key, granted_at FROM tool_permits ORDER BY tool, key").all() as Array<{ tool: string; key: string; granted_at: number }>;
    return rows.map(row => ({ tool: row.tool, key: row.key, grantedAt: row.granted_at }));
  }

  addToolPermit(permit: ToolPermit): void {
    this.db.prepare("INSERT OR IGNORE INTO tool_permits (tool, key, granted_at) VALUES (?, ?, ?)").run(permit.tool, permit.key, permit.grantedAt);
  }

  removeToolPermit(tool: string, key: string): void {
    this.db.prepare("DELETE FROM tool_permits WHERE tool = ? AND key = ?").run(tool, key);
  }

  loadSummary(conversation: string): ConversationSummary | undefined {
    const row = this.db.prepare("SELECT upto, content, updated_at, inherited FROM summaries WHERE conversation_id = ?")
      .get(conversation) as { upto: number; content: string; updated_at: number; inherited: number } | undefined;
    return row && { upto: row.upto, content: row.content, updatedAt: row.updated_at,
      ...(row.inherited ? { inherited: true } : {}) };
  }

  saveSummary(conversation: string, summary: ConversationSummary): void {
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO summary_revisions (conversation_id, upto, content, updated_at, archived_at, inherited)
        SELECT conversation_id, upto, content, updated_at, ?, inherited FROM summaries WHERE conversation_id = ?
      `).run(summary.updatedAt, conversation);
      this.db.prepare(`
        INSERT INTO summaries (conversation_id, upto, content, updated_at, inherited) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (conversation_id) DO UPDATE SET upto = excluded.upto, content = excluded.content,
          updated_at = excluded.updated_at, inherited = excluded.inherited
      `).run(conversation, summary.upto, summary.content, summary.updatedAt, hasInheritedRecap(summary) ? 1 : 0);
    })();
  }

  deleteSummary(conversation: string, revisions: boolean): void {
    this.db.prepare("DELETE FROM summaries WHERE conversation_id = ?").run(conversation);
    if (revisions) this.db.prepare("DELETE FROM summary_revisions WHERE conversation_id = ?").run(conversation);
  }

  listTimers(): TimerRow[] {
    return (this.db.prepare("SELECT * FROM timers ORDER BY next_at, owner, key").all() as RawTimerRow[]).map(timerRow);
  }

  loadConversationUsage(conversation: string): ConversationUsage | undefined {
    const row = this.db.prepare("SELECT * FROM conversation_usage WHERE conversation_id = ?").get(conversation) as { input_tokens: number; output_tokens: number; cache_hit_tokens: number | null; updated_at: number } | undefined;
    return row && { inputTokens: row.input_tokens, outputTokens: row.output_tokens, ...(row.cache_hit_tokens === null ? {} : { cacheHitTokens: row.cache_hit_tokens }), updatedAt: row.updated_at };
  }

  saveConversationUsage(conversation: string, usage: ConversationUsage | undefined): void {
    if (!usage) { this.db.prepare("DELETE FROM conversation_usage WHERE conversation_id = ?").run(conversation); return; }
    this.db.prepare(`INSERT INTO conversation_usage VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
      cache_hit_tokens=excluded.cache_hit_tokens, updated_at=excluded.updated_at`).run(conversation, usage.inputTokens, usage.outputTokens, usage.cacheHitTokens ?? null, usage.updatedAt);
  }

  startAuxiliaryExecution(row: AuxiliaryExecutionStart): number {
    return Number(this.db.prepare(`INSERT INTO auxiliary_tool_executions
      (conversation_id, operation_id, request_id, ordinal, call_id, tool_name, args_json, state, started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'started', ?)`).run(row.conversation, row.operationId, row.requestId, row.ordinal, row.callId, row.toolName, JSON.stringify(row.args) ?? "null", row.startedAt).lastInsertRowid);
  }

  finishAuxiliaryExecution(id: number, state: "returned" | "failed", result: unknown, at: number): void {
    this.db.prepare("UPDATE auxiliary_tool_executions SET state=?, result_json=?, finished_at=? WHERE id=? AND state='started'").run(state, JSON.stringify(result) ?? "null", at, id);
  }

  listAuxiliaryExecutions(conversation: string, options: { limit: number; before?: number }): AuxiliaryExecution[] {
    const rows = this.db.prepare(`SELECT * FROM auxiliary_tool_executions WHERE conversation_id=?
      ${options.before === undefined ? "" : "AND id < ?"} ORDER BY id DESC LIMIT ?`).all(conversation, ...(options.before === undefined ? [] : [options.before]), options.limit) as {
        id: number; conversation_id: string; operation_id: string; request_id: string; ordinal: number;
        call_id: string; tool_name: string; args_json: string; state: AuxiliaryExecution["state"];
        result_json: string | null; started_at: number; finished_at: number | null;
      }[];
    return rows.map(row => ({ id: row.id, conversation: row.conversation_id, operationId: row.operation_id, requestId: row.request_id,
      ordinal: row.ordinal, callId: row.call_id, toolName: row.tool_name, args: JSON.parse(row.args_json) as unknown,
      state: row.state, ...(row.result_json === null ? {} : { result: JSON.parse(row.result_json) as unknown }),
      startedAt: row.started_at, ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }) }));
  }

  timer(owner: string, key: string): TimerRow | undefined {
    const row = this.db.prepare("SELECT * FROM timers WHERE owner = ? AND key = ?").get(owner, key) as RawTimerRow | undefined;
    return row && timerRow(row);
  }

  putTimer(row: TimerRow): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO timers (owner, key, handler, schedule, payload, missed, next_at, last_run_at, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.owner, row.key, row.handler, row.schedule, row.payload ?? null, row.missed, row.nextAt, row.lastRunAt ?? null, row.revision, row.createdAt, row.updatedAt);
  }

  deleteTimer(owner: string, key: string): void {
    this.db.prepare("DELETE FROM timers WHERE owner = ? AND key = ?").run(owner, key);
  }

  /** Request a WAL checkpoint. The default mode is PASSIVE. */
  checkpoint(mode: typeof CHECKPOINT_MODES[number] = "PASSIVE"): CheckpointResult {
    if (!this.db.open) throw new Error("SqliteStore is closed and cannot run checkpoint");
    if (!CHECKPOINT_MODES.includes(mode)) throw new TypeError(`Invalid checkpoint mode. Expected ${CHECKPOINT_MODES.join(" / ")}`);
    const [result] = this.db.pragma(`wal_checkpoint(${mode})`) as [CheckpointResult];
    return result;
  }

  /** Copy the database to a separate path. Await completion before closing the store. */
  backup(destinationPath: string): Promise<void> {
    const pending = this.backupToFile(destinationPath);
    // close() 可在宿主等待结果前打断备份。先登记拒绝处理，仍把原 Promise 交给调用方。
    void pending.catch(() => {});
    return pending;
  }

  private async backupToFile(destinationPath: string): Promise<void> {
    if (!this.db.open) throw new Error("SqliteStore is closed and cannot run backup");
    const destination = typeof destinationPath === "string" ? destinationPath.trim() : "";
    if (!destination || destination.includes("\0")) {
      throw new TypeError("Backup requires a valid destination file path");
    }
    if (this.fileConnection && existsSync(destination) && fileId(destination) === this.fileConnection.fileId) {
      throw new Error("Backup destination and source database cannot be the same file");
    }
    try {
      await this.db.backup(destination);
    } catch (error) {
      if (!this.db.open) throw new Error("SqliteStore is closed. The backup was interrupted", { cause: error });
      throw error;
    }
  }

  /** Close the SQLite connection. */
  close(): void {
    this.db.close();
    if (this.fileConnection) {
      fileConnections.delete(this.fileConnection);
      collectedConnection.unregister(this.fileConnection);
    }
  }

  private address(space: KvSpace, at: KvAddress): { where: string; params: SqlValue[] } {
    if (space !== "session") return { where: "owner = ? AND key = ?", params: [at.owner, at.key] };
    if (at.conversation === undefined) throw new Error(`Session key ${at.owner}.${at.key} requires a conversation`);
    return { where: "owner = ? AND key = ? AND conversation_id = ?", params: [at.owner, at.key, at.conversation] };
  }
}
