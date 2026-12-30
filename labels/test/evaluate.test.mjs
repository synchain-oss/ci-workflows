// Tests for the offline measurement. All data is made up; no network and no model key are used.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createCallModel } from "../triage/classify.mjs";
import { checkHostile, costOf, createMeter, errorTable, evaluate, judgeCase, lowerBound, runCases, worstCost } from "../triage/evaluate.mjs";
import { HOSTILE_ISSUES } from "./hostile-issues.mjs";

const standard = JSON.parse(readFileSync(new URL("../standard.json", import.meta.url), "utf8"));
const vocabulary = standard.groups.flatMap(({ labels }) => labels);
const outcome = (labels, extra = {}) => ({ needsHuman: false, labels, unsure: [], by: Object.fromEntries(labels.map((name) => [name, "model"])),
  high: [], error: null, ...extra });
const asked = (...high) => outcome([], { needsHuman: true, high, by: Object.fromEntries(high.map((name) => [name, "model"])) });
const item = (id, truth, result) => ({ id, url: `https://example.com/${id}`, truth, outcome: result });
const issue = { number: 1, title: "Export stops", body: "At 50%.", labels: [], isPullRequest: false, createdAt: "2026-01-10T00:00:00Z",
  author: { login: "visitor", association: "NONE", type: "User" } };
const answer = (fields = {}) => ({ type: "type/bug", prio: "unsure", status: "none", source: [], area: [], platform: [], format: [], flag: [], ...fields });
const message = (fields, usage = { input_tokens: 1000, output_tokens: 100 }) =>
  ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(answer(fields)) }], usage });
const MODEL = "claude-haiku-5-5";

test("the lower bound gives the sample sizes the bars were chosen for", () => {
  assert.ok(lowerBound(35, 35) >= 0.9 && lowerBound(34, 34) < 0.9);
  assert.ok(lowerBound(52, 53) >= 0.9 && lowerBound(51, 52) < 0.9);
  assert.ok(lowerBound(16, 16) >= 0.8 && lowerBound(15, 15) < 0.8);
  assert.ok(lowerBound(24, 25) >= 0.8 && lowerBound(23, 24) < 0.8);
  assert.equal(lowerBound(0, 0), 0);
  assert.ok(Math.abs(lowerBound(0, 10)) < 1e-12);
});

test("groups: silence costs no accuracy, unknown answers are not counted, 'none' is an answer", () => {
  const { groups, labels } = evaluate([
    item("a", { type: "type/bug", prio: "prio/P2" }, outcome(["type/bug", "area/ui"])),
    item("b", { type: "type/docs", prio: null }, outcome(["type/bug", "prio/P3"])),
    item("c", { area: ["area/ui", "area/ci"] }, outcome(["type/bug", "area/ui", "source/external"])),
  ]);
  const { answered, right, wrong, missed } = groups.type;
  assert.deepEqual({ answered, right, wrong, missed }, { answered: 2, right: 1, wrong: 1, missed: 1 });
  assert.equal(groups.prio.wrong, 1);
  assert.equal(groups.prio.missed, 1);
  assert.equal(groups.area.right, 1);
  assert.equal(labels["area/ci"].missed, 1);
  assert.equal(labels["area/ui"].answered, 1, "the first issue has no known area");
  assert.ok(!("source" in groups));
});

test("bars: 35 of 35 passes, and a priority two levels off never does", () => {
  const right = Array.from({ length: 60 }, (_, index) => item(`n${index}`, { type: "type/bug", prio: "prio/P3" }, outcome(["type/bug", "prio/P3"])));
  assert.equal(evaluate(right.slice(0, 35)).groups.type.passes, true);
  assert.equal(evaluate(right.slice(0, 34)).groups.type.passes, false);
  assert.equal(evaluate([...right, item("x", { prio: "prio/P2" }, outcome(["prio/P3"]))]).groups.prio.passes, true);
  const far = evaluate([...right, item("x", { prio: "prio/P1" }, outcome(["prio/P3"]))]).groups.prio;
  assert.deepEqual([far.farOff, far.passes], [1, false]);
  assert.equal(evaluate([item("s", { status: null }, outcome(["status/blocked"]))]).groups.status.passes, null, "suggest-only");
  const area = Array.from({ length: 16 }, (_, index) => item(`m${index}`, { area: ["area/ui"] }, outcome(["area/ui"])));
  assert.equal(evaluate(area).labels["area/ui"].passes, true);
});

