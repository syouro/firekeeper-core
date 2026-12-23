import type { Clock } from "./types.js";

// setTimeout 的上限是 2^31-1 毫秒（约 24.8 天），超过就立刻触发，所以分段排。
const MAX_DELAY = 2_147_483_647;

/** Wall clock with unreferenced background timers and optional keep-alive delays. */
export class SystemClock implements Clock {
  now(): number { return Date.now(); }

  setTimer(at: number, fire: () => void, { keepAlive = false }: { keepAlive?: boolean } = {}): () => void {
    let handle: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const arm = () => {
      const delay = Math.max(0, at - Date.now());
      handle = setTimeout(() => {
        if (cancelled) return;
        if (at - Date.now() > 0) { arm(); return; }
        cancelled = true;
        fire();
      }, Math.min(delay, MAX_DELAY));
      // 后台任务不挡退出，进行中的请求则需要每一段等待都保活。
      if (!keepAlive) handle.unref?.();
    };
    arm();
    return () => {
      cancelled = true;
      if (handle !== undefined) clearTimeout(handle);
    };
  }
}

interface FrozenTimer { at: number; order: number; fire: () => void }

/** Manually advanced clock for deterministic tests. */
export class FrozenClock implements Clock {
  private timers: FrozenTimer[] = [];
  private order = 0;

  constructor(private time: number) {}

  now(): number { return this.time; }

  setTimer(at: number, fire: () => void): () => void {
    const timer: FrozenTimer = { at, order: this.order++, fire };
    this.timers.push(timer);
    return () => { this.timers = this.timers.filter(item => item !== timer); };
  }

  // 按到期先后同步调；fire 里新排的、落在推进范围内的也会调到。
  /** Move time forward and synchronously run all due callbacks in deadline order. */
  advance(milliseconds: number): void {
    const target = this.time + milliseconds;
    while (true) {
      const due = this.timers.filter(item => item.at <= target).sort((a, b) => a.at - b.at || a.order - b.order)[0];
      if (!due) break;
      this.timers = this.timers.filter(item => item !== due);
      this.time = Math.max(this.time, due.at);
      due.fire();
    }
    this.time = target;
  }

  pending(): number { return this.timers.length; }
}
