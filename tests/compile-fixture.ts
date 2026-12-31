import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

// A synchronous compiler blocks Vitest's hook timer. Bound the child itself first.
const compilerTimeout = 60_000;
export const compileHookTimeout = compilerTimeout + 15_000;

export function compileFixture(project: string, out: string) {
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "-p", project, "--noCheck", "--declaration", "false", "--outDir", out],
    { timeout: compilerTimeout, killSignal: "SIGKILL" });
}