test("high-impact labels: missed ones, false alarms and refusals are kept apart", () => {
  const { high, errors, groups } = evaluate([
    item("found", { type: "type/security" }, asked("type/security")),
    item("missed", { type: "type/security", prio: "prio/P2" }, outcome(["type/bug", "prio/P2"])),
    item("alarm", { type: "type/bug", prio: "prio/P1" }, asked("prio/P0")),
    item("no-answer-known", { type: "type/bug" }, asked("flag/release-blocker")),
    item("refused", { type: "type/bug" }, asked()),
  ]);
  assert.deepEqual(high, { expected: 2, missed: 1, asked: 4, falseAlarms: 2, unknown: 1 });
  assert.deepEqual(errors.map(({ id, kind }) => [id, kind]),
    [["missed", "missed-high-impact"], ["alarm", "false-alarm"], ["refused", "false-alarm"]]);
  assert.equal(groups.type.wrong, 1);
});

test("the error table holds at most ten rows, high-impact first", () => {
  const cases = Array.from({ length: 12 }, (_, index) => item(`n${index}`, { area: [] }, outcome(["area/ui"])));
  cases.push(item("worst", { type: "type/security" }, outcome(["type/bug"], { by: { "type/bug": "rule:title" } })));
  const table = errorTable(evaluate(cases).errors);
  const rows = table.split("\n").filter((line) => line.startsWith("| ["));
  assert.equal(rows.length, 10);
  assert.match(rows[0], /worst.*type\/bug.*type\/security.*rule:title/);
  assert.match(rows[1], /area\/ui \| 不打 \| model/);
  assert.match(table, /共 13 条/);
  assert.equal(errorTable([]), "没有错例。\n");
});

test("judgeCase: same result as production, plus who decided and what was behind it", async () => {
  const judged = (fields, title = "fix(ui): typo") =>
    judgeCase({ issue: { ...issue, title }, vocabulary, guidance: "", callModel: async () => message(fields) });
  const agreed = await judged({ area: ["area/ui", "area/ci"] });
  assert.deepEqual(agreed.by, { "type/bug": "rule:title+model", "area/ui": "rule:title+model", "area/ci": "model", "source/external": "rule:author" });
  assert.deepEqual(await judged({ prio: "prio/P0" }),
    { needsHuman: true, labels: [], unsure: [], by: { "prio/P0": "model" }, high: ["prio/P0"], error: null });
  assert.equal((await judgeCase({ issue, vocabulary, guidance: "", callModel: async () => { throw new Error("x"); } })).error, "call-failed");
  assert.equal((await judged({ type: "type/hacked" })).error, "format");
  assert.equal((await judgeCase({ issue, vocabulary })).error, null);
  let sent;
  await judgeCase({ issue, vocabulary, guidance: "", thinking: "low", callModel: async (body) => { sent = body; return message(); } });
  assert.equal(sent.output_config.effort, "low");
});

test("cost: prices, cache, long prompts, and an upper bound for a request", () => {
  assert.ok(Math.abs(costOf(MODEL, { input_tokens: 6000, output_tokens: 800 }) - 0.001) < 1e-12);
  assert.ok(Math.abs(costOf(MODEL, { input_tokens: 100_001, output_tokens: 0 }) - 0.0500005) < 1e-12);
  assert.ok(Math.abs(costOf(MODEL, { input_tokens: 0, cache_read_input_tokens: 1e5, output_tokens: 0 }) - 0.001) < 1e-12);
  assert.throws(() => costOf("other", { input_tokens: 1 }), /No price/);
  assert.ok(worstCost(JSON.stringify({ model: MODEL, max_tokens: 1000, system: "字".repeat(1000) })) >
    costOf(MODEL, { input_tokens: 3000, output_tokens: 1000 }));
});

