import { ModelRequestError } from "../model-error.js";

/** Progress timing reported by a streaming model request. */
export interface ModelRequestTiming {
  firstProgressTimeoutMs: number;
  firstProgressMs?: number;
  elapsedMs: number;
}

export function progressTimeoutMs(value: number | undefined, name: string): number {
  if (value === undefined) return 60_000;
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) throw new RangeError(`${name} must be an integer from 1 to 2147483647`);
  return value;
}

// 每次网络尝试独立持有，不能把超时传播成整个回合的取消。
export class ModelProgressTimeout {
  readonly controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private stopped = false;
  private finishing = false;
  private startedAt?: number;
  private firstProgressMs?: number;
  private failure?: ModelRequestError;
  private readonly abort = () => {
    this.stop();
    this.controller.abort(this.caller?.reason);
  };

  constructor(private readonly firstMs: number, private readonly idleMs: number, private readonly caller?: AbortSignal,
    private readonly onTiming?: (timing: Readonly<ModelRequestTiming>) => void | Promise<void>) {
    caller?.throwIfAborted();
    caller?.addEventListener("abort", this.abort, { once: true });
    if (onTiming) this.startedAt = performance.now();
    this.arm(firstMs, "initial progress", "MODEL_FIRST_PROGRESS_TIMEOUT");
  }

  progress(): void {
    if (this.finishing || this.stopped) return;
    if (this.startedAt !== undefined) this.firstProgressMs ??= Math.round(performance.now() - this.startedAt);
    this.arm(this.idleMs, "further progress", "MODEL_IDLE_TIMEOUT");
  }

  finish(): void {
    if (this.finishing) return;
    this.finishing = true;
    this.arm(this.idleMs, "response completion", "MODEL_IDLE_TIMEOUT");
  }

  check(): void {
    this.caller?.throwIfAborted();
    if (this.failure) throw this.failure;
  }

  dispose(): void {
    this.stop();
    this.caller?.removeEventListener("abort", this.abort);
    // 提前释放迭代器时也必须终止底层请求；正常 EOF 后 abort 无额外业务效果。
    this.controller.abort();
    if (this.startedAt === undefined) return;
    const elapsedMs = Math.round(performance.now() - this.startedAt);
    this.startedAt = undefined;
    try {
      const timing = { firstProgressTimeoutMs: this.firstMs, firstProgressMs: this.firstProgressMs, elapsedMs };
      void Promise.resolve(this.onTiming?.(timing)).catch(() => {
        // 异步记录失败时，模型请求已结束。
      });
    } catch { /* 诊断出口失败不能改变流的结局。 */ }
  }

  private stop(): void {
    this.stopped = true;
    this.generation++;
    clearTimeout(this.timer);
  }

  private arm(ms: number, stage: string, code: string): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    const generation = ++this.generation;
    this.timer = setTimeout(() => {
      if (this.stopped || generation !== this.generation) return;
      this.failure = new ModelRequestError(`Model timed out waiting for ${stage} after ${ms} ms`, { kind: "timeout", code });
      this.stop();
      this.controller.abort(this.failure);
    }, ms);
  }
}
