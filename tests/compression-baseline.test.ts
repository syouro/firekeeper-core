import { expect, it } from "vitest";
import { historyFixture } from "./history-fixture.js";

function setup(keepRecentTurns = 6) {
  let tokens: number | undefined = 120;
  let summaries = 0;
  const fixture = historyFixture({ compress: { thresholdTokens: 100, keepRecentTurns, maxSummaryChars: 100 } }, {
    model: { async *stream() {
      yield { type: "content", delta: "answer" };
      if (tokens !== undefined) yield { type: "metadata", model: "chat", usage: { inputTokens: tokens, outputTokens: 3 } };
    } },
    selectCompressionModel: () => ({ async *stream() {
      summaries++;
      yield { type: "content", delta: "summary" };
      yield { type: "metadata", model: "summary", usage: { inputTokens: 5000, outputTokens: 3 } };
    } }),
  });
  return { ...fixture, count: () => summaries, set: (value?: number) => { tokens = value; } };
}

it("stops the turn-eight compression loop until growth reaches a quarter of the threshold", async () => {
  const { send, count, set, warnings } = setup();
  for (let i = 1; i <= 7; i++) await send(String(i));
  expect(count()).toBe(0);
  for (let i = 8; i <= 14; i++) expect(await send(String(i))).toMatchObject({ kind: "spoke" });
  expect(count()).toBe(1);
  expect(warnings).toEqual([expect.objectContaining({
    conversation: "c", code: "COMPRESSION_THRESHOLD_BELOW_BASELINE", message: expect.stringMatching(/thresholdTokens.*100.*120/),
  })]);
  set(144);
  await send("15");
  set(145);
  await send("16");
  expect(count()).toBe(1);
  await send("17");
  expect(count()).toBe(2);
  expect(warnings).toHaveLength(2);
});

it("waits for measured input and leaves normal compression alone when the baseline fits", async () => {
  const { send, count, set, warnings } = setup(1);
  await send("1");
  await send("2");
  set(undefined);
  await send("3");
  set(100);
  await send("4");
  set(101);
  await send("5");
  expect(count()).toBe(1);
  expect(warnings).toEqual([]);
  await send("6");
  expect(count()).toBe(2);
  expect(warnings).toHaveLength(1);
});

it("allows manual compression and honors a changed threshold during a pause", async () => {
  const { send, count, agent } = setup(1);
  for (const id of ["1", "2", "3", "4"]) await send(id);
  expect(count()).toBe(1);
  expect(await agent.compress.now("c")).toMatchObject({ ok: true });
  await send("5");
  await send("6");
  expect(count()).toBe(2);
  agent.compress.configure({ thresholdTokens: 110 });
  await send("7");
  expect(count()).toBe(3);
});
