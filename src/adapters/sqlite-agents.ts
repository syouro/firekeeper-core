import type { AgentStore } from "../types.js";
import type { Warn } from "../warnings.js";

// Share the adapter's file identity without importing the optional SQLite driver in the kernel.
export const sqliteFiles = new WeakMap<AgentStore, string>();
const active = new Map<string, number>();

export function trackSqliteAgent(store: AgentStore, warn: Warn): (() => void) | undefined {
  const file = sqliteFiles.get(store);
  if (!file) return;
  const count = active.get(file) ?? 0;
  active.set(file, count + 1);
  if (count) warn({
    code: "SQLITE_MULTIPLE_AGENTS",
    message: "Another active agent in this process uses the same SQLite file. Close it before starting a replacement.",
  });
  return () => {
    const remaining = active.get(file)! - 1;
    if (remaining) active.set(file, remaining);
    else active.delete(file);
  };
}
