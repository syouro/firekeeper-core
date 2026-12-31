import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { compileFixture, compileHookTimeout } from "./compile-fixture.js";

let out: string;
beforeAll(() => {
  // 子进程直接用 Node 执行本次源码，避免依赖已有构建或测试执行器自身的活动句柄。
  mkdirSync("dist", { recursive: true });
  out = mkdtempSync("dist/clock-test-");
  compileFixture("tests/fixtures/tsconfig.clock.json", out);
}, compileHookTimeout);

afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
});

it.each(["fallback", "retry", "abort", "close", "schedule"])("SystemClock 子进程正常完成并退出（%s）", mode => {
  const fixture = join(out, "tests/fixtures/clock-process.js");
  const result = execFileSync(process.execPath, [fixture, mode], { timeout: 5_000, encoding: "utf8" });
  expect(result).toBe("done");
}, 10_000);
