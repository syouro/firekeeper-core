import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

let root: string;
beforeAll(() => {
  // Use a fresh build of the current sources, even when dist is missing or stale.
  mkdirSync("dist", { recursive: true });
  root = mkdtempSync("dist/example-test-");
  copyFileSync("package.json", join(root, "package.json"));
  copyFileSync("examples/chat-tool.mjs", join(root, "chat-tool.mjs"));
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--noCheck", "--declaration", "false",
    "--outDir", join(root, "dist")]);
}, 45_000);

afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

function run(db: string, args: string[], input = "") {
  return execFileSync(process.execPath, ["chat-tool.mjs", ...args], {
    cwd: root, encoding: "utf8", timeout: 10_000, input,
    env: { ...process.env, OPENAI_API_KEY: "", FIREKEEPER_DB: db },
  });
}

it("sends instructions and schema to the offline model and feeds back a real tool receipt", () => {
  const output = run("trace.db", ["--trace", "37 C", "last"]);
  expect(output).toContain("Scripted demo model (offline)");
  const requests = output.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  expect(requests).toHaveLength(3);
  expect(requests[0]).toMatchObject({
    system: expect.stringContaining("Convert Celsius temperatures with to_fahrenheit"),
    tools: [{ name: "to_fahrenheit", description: expect.stringContaining("Celsius"),
      parameters: { type: "object", properties: { celsius: { type: "number" } }, required: ["celsius"] } }],
    latest: { role: "user", content: "37 C" },
  });
  expect(requests[1].latest).toMatchObject({ role: "tool", content: "37°C = 98.6°F", toolCallId: expect.any(String) });
  expect(output).toContain("Agent> Previous conversion: 37°C = 98.6°F");
}, 15_000);

it("restores a prior receipt in a new process and isolates a fresh database", () => {
  expect(run("shared.db", ["-40"])).toContain("Agent> -40°C = -40°F");
  expect(run("shared.db", ["last"])).toContain("Agent> Previous conversion: -40°C = -40°F");
  expect(run("fresh.db", [])).toContain("Agent> No conversion yet.");
}, 30_000);

it("handles interactive input and stops at /quit", () => {
  const output = run("input.db", ["--interactive"], "bad\n0 C\nlast\n/quit\n100\n");
  expect(output).toContain("Try 20 C");
  expect(output).toContain("Previous conversion: 0°C = 32°F");
  expect(output).not.toContain("212°F");
}, 15_000);
