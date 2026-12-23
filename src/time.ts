import { Cron } from "croner";
import type { Clock, TimeView } from "./types.js";

// 写库之前调：时区不认识，Intl 抛 RangeError。
export function checkTimezone(timezone: unknown): string {
  if (timezone === undefined) return "UTC";
  if (typeof timezone !== "string" || !timezone.trim()) throw new Error("timezone must be an IANA time zone name");
  try { new Intl.DateTimeFormat("en-CA", { timeZone: timezone }); }
  catch { throw new Error(`Unknown timezone: ${timezone}`); }
  return timezone;
}

// 只此一处用 croner：以后要换库只改这里。
function cronNext(expression: unknown, timezone: string, from: number): number | undefined {
  if (typeof expression !== "string" || expression.trim().split(/\s+/).length !== 5) throw new Error(`Cron expressions require 5 fields (minute hour day month weekday): ${String(expression)}`);
  let cron: Cron;
  try { cron = new Cron(expression.trim(), { timezone }); }
  catch (error) { throw new Error(`Invalid cron expression: ${expression} (${error instanceof Error ? error.message : String(error)})`); }
  return cron.nextRun(new Date(from))?.getTime();
}

export function createTimeView(clock: Clock, timezone: string): TimeView {
  // en-CA 的日期格式正好是 YYYY-MM-DD。
  const days = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  return Object.freeze({
    now: () => clock.now(),
    timezone,
    dayKey: (at?: number) => days.format(at ?? clock.now()),
    nextCron: (expression: string, from?: number) => cronNext(expression, timezone, from ?? clock.now()),
  });
}
