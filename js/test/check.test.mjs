import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ConnectionCheckError, listModels, loadConfig, probe } from "../dist/index.js";
import { fakeServer, json, project, yamlFor } from "./helpers.mjs";

const table = JSON.parse(readFileSync(new URL("../../conformance/probe-errors.json", import.meta.url), "utf8"));
const KEY = "sk-test-secret-123";
process.env.LPR_TEST_KEY = KEY;
const provider = (type, base, key = KEY) => { process.env.LPR_TEST_KEY = key; return loadConfig(project(yamlFor(type, base))).providers.p; };
const OK = {
  chat_completions: { choices: [{ message: { content: "OK" } }] },
  responses: { output: [] },
  anthropic: { content: [{ type: "text", text: "OK" }] },
};

for (const [type, path] of [["chat_completions", "/v1/chat/completions"], ["responses", "/v1/responses"], ["anthropic", "/v1/messages"]]) {
  test(`probe ok: ${type}`, async () => {
    const srv = await fakeServer((req, b, res) => json(res, OK[type]));
    try {
      const base = type === "anthropic" ? srv.url : srv.url + "/v1";
      const r = await probe(provider(type, base), "m1");
      assert.equal(r.ok, true); assert.equal(r.endpoint, srv.url + path); assert.equal(srv.hits[0].url, path); assert.equal(srv.hits[0].body.model, "m1");
      assert.ok(srv.hits[0].headers[type === "anthropic" ? "x-api-key" : "authorization"].includes(KEY));
    } finally { await srv.close(); }
  });
}

test("status → code table (shared) and no key leak", async () => {
  const cases = [...Object.entries(table.status_codes).map(([s, c]) => [Number(s), c]), [418, table.default_4xx], [500, table.default_5xx]];
  for (const [status, code] of cases) {
    const srv = await fakeServer((req, b, res) => { res.writeHead(status, { location: "http://127.0.0.1:1/x" }); res.end("{}"); });
    try {
      await assert.rejects(probe(provider("chat_completions", srv.url + "/v1"), "m"), (e) => e instanceof ConnectionCheckError && e.code === code && e.statusCode === status && !e.message.includes(KEY), `${status}`);
    } finally { await srv.close(); }
  }
});

test("local error codes", async () => {
  const code = async (p, m, fn = probe) => fn(p, m).then(() => null, (e) => e.code);
  assert.equal(await code({ ...provider("chat_completions", "https://x.example.com/v1"), baseUrl: "ftp://x" }, "m"), "no_endpoint");
  assert.equal(await code(provider("chat_completions", "https://x.example.com/v1", ""), "m"), "no_key");
  assert.equal(await code(provider("chat_completions", "https://x.example.com/v1"), " "), "no_model");
  assert.equal(await code(provider("chat_completions", "http://127.0.0.1:1/v1"), "m"), "unreachable");
  for (const [body, ctype, c] of [["<html>", "text/html", "not_json"], ["{oops", "application/json", "bad_json"], ['{"x":1}', "application/json", "unexpected_shape"]]) {
    const srv = await fakeServer((req, b, res) => { res.writeHead(200, { "content-type": ctype }); res.end(body); });
    try { assert.equal(await code(provider("chat_completions", srv.url + "/v1"), "m"), c); } finally { await srv.close(); }
  }
  const slow = await fakeServer(() => {});
  try { await assert.rejects(probe(provider("chat_completions", slow.url + "/v1"), "m", { timeoutMs: 150 }), (e) => e.code === "timeout"); } finally { await slow.close(); }
});

test("probe retries with max_completion_tokens after a 400", async () => {
  const srv = await fakeServer((req, b, res) => ("max_tokens" in b ? json(res, { error: {} }, 400) : json(res, OK.chat_completions)));
  try {
    assert.equal((await probe(provider("chat_completions", srv.url + "/v1"), "m")).ok, true);
    assert.ok("max_tokens" in srv.hits[0].body && "max_completion_tokens" in srv.hits[1].body);
  } finally { await srv.close(); }
});

test("listModels: openai + anthropic, dedupe/sort/cap, errors", async () => {
  const srv = await fakeServer((req, b, res) => json(res, { data: [{ id: "b" }, { id: "a" }, { id: "a" }, { id: 3 }, {}] }));
  try {
    assert.deepEqual(await listModels(provider("responses", srv.url + "/v1")), ["a", "b"]);
    assert.equal(srv.hits[0].url, "/v1/models"); assert.equal(srv.hits[0].method, "GET");
    assert.deepEqual(await listModels(provider("anthropic", srv.url)), ["a", "b"]);
    assert.equal(srv.hits[1].url, "/v1/models?limit=1000");
  } finally { await srv.close(); }
  const big = await fakeServer((req, b, res) => json(res, { data: Array.from({ length: 700 }, (_, i) => ({ id: `m${String(i).padStart(4, "0")}` })) }));
  try { assert.equal((await listModels(provider("chat_completions", big.url + "/v1"))).length, 500); } finally { await big.close(); }
  const bad = await fakeServer((req, b, res) => json(res, {}, 401));
  try { await assert.rejects(listModels(provider("chat_completions", bad.url + "/v1")), (e) => e.code === "invalid_key"); } finally { await bad.close(); }
  const shape = await fakeServer((req, b, res) => json(res, { nope: 1 }));
  try { await assert.rejects(listModels(provider("chat_completions", shape.url + "/v1")), (e) => e.code === "unexpected_shape"); } finally { await shape.close(); }
});
