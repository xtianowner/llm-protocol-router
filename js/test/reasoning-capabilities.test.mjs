import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { parseReasoningCapabilities } from "../dist/index.js";

const row = value => parseReasoningCapabilities([{ id: "opaque-model", ...value }])["opaque-model"];
const unknown = row({});

test("shared declaration fixtures remain identical for both client adapters", async () => {
  const fixtures = JSON.parse(await readFile(new URL("./reasoning-fixtures.json", import.meta.url), "utf8"));
  for (const fixture of fixtures) assert.deepEqual(parseReasoningCapabilities([fixture.model])["opaque-model"], fixture.expected, fixture.name);
});

test("ordinary model IDs, model names and global schema errors never infer reasoning support", () => {
  const result = parseReasoningCapabilities({ data: [
    { id: "gpt-6.1-sol" },
    { id: "thinking-high", error: { message: "reasoning_effort supports low, high, max" } },
    { id: "opaque", supported_parameters: ["reasoning", "reasoning_effort"] },
  ] });
  for (const value of Object.values(result)) assert.deepEqual(value, unknown);
  assert.deepEqual(unknown, { reasoning: null, effortLevels: null, defaultEffort: null, defaultEnabled: null, canDisable: null, effortSelection: "unknown", budget: null, source: "unknown" });
});

test("Codex manifest declares exact deduplicated efforts and a validated default", () => {
  const result = parseReasoningCapabilities({ models: [{ slug: "custom-native", supported_reasoning_levels: ["low", { effort: "high", description: "native high" }, "low"], default_reasoning_level: "high" }] });
  assert.deepEqual(result["custom-native"], { ...unknown, source: "codex-manifest", reasoning: true, effortSelection: "declared", effortLevels: ["low", "high"], defaultEffort: "high" });
  assert.equal(row({ supported_reasoning_levels: ["high"], default_reasoning_level: "medium" }).defaultEffort, null);
  assert.equal(row({ supported_reasoning_levels: ["none"] }).canDisable, true);
});

test("missing, empty, null and malformed Codex levels remain distinct", () => {
  assert.deepEqual(row({}), unknown);
  assert.deepEqual(row({ supported_reasoning_levels: null }), unknown);
  assert.deepEqual(row({ supported_reasoning_levels: [null] }), unknown);
  assert.deepEqual(row({ supported_reasoning_levels: ["high", "HIGH"] }), unknown);
  assert.deepEqual(row({ supported_reasoning_levels: [] }), { ...unknown, source: "codex-manifest", effortSelection: "declared", effortLevels: [] });
});

test("OpenRouter metadata keeps provider effort values, default, mandatory and budget controls", () => {
  const value = row({ reasoning: { supported_efforts: ["max", "high", "low"], default_effort: "max", default_enabled: true, mandatory: true, supports_max_tokens: true } });
  assert.deepEqual(value, { ...unknown, source: "openrouter", reasoning: true, effortSelection: "declared", effortLevels: ["max", "high", "low"], defaultEffort: "max", defaultEnabled: true, canDisable: false, budget: {} });
  assert.equal(row({ reasoning: { supported_efforts: ["none", "high"] } }).canDisable, true);
  assert.equal(row({ reasoning: { supported_efforts: ["high"], mandatory: false } }).canDisable, true);
  assert.equal(row({ reasoning: { supported_efforts: ["high"] } }).canDisable, null);
});

test("OpenRouter null means unrestricted; omitted means no effort selector; empty stays empty", () => {
  const unrestricted = row({ reasoning: { supported_efforts: null, default_effort: "high" } });
  assert.equal(unrestricted.effortSelection, "unrestricted");
  assert.equal(unrestricted.effortLevels, null);
  assert.equal(unrestricted.defaultEffort, "high");
  const absent = row({ reasoning: { mandatory: true } });
  assert.equal(absent.effortSelection, "unavailable");
  assert.equal(absent.effortLevels, null);
  assert.equal(absent.canDisable, false);
  const empty = row({ reasoning: { supported_efforts: [] } });
  assert.equal(empty.effortSelection, "declared");
  assert.deepEqual(empty.effortLevels, []);
  assert.deepEqual(row({ reasoning: null }), unknown);
});