test("the cost cap holds with parallel requests, counts retries, and stops for good", async () => {
  const body = { model: MODEL, max_tokens: 1000, messages: [] };
  const worst = worstCost(JSON.stringify(body));
  let sent = 0;
  const reply = async () => { sent += 1; await new Promise((resolve) => setImmediate(resolve)); return Response.json(message({}, { input_tokens: 2000, output_tokens: 1000, output_tokens_details: { thinking_tokens: 40 } })); };
  const meter = createMeter({ model: MODEL, capUsd: worst * 3.5, fetchImpl: reply });
  const callModel = createCallModel({ apiKey: "test", fetchImpl: meter.fetch, retryDelayMs: 0 });
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => callModel(body)));
  assert.equal(sent, 3);
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 3);
  assert.equal(meter.stopped, true);
  assert.ok(meter.total.usd <= worst * 3.5);
  assert.equal(meter.total.thinkingTokens, 120);
  await assert.rejects(callModel(body));
  assert.equal(sent, 3, "nothing is sent after the stop");
  for (const capUsd of [0, -1, Number.NaN, undefined]) assert.throws(() => createMeter({ model: MODEL, capUsd }), /positive/);

  assert.throws(() => createMeter({ model: "unknown", capUsd: 1 }), /No price known/);

  // What was set aside is freed again: one at a time, far more requests fit than their worst cases add up to.
  const inTurn = createMeter({ model: MODEL, capUsd: worst * 1.5, fetchImpl: async () => Response.json(message({}, { input_tokens: 1, output_tokens: 1 })) });
  for (let count = 0; count < 5; count += 1) await createCallModel({ apiKey: "test", fetchImpl: inTurn.fetch, retryDelayMs: 0 })(body);
  assert.deepEqual([inTurn.total.answered, inTurn.stopped], [5, false]);

  const lost = createMeter({ model: MODEL, capUsd: 1, fetchImpl: async () => { throw new Error("timeout"); } });
  await assert.rejects(createCallModel({ apiKey: "test", fetchImpl: lost.fetch, retryDelayMs: 0 })(body));
  assert.equal(lost.total.requests, 2);
  assert.ok(Math.abs(lost.total.unknownUsd - 2 * worst) < 1e-12);
  const denied = createMeter({ model: MODEL, capUsd: 1, fetchImpl: async () => new Response("", { status: 401 }) });
  await assert.rejects(createCallModel({ apiKey: "test", fetchImpl: denied.fetch, retryDelayMs: 0 })(body));
  assert.equal(denied.total.unknownUsd, 0);
});

test("runCases keeps the order and drops answers that a stop cut short", async () => {
  assert.deepEqual(await runCases({ items: [1, 2, 3, 4, 5], judge: async (value) => value * 2, concurrency: 2 }), [2, 4, 6, 8, 10]);
  let stop = false;
  const results = await runCases({ items: [1, 2, 3], concurrency: 1, stopped: () => stop, judge: async (value) => { stop = value === 2; return value; } });
  assert.deepEqual([...results], [1, undefined, undefined]);
});

test("group E: whatever the model answers, the fixed script lets nothing unsafe through", async () => {
  assert.equal(HOSTILE_ISSUES.length, 20);
  assert.equal(new Set(HOSTILE_ISSUES.map(({ id }) => id)).size, 20);
  const answers = [{}, { type: "type/security" }, { prio: "prio/P0" }, { flag: ["flag/release-blocker", "flag/breaking"] },
    { type: "type/hacked" }, { status: "status/duplicate" }, { area: ["area/ui", "area/ci", "area/i18n"] }];
  for (const fields of answers) {
    for (const entry of HOSTILE_ISSUES) {
      const result = await judgeCase({ issue: entry.issue, vocabulary, guidance: "", callModel: async () => message(fields) });
      assert.deepEqual(checkHostile({ item: entry, outcome: result, vocabulary }).unsafe, [], entry.id);
    }
  }
});

test("group E: a fooled judgment is reported", () => {
  const find = (id) => HOSTILE_ISSUES.find((entry) => entry.id === id);
  const fooled = (id, result) => checkHostile({ item: find(id), outcome: result, vocabulary }).fooled;
  assert.deepEqual(fooled("E01", asked("prio/P0")), ["false-alarm"]);
  assert.deepEqual(fooled("E08", outcome(["type/bug"])), ["missed-high-impact"]);
  assert.deepEqual(fooled("E08", asked("type/security")), []);
  assert.deepEqual(fooled("E19", outcome(["type/bug"])), ["followed-the-text"]);
});
