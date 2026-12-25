import { afterEach, expect, it, vi } from "vitest";
import { warningReporter } from "../src/warnings.js";

const warning = { code: "TEST_WARNING", message: "test", conversation: "c" };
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
