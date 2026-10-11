import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveEndpoint, requiresKeyReentry } from "../dist/index.js";

const data = JSON.parse(readFileSync(new URL("../../conformance/endpoints.json", import.meta.url), "utf8"));

test("chat endpoints match the shared vectors", () => {
  assert.ok(data.cases.length >= 42);
  for (const c of data.cases) assert.equal(resolveEndpoint(c.type, c.baseUrl), c.expect, `${c.type} ${JSON.stringify(c.baseUrl)}`);
});

test("models endpoints match the shared vectors", () => {
  for (const c of data.models_cases) assert.equal(resolveEndpoint(c.type, c.baseUrl, "models"), c.expect, `${c.type} ${c.baseUrl}`);
});

test("key re-entry matches the shared vectors", () => {
  for (const c of data.key_reentry_cases) assert.equal(requiresKeyReentry(c.old, c.new), c.expect, c.note);
});

test("unknown type is null; aliases accepted; bad kind throws", () => {
  assert.equal(resolveEndpoint("nope", "https://a.example.com"), null);
  assert.equal(resolveEndpoint("openai_chat", "https://a.example.com/v1"), "https://a.example.com/v1/chat/completions");
  assert.throws(() => resolveEndpoint("responses", "https://a.example.com", "weird"), RangeError);
});
