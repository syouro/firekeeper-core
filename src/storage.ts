import type { AgentStore, Clock, KvHandle, KvKeyDeclaration, Mechanism, MechanismStorageHandle, SchemaObject, SecretHandle } from "./types.js";

const RESERVED_OWNER = "kernel";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// SQLite 的表名不分大小写，归属比对一律按小写。
const fold = (name: string) => name.toLowerCase();

// mount 之前、跑任何迁移之前做：声明有错时库保持不动。
export function checkStorage(mechanisms: Mechanism<unknown>[], store: AgentStore): void {
  const kernel = new Set(store.kernelTables.map(fold));
  const tableOwners = new Map<string, string>();
  for (const mechanism of mechanisms) {
    if (mechanism.id === RESERVED_OWNER) throw new Error(`机制 id 不能是 ${RESERVED_OWNER}，它保留给核`);
    const { tables = [], migrations = [], keys = {} } = mechanism.storage;
    for (const table of tables) {
      const name = fold(table);
      if (!name.trim()) throw new Error(`机制 ${mechanism.id} 声明了空表名`);
      if (name.startsWith("sqlite_")) throw new Error(`机制 ${mechanism.id} 的表名不能以 sqlite_ 开头：${table}`);
      if (kernel.has(name)) throw new Error(`机制 ${mechanism.id} 的表 ${table} 和核的表重名`);
      const other = tableOwners.get(name);
      if (other) throw new Error(`表名重复：${table}（机制 ${other} 与 ${mechanism.id}）`);
      tableOwners.set(name, mechanism.id);
    }
    const ids = new Set<string>();
    for (const migration of migrations) {
      if (!migration.id.trim()) throw new Error(`机制 ${mechanism.id} 有迁移没有 id`);
      if (ids.has(migration.id)) throw new Error(`机制 ${mechanism.id} 的迁移 id 重复：${migration.id}`);
      ids.add(migration.id);
    }
    for (const [key, declaration] of Object.entries(keys)) {
      if (!key.trim()) throw new Error(`机制 ${mechanism.id} 声明了空 KV 键名`);
      if (declaration.category === "secret" && declaration.scope !== "agent") throw new Error(`机制 ${mechanism.id} 的 secret 键 ${key} 只能是 agent 粒度`);
    }
  }
}

function changedTables(before: SchemaObject[], after: SchemaObject[]): string[] {
  const identity = (object: SchemaObject) => `${object.type}:${fold(object.name)}`;
  const previous = new Map(before.map(object => [identity(object), object]));
  const current = new Map(after.map(object => [identity(object), object]));
  const tables = new Set<string>();
  for (const [id, object] of current) {
    const old = previous.get(id);
    if (!old || old.sql !== object.sql || fold(old.table) !== fold(object.table)) tables.add(object.table);
  }
  for (const [id, object] of previous) if (!current.has(id)) tables.add(object.table);
  return [...tables];
}

// 前缀规则代替序号列：已执行的必须正好是声明的前 k 条，否则说明库比代码新、迁移被删改，或有人在中间插了一条。
export function runMigrations(mechanisms: Mechanism<unknown>[], store: AgentStore): void {
  for (const mechanism of mechanisms) {
    const declared = (mechanism.storage.migrations ?? []);
    const applied = store.appliedMigrations(mechanism.id);
    const declaredIds = declared.map(migration => migration.id);
    const unknown = applied.find(id => !declaredIds.includes(id));
    if (unknown !== undefined) throw new Error(`机制 ${mechanism.id} 的迁移 ${unknown} 已在库里执行过，但声明里没有：库可能比代码新，或迁移被删除、改名`);
    const done = new Set(applied);
    const prefix = declaredIds.slice(0, applied.length);
    if (prefix.some(id => !done.has(id))) throw new Error(`机制 ${mechanism.id} 的迁移只能在末尾追加：${prefix.filter(id => !done.has(id)).join("、")} 排在已执行的迁移前面`);

    const owned = new Set((mechanism.storage.tables ?? []).map(fold));
    for (const migration of declared.slice(applied.length)) {
      try {
        store.sql.transaction(() => {
          const before = store.schemaObjects();
          migration.up(store.sql);
          const outside = changedTables(before, store.schemaObjects()).filter(table => !owned.has(fold(table)));
          if (outside.length) throw new Error(`动了不属于它的表 ${outside.join("、")}（新建的表要先在 storage.tables 里声明）`);
          store.recordMigration(mechanism.id, migration.id);
        });
      } catch (error) {
        throw new Error(`机制 ${mechanism.id} 迁移 ${migration.id} 失败：${message(error)}`);
      }
    }
  }
}

function encode(owner: string, key: string, value: unknown): string {
  let text: string | undefined;
  try { text = JSON.stringify(value); }
  catch (error) { throw new Error(`KV 值无法编码成 JSON：${owner}.${key}（${message(error)}）`); }
  if (typeof text !== "string") throw new Error(`KV 值无法编码成 JSON：${owner}.${key}`);
  return text;
}

// owner 由核填，机制只能碰自己声明的键；同名键在不同机制下互不干扰。
export function storageHandle(mechanism: Mechanism<unknown>, store: AgentStore, clock: Clock): MechanismStorageHandle {
  const owner = mechanism.id;
  const keys = mechanism.storage.keys ?? {};
  const declared = (key: string): KvKeyDeclaration => {
    const declaration = Object.hasOwn(keys, key) ? keys[key] : undefined;
    if (!declaration) throw new Error(`机制 ${owner} 没有声明 KV 键：${key}`);
    return declaration;
  };
  const general = (key: string, conversation: string | undefined) => {
    const declaration = declared(key);
    if (declaration.category === "secret") throw new Error(`${owner}.${key} 是 secret 键，请用 storage.secrets`);
    if (declaration.scope === "agent" && conversation !== undefined) throw new Error(`${owner}.${key} 是 agent 键，不带会话`);
    if (declaration.scope === "session" && conversation === undefined) throw new Error(`${owner}.${key} 是 session 键，需要会话`);
    return { space: declaration.scope, at: { owner, key, conversation } } as const;
  };
  const secret = (key: string) => {
    if (declared(key).category !== "secret") throw new Error(`${owner}.${key} 不是 secret 键，请用 storage.kv`);
    return { owner, key };
  };

  const kv: KvHandle = {
    get(key, conversation) {
      const { space, at } = general(key, conversation);
      const text = store.readKv(space, at);
      if (text === undefined) return undefined;
      try { return JSON.parse(text) as unknown; }
      catch (error) { throw new Error(`KV 值损坏：${owner}.${key}（${message(error)}）`); }
    },
    set(key, value, conversation) {
      const { space, at } = general(key, conversation);
      store.writeKv(space, at, encode(owner, key, value), clock.now());
    },
    delete(key, conversation) {
      const { space, at } = general(key, conversation);
      store.deleteKv(space, at);
    },
    conversations(key) {
      const declaration = declared(key);
      if (declaration.category === "secret" || declaration.scope !== "session") throw new Error(`${owner}.${key} 不是 session 键`);
      return store.kvConversations(owner, key);
    },
  };
  const secrets: SecretHandle = {
    get: key => store.readKv("secret", secret(key)),
    set(key, value) {
      if (typeof value !== "string") throw new Error(`secret 值必须是字符串：${owner}.${key}`);
      store.writeKv("secret", secret(key), value, clock.now());
    },
    delete: key => store.deleteKv("secret", secret(key)),
  };
  return { sql: store.sql, kv, secrets };
}
