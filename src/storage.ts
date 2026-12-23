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
    if (mechanism.id === RESERVED_OWNER) throw new Error(`Mechanism id ${RESERVED_OWNER} is reserved for the kernel`);
    const { tables = [], migrations = [], keys = {} } = mechanism.storage;
    for (const table of tables) {
      const name = fold(table);
      if (!name.trim()) throw new Error(`Mechanism ${mechanism.id} declared an empty table name`);
      if (name.startsWith("sqlite_")) throw new Error(`Mechanism ${mechanism.id} table names cannot start with sqlite_: ${table}`);
      if (kernel.has(name)) throw new Error(`Mechanism ${mechanism.id} table ${table} conflicts with a kernel table`);
      const other = tableOwners.get(name);
      if (other) throw new Error(`Duplicate table name: ${table} (mechanisms ${other} and ${mechanism.id})`);
      tableOwners.set(name, mechanism.id);
    }
    const ids = new Set<string>();
    for (const migration of migrations) {
      if (!migration.id.trim()) throw new Error(`Mechanism ${mechanism.id} has a migration without an id`);
      if (ids.has(migration.id)) throw new Error(`Mechanism ${mechanism.id} has a duplicate migration id: ${migration.id}`);
      ids.add(migration.id);
    }
    for (const [key, declaration] of Object.entries(keys)) {
      if (!key.trim()) throw new Error(`Mechanism ${mechanism.id} declared an empty KV key`);
      if (declaration.category === "secret" && declaration.scope !== "agent") throw new Error(`Mechanism ${mechanism.id} secret key ${key} must use agent scope`);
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
    if (unknown !== undefined) throw new Error(`Mechanism ${mechanism.id} migration ${unknown} was applied but is no longer declared. The database may be newer, or the migration may have been removed or renamed`);
    const done = new Set(applied);
    const prefix = declaredIds.slice(0, applied.length);
    if (prefix.some(id => !done.has(id))) throw new Error(`Mechanism ${mechanism.id} migrations are append-only. ${prefix.filter(id => !done.has(id)).join(", ")} precedes an applied migration`);

    const owned = new Set((mechanism.storage.tables ?? []).map(fold));
    for (const migration of declared.slice(applied.length)) {
      try {
        store.sql.transaction(() => {
          const before = store.schemaObjects();
          migration.up(store.sql);
          const outside = changedTables(before, store.schemaObjects()).filter(table => !owned.has(fold(table)));
          if (outside.length) throw new Error(`Modified an unowned table: ${outside.join(", ")} (declare new tables in storage.tables first)`);
          store.recordMigration(mechanism.id, migration.id);
        });
      } catch (error) {
        throw new Error(`Mechanism ${mechanism.id} migration ${migration.id} failed: ${message(error)}`);
      }
    }
  }
}

function encode(owner: string, key: string, value: unknown): string {
  let text: string | undefined;
  try { text = JSON.stringify(value); }
  catch (error) { throw new Error(`Cannot encode KV value as JSON: ${owner}.${key} (${message(error)})`); }
  if (typeof text !== "string") throw new Error(`Cannot encode KV value as JSON: ${owner}.${key}`);
  return text;
}

// owner 由核填，机制只能碰自己声明的键；同名键在不同机制下互不干扰。
export function storageHandle(mechanism: Mechanism<unknown>, store: AgentStore, clock: Clock): MechanismStorageHandle {
  const owner = mechanism.id;
  const keys = mechanism.storage.keys ?? {};
  const declared = (key: string): KvKeyDeclaration => {
    const declaration = Object.hasOwn(keys, key) ? keys[key] : undefined;
    if (!declaration) throw new Error(`Mechanism ${owner} did not declare KV key: ${key}`);
    return declaration;
  };
  const general = (key: string, conversation: string | undefined) => {
    const declaration = declared(key);
    if (declaration.category === "secret") throw new Error(`${owner}.${key} is a secret key. Use storage.secrets`);
    if (declaration.scope === "agent" && conversation !== undefined) throw new Error(`${owner}.${key} is an agent key and cannot take a conversation`);
    if (declaration.scope === "session" && conversation === undefined) throw new Error(`${owner}.${key} is a session key and requires a conversation`);
    return { space: declaration.scope, at: { owner, key, conversation } } as const;
  };
  const secret = (key: string) => {
    if (declared(key).category !== "secret") throw new Error(`${owner}.${key} is not a secret key. Use storage.kv`);
    return { owner, key };
  };

  const kv: KvHandle = {
    get(key, conversation) {
      const { space, at } = general(key, conversation);
      const text = store.readKv(space, at);
      if (text === undefined) return undefined;
      try { return JSON.parse(text) as unknown; }
      catch (error) { throw new Error(`Corrupt KV value: ${owner}.${key} (${message(error)})`); }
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
      if (declaration.category === "secret" || declaration.scope !== "session") throw new Error(`${owner}.${key} is not a session key`);
      return store.kvConversations(owner, key);
    },
  };
  const secrets: SecretHandle = {
    get: key => store.readKv("secret", secret(key)),
    set(key, value) {
      if (typeof value !== "string") throw new Error(`Secret value must be a string: ${owner}.${key}`);
      store.writeKv("secret", secret(key), value, clock.now());
    },
    delete: key => store.deleteKv("secret", secret(key)),
  };
  return { sql: store.sql, kv, secrets };
}
