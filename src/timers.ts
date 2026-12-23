import { report } from "./hooks.js";
import type { Delivered, DeliveryPost, DispatchOptions, PromptResolver, SchedulerErrorContext, SchedulerStatus } from "./types.js";
import type { AgentStore, Clock, HookErrorInfo, TimeView, TimerHandle, TimerHandlerDeclaration, TimerInfo, TimerMissed, TimerRow, TimerSchedule, TimerSpec, TurnEvent, TurnHandle } from "./types.js";

interface Parsed { row: TimerRow; schedule: TimerSchedule; payload?: unknown; missed: TimerMissed }

export interface TimerDeps {
  prompts: PromptResolver;
  store: AgentStore;
  clock: Clock;
  time: TimeView;
  onError?: (info: HookErrorInfo) => void;
  dispatch(event: TurnEvent, options?: DispatchOptions): TurnHandle;
  post(item: DeliveryPost): Promise<Delivered>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const idOf = (owner: string, key: string) => `${owner}\u0000${key}`;

function checkSchedule(schedule: unknown, time: TimeView): TimerSchedule {
  if (!isRecord(schedule) || Object.keys(schedule).length !== 1) throw new Error("schedule must be one of { at }, { every } or { cron }");
  if ("at" in schedule) {
    if (typeof schedule.at !== "number" || !Number.isFinite(schedule.at)) throw new Error("schedule.at must be a finite number");
    return { at: schedule.at };
  }
  if ("every" in schedule) {
    if (typeof schedule.every !== "number" || !Number.isInteger(schedule.every) || schedule.every < 1) throw new Error("schedule.every must be a positive integer");
    return { every: schedule.every };
  }
  if ("cron" in schedule && typeof schedule.cron === "string") {
    time.nextCron(schedule.cron);
    return { cron: schedule.cron };
  }
  throw new Error("schedule must be one of { at }, { every } or { cron }");
}

function checkMissed(missed: unknown, schedule: TimerSchedule): TimerMissed {
  // 承诺该兑现；轮询和定时问候过了就过了。
  if (missed === undefined) return "at" in schedule ? { catchUp: true } : "skip";
  if (missed === "skip") return "skip";
  if (isRecord(missed) && missed.catchUp === true) {
    if (missed.withinMs === undefined) return { catchUp: true };
    if (typeof missed.withinMs === "number" && Number.isFinite(missed.withinMs) && missed.withinMs >= 0) return { catchUp: true, withinMs: missed.withinMs };
  }
  throw new Error("missed must be \"skip\" or { catchUp: true, withinMs? }");
}

function encode(payload: unknown): string | undefined {
  if (payload === undefined) return undefined;
  let text: string | undefined;
  try { text = JSON.stringify(payload); }
  catch (error) { throw new Error(`Cannot encode payload as JSON: ${error instanceof Error ? error.message : String(error)}`); }
  if (typeof text !== "string") throw new Error("Cannot encode payload as JSON");
  return text;
}

// 表里的行是核写的；损坏说明有人手改了库，抛错指明哪一条。
function parse(row: TimerRow): Parsed {
  try {
    const schedule = JSON.parse(row.schedule) as TimerSchedule;
    const missed = JSON.parse(row.missed) as TimerMissed;
    return { row, schedule, missed, ...(row.payload !== undefined ? { payload: JSON.parse(row.payload) as unknown } : {}) };
  } catch (error) {
    throw new Error(`Corrupt timer ${row.owner}/${row.key}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// 调度：表是真相，内存里只挂最近到期的一个（取舍 8）。
export class Timers {
  private handlers = new Map<string, { owner: string; run: TimerHandlerDeclaration["run"] }>();
  private isLive: (owner: string) => boolean = () => false;
  private live = new Set<string>();
  // 正在跑的条目与它开跑时的 revision：跑完靠它判断处理函数有没有改过自己这一条。
  private running = new Map<string, number>();
  // 完成状态失败只暂停本次运行的版本；显式 set 的新安排仍能生效。
  private paused = new Map<string, number>();
  private inflight = new Set<Promise<void>>();
  private armed?: { id: string; at: number; cancel: () => void };
  private started = false;
  private closed = false;
  private failure?: SchedulerErrorContext["phase"];
  private reporting = false;
  private resuming = false;
  private generation = 0;
  private getLive: () => (owner: string) => boolean = () => () => false;
  private closing?: Promise<void>;
  private readonly controller = new AbortController();

  constructor(private readonly deps: TimerDeps) {}

  register(declared: { handler: TimerHandlerDeclaration; owner: string }[]): void {
    for (const { handler, owner } of declared) {
      if (typeof handler.id !== "string" || !handler.id.startsWith(`${owner}.`) || handler.id.length === owner.length + 1) throw new Error(`Mechanism ${owner} requires timer handler ids prefixed with ${owner}. (received ${String(handler.id)})`);
      if (this.handlers.has(handler.id)) throw new Error(`Duplicate timer handler registration: ${handler.id}`);
      if (typeof handler.run !== "function") throw new Error(`Timer handler ${handler.id} is missing run`);
      this.handlers.set(handler.id, { owner, run: handler.run });
    }
  }

  // 装配完成之后调一次，同步：过期的按 missed 处理，再挂下一个。
  start(getLive: () => (owner: string) => boolean): void {
    this.started = true;
    this.getLive = getLive;
    try { this.refreshRaw(); this.armRaw(); }
    catch (error) { this.closed = true; this.cancelArmed(); throw error; }
  }

  // 开关改了之后当场调：新生效的机制按过期处理，再重挂。
  refresh(): void {
    if (this.closed || this.failure) return;
    this.attempt("recover", () => this.refreshRaw());
    this.arm();
  }

  private refreshRaw(all = false): void {
    this.isLive = this.getLive();
    const owners = new Set(this.deps.store.listTimers().map(row => row.owner).filter(owner => this.isLive(owner)));
    const fresh = [...owners].filter(owner => all || !this.live.has(owner));
    if (fresh.length) this.recover(new Set(fresh));
    this.live = owners;
  }

  status(): SchedulerStatus {
    return this.closed ? { state: "closed" } : this.failure ? { state: "paused", phase: this.failure } : { state: "running" };
  }

  inFlight(): number { return this.inflight.size; }

  resume(): void {
    if (this.closed) throw new Error("Agent is closed");
    if (this.reporting || this.resuming) throw new Error("The scheduler is reporting an error or resuming");
    if (!this.failure) return;
    this.resuming = true;
    try {
      this.attempt("recover", () => this.refreshRaw(true), true);
      if (this.closed) return;
      this.attempt("arm", () => this.armRaw(), true);
      if (!this.closed) this.failure = undefined;
    } finally { this.resuming = false; }
  }

  private cancelArmed(): void {
    const armed = this.armed;
    this.armed = undefined;
    this.generation++;
    try { armed?.cancel(); } catch { /* 状态与代次挡住遗留回调，不覆盖原错误。 */ }
  }

  private attempt(phase: SchedulerErrorContext["phase"], action: () => void, propagate = false): void {
    try { action(); }
    catch (error) {
      this.failure = phase;
      this.cancelArmed();
      this.reporting = true;
      try { report(this.deps.onError, { hook: "scheduler", at: "scheduler", error, scheduler: { phase, paused: true } }); }
      finally { this.reporting = false; }
      if (propagate) throw error;
    }
  }

  list(): TimerInfo[] {
    return this.deps.store.listTimers().map(row => this.info(parse(row)));
  }

  handle(owner: string): TimerHandle {
    const own = (key: unknown) => {
      if (typeof key !== "string" || !key) throw new Error("Timer key must not be empty");
      return key;
    };
    const ready = () => {
      if (!this.started) throw new Error("Cannot set timers before assembly completes");
      if (this.closed) throw new Error("Agent is closed");
    };
    return {
      set: spec => { ready(); return this.set(owner, spec); },
      get: key => {
        const row = this.deps.store.timer(owner, own(key));
        return row && this.info(parse(row));
      },
      list: () => this.deps.store.listTimers().filter(row => row.owner === owner).map(row => this.info(parse(row))),
      rearm: () => { ready(); this.arm(); },
      cancel: key => {
        ready();
        const checked = own(key);
        this.deps.store.deleteTimer(owner, checked);
        this.paused.delete(idOf(owner, checked));
        this.arm();
      },
    };
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    // abort 监听器可能再次调用 close，必须先让它拿到同一个 Promise。
    this.closing = Promise.all([...this.inflight]).then(() => {});
    this.cancelArmed();
    this.controller.abort();
    return this.closing;
  }

  private set(owner: string, spec: TimerSpec): TimerInfo {
    if (!isRecord(spec)) throw new Error("Timer specification must be an object");
    if (typeof spec.key !== "string" || !spec.key) throw new Error("Timer key must not be empty");
    const handler = typeof spec.handler === "string" ? this.handlers.get(spec.handler) : undefined;
    if (!handler) throw new Error(`Unregistered timer handler: ${String(spec.handler)}`);
    if (handler.owner !== owner) throw new Error(`Mechanism ${owner} cannot use timer handler ${spec.handler} owned by ${handler.owner}`);
    const schedule = checkSchedule(spec.schedule, this.deps.time);
    const missed = checkMissed(spec.missed, schedule);
    const payload = encode(spec.payload);
    const now = this.deps.clock.now();
    const nextAt = "at" in schedule ? schedule.at : "every" in schedule ? now + schedule.every : this.deps.time.nextCron(schedule.cron, now);
    if (nextAt === undefined) throw new Error(`Cron expression has no next occurrence: ${(schedule as { cron: string }).cron}`);
    const id = idOf(owner, spec.key);
    const existing = this.deps.store.timer(owner, spec.key);
    // 删了又设同一个 key 时接着正在跑的那个 revision 往上加，跑完才认得出被改过。
    const revision = Math.max(existing?.revision ?? 0, this.running.get(id) ?? 0, this.paused.get(id) ?? 0) + 1;
    const row: TimerRow = {
      owner, key: spec.key, handler: spec.handler, schedule: JSON.stringify(schedule),
      ...(payload !== undefined ? { payload } : {}), missed: JSON.stringify(missed), nextAt,
      ...(existing?.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
      revision, createdAt: existing?.createdAt ?? now, updatedAt: now,
    };
    this.deps.store.putTimer(row);
    this.paused.delete(id);
    if (this.isLive(owner)) this.live.add(owner);
    this.arm();
    return this.info(parse(row));
  }

  private active(row: TimerRow): boolean {
    return !this.closed && !this.failure && this.eligible(row);
  }

  private eligible(row: TimerRow): boolean {
    return this.handlers.get(row.handler)?.owner === row.owner && this.isLive(row.owner)
      && this.paused.get(idOf(row.owner, row.key)) !== row.revision;
  }

  private info(parsed: Parsed): TimerInfo {
    const { row } = parsed;
    return {
      owner: row.owner, key: row.key, handler: row.handler, schedule: parsed.schedule,
      ...(parsed.payload !== undefined ? { payload: parsed.payload } : {}), missed: parsed.missed, nextAt: row.nextAt,
      ...(row.lastRunAt !== undefined ? { lastRunAt: row.lastRunAt } : {}), active: this.active(row),
    };
  }

  // 下一次：every 按应到时刻加间隔，追不上就从现在算；cron 从现在算；at 没有下一次。
  private following(schedule: TimerSchedule, scheduledAt: number, now: number): number | undefined {
    if ("at" in schedule) return undefined;
    if ("every" in schedule) {
      const next = scheduledAt + schedule.every;
      return next > now ? next : now + schedule.every;
    }
    return this.deps.time.nextCron(schedule.cron, now);
  }

  // 早就过期的：skip 推进到下一个未来时刻（at 删掉）；catchUp 留着立即到期，超过时限当 skip。
  private recover(owners: Set<string>): void {
    const now = this.deps.clock.now();
    this.deps.store.sql.transaction(() => {
      for (const row of this.deps.store.listTimers()) {
        if (!owners.has(row.owner) || !this.eligible(row) || row.nextAt >= now || this.running.has(idOf(row.owner, row.key))) continue;
        const { schedule, missed } = parse(row);
        const late = now - row.nextAt;
        const catchUp = missed !== "skip" && (missed.withinMs === undefined || late <= missed.withinMs);
        if (catchUp) continue;
        const next = this.following(schedule, row.nextAt, now);
        if (next === undefined) this.deps.store.deleteTimer(row.owner, row.key);
        else this.deps.store.putTimer({ ...row, nextAt: next, updatedAt: now });
      }
    });
  }

  private arm(): void {
    if (this.closed || !this.started || this.failure) return;
    this.attempt("arm", () => this.armRaw());
  }

  private armRaw(): void {
    let next: TimerRow | undefined;
    for (const row of this.deps.store.listTimers()) {
      if (!this.eligible(row) || this.running.has(idOf(row.owner, row.key))) continue;
      if (!next || row.nextAt < next.nextAt) next = row;
    }
    const id = next && idOf(next.owner, next.key);
    if (this.armed && next && this.armed.id === id && this.armed.at === next.nextAt) return;
    this.cancelArmed();
    if (!next || !id) return;
    const at = next.nextAt;
    const generation = this.generation;
    this.armed = { id, at, cancel: this.deps.clock.setTimer(at, () => {
      if (generation !== this.generation || this.closed || this.failure) return;
      this.armed = undefined;
      this.tick();
    }) };
  }

  private tick(): void {
    if (this.closed || this.failure) return;
    this.attempt("scan", () => this.scan());
    this.arm();
  }

  private scan(): void {
    const now = this.deps.clock.now();
    for (const candidate of this.deps.store.listTimers()) {
      if (this.closed || this.failure) break;
      if (candidate.nextAt > now || !this.active(candidate) || this.running.has(idOf(candidate.owner, candidate.key))) continue;
      // 前一条处理函数可以同步撤销或改排后一条，候选快照不能授权旧版本继续执行。
      const row = this.deps.store.timer(candidate.owner, candidate.key);
      if (!row || row.revision !== candidate.revision) continue;
      if (row.nextAt > now || !this.active(row) || this.running.has(idOf(row.owner, row.key))) continue;
      this.run(parse(row), now);
    }
  }

  // 至少跑一次：跑完（含抛错）才推进（取舍 7）。
  private run(parsed: Parsed, now: number): void {
    const { row } = parsed;
    const id = idOf(row.owner, row.key);
    const handler = this.handlers.get(row.handler) as { owner: string; run: TimerHandlerDeclaration["run"] };
    this.running.set(id, row.revision);
    // 机制代码可能同步要求宿主关闭，先登记可等待的任务再调用它。
    let complete!: () => void;
    const task = new Promise<void>(resolve => { complete = resolve; });
    this.inflight.add(task);
    const timer = { owner: row.owner, key: row.key, revision: row.revision, scheduledAt: row.nextAt };
    void (async () => {
      let handlerOutcome: "returned" | "threw" = "returned";
      try {
        try {
          await handler.run({
            prompts: this.deps.prompts,
            key: row.key, ...(parsed.payload !== undefined ? { payload: parsed.payload } : {}),
            scheduledAt: row.nextAt, late: now - row.nextAt, time: this.deps.time,
            dispatch: (event, options) => this.deps.dispatch(event, options), signal: this.controller.signal,
            delivery: { post: item => this.deps.post(item) },
          });
        } catch (error) {
          handlerOutcome = "threw";
          report(this.deps.onError, { hook: row.handler, at: "timer", error, timer: { ...timer, phase: "handler", handlerOutcome } });
        }
        try { this.finish(parsed); }
        catch (error) {
          this.paused.set(id, row.revision);
          report(this.deps.onError, {
            hook: row.handler, at: "timer", error,
            timer: { ...timer, phase: "completion", handlerOutcome, pausedRevision: row.revision },
          });
        }
      } finally {
        this.inflight.delete(task);
        this.running.delete(id);
        complete();
        this.arm();
      }
    })();
  }

  private finish(parsed: Parsed): void {
    const { row, schedule } = parsed;
    const now = this.deps.clock.now();
    this.deps.store.sql.transaction(() => {
      const current = this.deps.store.timer(row.owner, row.key);
      if (!current) return;
      // 处理函数里改过自己这一条：只记上次运行，不覆盖它的新安排。
      if (current.revision !== row.revision) { this.deps.store.putTimer({ ...current, lastRunAt: now, updatedAt: now }); return; }
      const next = this.following(schedule, row.nextAt, now);
      if (next === undefined) this.deps.store.deleteTimer(row.owner, row.key);
      else this.deps.store.putTimer({ ...current, nextAt: next, lastRunAt: now, updatedAt: now });
    });
  }
}
