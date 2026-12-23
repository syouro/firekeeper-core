import type { SqlHandle } from "./types.js";

export type SpokeWrite = (sql: SqlHandle) => undefined;

// 单独包住方法调用，插件即使提前保存了 run 引用，回调结束后也不能再通过它写入。
export function applySpokeWrite(write: SpokeWrite, sql: SqlHandle): void {
  let active = true;
  function handle(): SqlHandle {
    if (!active) throw new Error("The reply commit handle has expired");
    return sql;
  }
  const scoped: SqlHandle = {
    exec: query => handle().exec(query),
    run: (query, ...values) => handle().run(query, ...values),
    get: (query, ...values) => handle().get(query, ...values),
    all: (query, ...values) => handle().all(query, ...values),
    transaction: operation => handle().transaction(operation),
  };
  try {
    const result: unknown = write(scoped);
    if (result !== undefined) {
      // 异步函数可能已经开始执行；失效句柄会拒绝迟到写入，这里接收它最终的拒绝。
      void Promise.resolve(result).catch(() => undefined);
      throw new Error("The reply commit callback must complete synchronously and return no value");
    }
  } catch (error) {
    throw new Error("Failed to write the reply transaction", { cause: error });
  } finally {
    active = false;
  }
}