test("malformed or contradictory OpenRouter claims never become a supported list", () => {
  for (const reasoning of [
    { supported_efforts: "high" },
    { supported_efforts: ["high", null] },
    { supported_efforts: ["high"], mandatory: "false" },
    { supported_efforts: ["high"], default_enabled: 1 },
    { supported_efforts: ["high"], supports_max_tokens: "yes" },
    { supported_efforts: ["none", "high"], mandatory: true },
    { supported_efforts: ["high"], mandatory: true, default_enabled: false },
  ]) assert.deepEqual(row({ reasoning }), unknown);
});

test("models.dev distinguishes toggles, discrete efforts and token budgets", () => {
  const toggled = row({ reasoning: true, reasoning_options: [{ type: "toggle" }] });
  assert.deepEqual(toggled, { ...unknown, source: "models-dev", reasoning: true, effortSelection: "unavailable", canDisable: true });
  const budget = row({ reasoning: true, reasoning_options: [{ type: "budget_tokens", min: 1024, max: 8192 }] });
  assert.deepEqual(budget.budget, { min: 1024, max: 8192 });
  assert.equal(budget.effortLevels, null);
  assert.equal(budget.canDisable, null);
  const efforts = row({ reasoning: true, reasoning_options: [{ type: "effort", values: [null, "default", "low", "high", "low"] }] });
  assert.deepEqual(efforts.effortLevels, ["low", "high"]);
  assert.equal(efforts.canDisable, null, "parameter omission does not prove thinking can be disabled");
  assert.equal(efforts.defaultEffort, null, "do not invent Medium from unspecified defaults");
});

test("models.dev budgets do not become effort values; malformed declarations stay unknown", () => {
  for (const value of [
    { reasoning: false, reasoning_options: [{ type: "effort", values: ["low"] }] },
    { reasoning_options: [{ type: "budget_tokens", min: 500, max: 100 }] },
    { reasoning_options: [{ type: "budget_tokens", min: -2 }] },
    { reasoning_options: [{ type: "budget_tokens", max: Infinity }] },
    { reasoning_options: [{ type: "effort", values: ["high", 4] }] },
    { reasoning_options: [{ type: "effort", values: ["low"] }, { type: "effort", values: ["high"] }] },
    { reasoning_options: [{ type: "future" }] },
  ]) assert.deepEqual(row(value), unknown);
  assert.deepEqual(row({ reasoning_options: [{ type: "budget_tokens", min: -1 }] }).budget, { min: -1 });
});

test("explicit reasoning boolean is not an effort list", () => {
  const enabled = row({ reasoning: true });
  assert.equal(enabled.reasoning, true);
  assert.equal(enabled.effortSelection, "unknown");
  assert.equal(enabled.effortLevels, null);
  const disabled = row({ reasoning: false });
  assert.equal(disabled.reasoning, false);
  assert.equal(disabled.effortSelection, "unavailable");
});

test("model IDs stay exact, special property names are safe, conflicts never union levels", () => {
  const result = parseReasoningCapabilities([
    { id: "A", reasoning: { supported_efforts: ["low"] } },
    { id: "a", reasoning: { supported_efforts: ["high"] } },
    { id: "duplicate", reasoning: { supported_efforts: ["low"] } },
    { id: "duplicate", reasoning: { supported_efforts: ["high"] } },
    { id: "__proto__", reasoning: { supported_efforts: ["high"] } },
  ]);
  assert.deepEqual(result.A.effortLevels, ["low"]);
  assert.deepEqual(result.a.effortLevels, ["high"]);
  assert.deepEqual(result.duplicate, unknown);
  assert.equal(Object.hasOwn(result, "__proto__"), true);
  assert.deepEqual(result.__proto__.effortLevels, ["high"]);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
});

test("parsing is pure and limits IDs, rows and declaration lengths", () => {
  for (const value of [null, false, "model", {}, { data: {} }]) assert.deepEqual(parseReasoningCapabilities(value), {});
  assert.deepEqual(parseReasoningCapabilities([{ id: "" }, { id: "x".repeat(257) }, null, "id"]), {});
  const input = { data: [{ id: "fixed", reasoning: { supported_efforts: ["high"] } }] };
  const before = JSON.stringify(input);
  parseReasoningCapabilities(input);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(row({ supported_reasoning_levels: Array(65).fill("high") }), unknown);
  const oversized = Array.from({ length: 1001 }, (_, i) => ({ id: `m-${i}` }));
  assert.equal(Object.keys(parseReasoningCapabilities(oversized)).length, 1000);
});
