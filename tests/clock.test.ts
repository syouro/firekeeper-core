import { afterEach, describe, expect, it, vi } from "vitest";
import { FrozenClock, SystemClock } from "../src/clock.js";
import { checkTimezone, createTimeView } from "../src/time.js";

afterEach(() => { vi.useRealTimers(); });

describe("冻结时钟", () => {
  it("advance 按到期先后调定时器，同一时刻按排的先后；fire 里新排的落在范围内也会调；取消的不调", () => {
    const clock = new FrozenClock(1_000);
    const fired: string[] = [];
    clock.setTimer(1_300, () => fired.push(`c@${clock.now()}`));
    clock.setTimer(1_100, () => {
      fired.push(`a@${clock.now()}`);
      clock.setTimer(1_200, () => fired.push(`nested@${clock.now()}`));
    });
    clock.setTimer(1_100, () => fired.push(`b@${clock.now()}`));
    const cancel = clock.setTimer(1_150, () => fired.push("cancelled"));
    cancel();
    cancel();
    clock.setTimer(5_000, () => fired.push("later"));
    clock.advance(500);
    expect(fired).toEqual(["a@1100", "b@1100", "nested@1200", "c@1300"]);
    expect(clock.now()).toBe(1_500);
    expect(clock.pending()).toBe(1);
  });

  it("不晚于现在的定时器在下一次 advance 时调", () => {
    const clock = new FrozenClock(1_000);
    const fired: number[] = [];
    clock.setTimer(900, () => fired.push(clock.now()));
    clock.advance(0);
    expect(fired).toEqual([1_000]);
  });
});

describe("系统时钟", () => {
  it("setTimer 到点调一次，取消后不调", () => {
    vi.useFakeTimers({ now: 0 });
    const clock = new SystemClock();
    let fired = 0;
    clock.setTimer(100, () => fired++);
    const cancel = clock.setTimer(100, () => fired += 10);
    cancel();
    vi.advanceTimersByTime(99);
    expect(fired).toBe(0);
    vi.advanceTimersByTime(1);
    expect(fired).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(fired).toBe(1);
  });

  it("超过 setTimeout 上限分段排，不会提前触发", () => {
    vi.useFakeTimers({ now: 0 });
    const clock = new SystemClock();
    const thirtyDays = 30 * 24 * 3_600_000;
    let fired = 0;
    clock.setTimer(thirtyDays, () => fired++);
    vi.advanceTimersByTime(2_147_483_647);
    expect(fired).toBe(0);
    vi.advanceTimersByTime(thirtyDays - 2_147_483_647);
    expect(fired).toBe(1);
  });
});

describe("时区与时间视图", () => {
  it("timezone 不写是 UTC，不认识就报错", () => {
    expect(checkTimezone(undefined)).toBe("UTC");
    expect(checkTimezone("Asia/Shanghai")).toBe("Asia/Shanghai");
    expect(() => checkTimezone("Mars/Base")).toThrow("Unknown timezone");
    expect(() => checkTimezone("")).toThrow("IANA");
  });

  it("dayKey 按时区算日历日：同一时刻在 UTC 与上海是不同的两天", () => {
    const at = Date.UTC(2026, 9, 14, 16, 30);
    const clock = new FrozenClock(at);
    expect(createTimeView(clock, "UTC").dayKey()).toBe("2026-10-14");
    expect(createTimeView(clock, "Asia/Shanghai").dayKey()).toBe("2026-10-15");
    expect(createTimeView(clock, "Asia/Shanghai").dayKey(Date.UTC(2026, 9, 14, 15, 59))).toBe("2026-10-14");
  });

  it("nextCron 按时区算下一次、不含 from；表达式非法或不是 5 段抛错", () => {
    const view = createTimeView(new FrozenClock(Date.UTC(2026, 9, 14, 15, 30)), "Asia/Shanghai");
    const eight = Date.UTC(2026, 9, 15, 0, 0);
    expect(view.nextCron("0 8 * * *")).toBe(eight);
    expect(view.nextCron("0 8 * * *", eight)).toBe(Date.UTC(2026, 9, 16, 0, 0));
    expect(createTimeView(new FrozenClock(Date.UTC(2026, 9, 14, 15, 30)), "UTC").nextCron("0 8 * * *")).toBe(Date.UTC(2026, 9, 15, 8, 0));
    expect(() => view.nextCron("bad cron")).toThrow("5 fields");
    expect(() => view.nextCron("0 0 8 * * *")).toThrow("5 fields");
    expect(() => view.nextCron("99 8 * * *")).toThrow("Invalid cron expression");
  });
});
