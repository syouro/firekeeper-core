import { report } from "./hooks.js";
import type { HookErrorInfo } from "./types.js";

export type LifecycleHookAt = "onClose" | "beforeConversationRemove" | "afterConversationRemove";

export async function runLifecycleHooks<Args extends unknown[]>(
  hooks: readonly { owner: string; run: (...args: Args) => void | Promise<void> }[],
  at: LifecycleHookAt, onError: ((info: HookErrorInfo) => void) | undefined, ...args: Args
): Promise<{ error: unknown } | undefined> {
  let firstFailure: { error: unknown } | undefined;
  for (const { owner, run } of hooks) {
    try { await run(...args); }
    catch (error) {
      firstFailure ??= { error };
      report(onError, { at, hook: owner, error });
    }
  }
  return firstFailure;
}

// 登记早于调用外部代码，关闭回调重入时才能等到当前工作。
export class AgentLifecycle {
  private readonly pending = new Set<Promise<void>>();
  private readonly controllers = new Set<AbortController>();
  private closing?: Promise<void>;
  onClosed?: () => void;

  assertOpen(): void {
    if (this.closing) throw new Error("Agent is closed");
  }

  private reserve(): () => void {
    this.assertOpen();
    let resolve!: () => void;
    const pending = new Promise<void>(done => { resolve = done; });
    this.pending.add(pending);
    return () => { this.pending.delete(pending); resolve(); };
  }

  turn(caller?: AbortSignal): { signal: AbortSignal; finish(): void } {
    const release = this.reserve();
    const controller = new AbortController();
    this.controllers.add(controller);
    const abort = () => controller.abort(caller?.reason);
    if (caller?.aborted) abort();
    else caller?.addEventListener("abort", abort, { once: true });
    return {
      signal: controller.signal,
      finish: () => {
        caller?.removeEventListener("abort", abort);
        this.controllers.delete(controller);
        release();
      },
    };
  }

  async operation<T>(work: () => Promise<T>): Promise<T> {
    const release = this.reserve();
    try { return await work(); }
    finally { release(); }
  }

  close(stopTimers: () => Promise<void>, afterDrain: () => Promise<void>): Promise<void> {
    if (this.closing) return this.closing;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    this.closing = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    const pending = [...this.pending];
    try { pending.push(stopTimers()); }
    catch (error) { pending.push(Promise.reject(error)); }
    for (const controller of this.controllers) controller.abort(new Error("Agent is closed"));
    // 单项失败不能让外层抢先释放其他工作仍在使用的存储。
    void Promise.allSettled(pending).then(async results => {
      await afterDrain();
      const failure = results.find(result => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    }).finally(() => this.onClosed?.()).then(resolve, reject);
    return this.closing;
  }
}
