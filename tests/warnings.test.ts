import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import type { AgentPlugs, AgentWarning, AgentWarningCode } from "../src/index.js";
import { warningReporter } from "../src/warnings.js";

const warning: AgentWarning = { code: "ORPHAN_APPEND_TO_USER", message: "test", conversation: "c" };
afterEach(() => { vi.restoreAllMocks(); });

it("forwards structured warnings to the host instead of Node", () => {
  const emit = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  const host = vi.fn();
  warningReporter(host)(warning);
  expect(host).toHaveBeenCalledWith(warning);
  expect(emit).not.toHaveBeenCalled();
});

it("uses a coded Node warning by default", () => {
  const emit = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  warningReporter(undefined)(warning);
  expect(emit).toHaveBeenCalledWith(warning.message, { code: warning.code });
  emit.mockImplementation(() => { throw new Error("disabled"); });
  expect(() => warningReporter(undefined)(warning)).not.toThrow();
});

it("isolates throwing and rejecting hosts", async () => {
  const fail = () => { throw new Error("host failed"); };
  expect(() => warningReporter(fail)(warning)).not.toThrow();
  warningReporter(async () => fail())(warning);
  await Promise.resolve();
});

it("exports the exact warning codes received by host callbacks", () => {
  type CallbackWarning = Parameters<NonNullable<AgentPlugs["onWarning"]>>[0];
  expectTypeOf<CallbackWarning["code"]>().toEqualTypeOf<AgentWarningCode>();
  expectTypeOf<AgentWarningCode>().toEqualTypeOf<
    "UNUSED_SLOT" | "ORPHAN_APPEND_TO_USER" | "UNREGISTERED_MESSAGE_KIND" | "CORRUPT_MESSAGE_KIND_READING"
    | "COMPRESSION_THRESHOLD_BELOW_BASELINE" | "SQLITE_MULTIPLE_AGENTS" | "TURN_TOOL_BUDGET_EXCEEDED"
  >();
});
