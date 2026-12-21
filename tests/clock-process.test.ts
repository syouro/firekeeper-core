import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

let out: string;
beforeAll(() => {
  // 子进程直接用 Node 执行本次源码，避免依赖已有构建或测试执行器自身的活动句柄。
  mkdirSync("dist", { recursive: true });
  out = mkdtempSync("dist/clock-test-");
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.json", "--noCheck", "--outDir", out]);
}, 30_000);

afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
});

it.each(["fallback", "retry", "abort", "close", "schedule"])("SystemClock 子进程正常完成并退出（%s）", mode => {
  const fixture = join(out, "tests/fixtures/clock-process.js");
  const result = execFileSync(process.execPath, [fixture, mode], { timeout: 5_000, encoding: "utf8" });
  expect(result).toBe("done");
}, 10_000);
