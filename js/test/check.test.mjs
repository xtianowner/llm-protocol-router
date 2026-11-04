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

const syntheticProvider = type => ({
  id: "synthetic", name: "Synthetic", type,
  protocol: type === "anthropic" ? "anthropic" : "openai",
  api: type === "anthropic" ? "messages" : type,
  baseUrl: "https://probe.example.invalid/v1", apiKey: KEY,
  extraHeaders: {}, models: [], configError: null,
});
const chatProbeBody = { model: "m1", messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 16 };

for (const value of [undefined, false, true, "true", 1]) {
  test(`disableThinking is strict opt-in for Chat probes (${String(value)})`, async () => {
    const calls = [];
    const fetch = async (_url, init) => { calls.push(JSON.parse(init.body)); return Response.json(OK.chat_completions); };
    const opts = { fetch, ...(value === undefined ? {} : { disableThinking: value }) };
    assert.equal((await probe(syntheticProvider("chat_completions"), "m1", opts)).ok, true);
    assert.deepEqual(calls, [{ ...chatProbeBody, ...(value === true ? { thinking: { type: "disabled" } } : {}) }]);
  });
}

test("disableThinking survives the single Chat token-parameter retry", async () => {
  const calls = [];
  const fetch = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return calls.length === 1 ? Response.json({ error: {} }, { status: 400 }) : Response.json(OK.chat_completions);
  };
  assert.equal((await probe(syntheticProvider("chat_completions"), "m1", { fetch, disableThinking: true })).ok, true);
  const { max_tokens, ...withoutToken } = chatProbeBody;
  assert.deepEqual(calls, [
    { ...chatProbeBody, thinking: { type: "disabled" } },
    { ...withoutToken, max_completion_tokens: max_tokens, thinking: { type: "disabled" } },
  ]);
});

for (const type of ["responses", "anthropic"]) {
  test(`disableThinking leaves ${type} probe bodies unchanged`, async () => {
    const calls = [];
    const fetch = async (_url, init) => { calls.push(JSON.parse(init.body)); return Response.json(OK[type]); };
    for (const opts of [{}, { disableThinking: true }]) await probe(syntheticProvider(type), "m1", { ...opts, fetch });
    const expected = type === "responses"
      ? { model: "m1", input: chatProbeBody.messages, max_output_tokens: 16 }
      : { ...chatProbeBody, max_tokens: 8 };
    assert.deepEqual(calls, [expected, expected]);
  });
}

for (const type of ["chat_completions", "responses", "anthropic"]) {
  test(`disableThinking leaves ${type} model GET unchanged`, async () => {
    const calls = [];
    const fetch = async (url, init) => { calls.push({ url, method: init.method, body: init.body, headers: init.headers }); return Response.json({ data: [{ id: "m1" }] }); };
    for (const opts of [{}, { disableThinking: true }]) {
      assert.deepEqual(await listModels(syntheticProvider(type), { ...opts, fetch }), ["m1"]);
    }
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].body, undefined);
    assert.deepEqual(calls[0], calls[1]);
  });
}

for (const content of ["", null]) {
  test(`strictShape still accepts reasoning-only Chat message (content=${JSON.stringify(content)})`, async () => {
    let calls = 0;
    const fetch = async (_url, init) => {
      calls++;
      assert.deepEqual(JSON.parse(init.body), chatProbeBody);
      return Response.json({ choices: [{ message: { role: "assistant", content, reasoning_content: "synthetic reasoning" }, finish_reason: "length" }] });
    };
    assert.equal((await probe(syntheticProvider("chat_completions"), "m1", { fetch, strictShape: true })).ok, true);
    assert.equal(calls, 1, "reasoning-only success must not trigger retry or wait for visible text");
  });
}

test("retryChat400=false disables only the legacy Chat retry", async () => {
  const srv = await fakeServer((req, b, res) => json(res, { error: { message: "do-not-echo" } }, 400));
  try {
    await assert.rejects(probe(provider("chat_completions", srv.url + "/v1"), "m", { retryChat400: false }), (e) => e.code === "bad_request");
    assert.equal(srv.hits.length, 1);
    assert.equal((await probe(provider("responses", srv.url + "/v1"), "m", { retryChat400: false }).catch(e => e.code)), "bad_request");
  } finally { await srv.close(); }
});

test("strictShape rejects empty or incomplete protocol shapes while the default stays compatible", async () => {
  const weak = {
    chat_completions: { choices: [{}] },
    responses: { output: [] },
    anthropic: { content: [] },
  };
  for (const type of Object.keys(weak)) {
    const srv = await fakeServer((req, b, res) => json(res, weak[type]));
    try {
      const base = type === "anthropic" ? srv.url : srv.url + "/v1";
      assert.equal((await probe(provider(type, base), "m1")).ok, true);
      await assert.rejects(probe(provider(type, base), "m1", { strictShape: true }), (e) => e.code === "unexpected_shape");
    } finally { await srv.close(); }
  }
});

test("classifyErrors maps only bounded explicit machine codes and keeps unknown status codes", async () => {
  for (const [status, code] of [[400, "model_unavailable"], [403, "forbidden"], [422, "protocol_mismatch"]]) {
    const srv = await fakeServer((req, b, res) => json(res, { error: { code, message: "upstream-secret-do-not-echo" } }, status));
    try {
      await assert.rejects(probe(provider("chat_completions", srv.url + "/v1"), "m", { classifyErrors: true, retryChat400: false }), (e) => {
        assert.equal(e.code, code); assert.equal(e.statusCode, status); assert.ok(!e.message.includes("upstream-secret-do-not-echo")); return true;
      });
    } finally { await srv.close(); }
  }
  for (const [status, expected] of [[400, "bad_request"], [404, "not_found"]]) {
    const srv = await fakeServer((req, b, res) => json(res, { error: { code: "unknown_machine_code", message: "upstream-secret-do-not-echo" } }, status));
    try {
      await assert.rejects(probe(provider("responses", srv.url + "/v1"), "m", { classifyErrors: true }), (e) => {
        assert.equal(e.code, expected); assert.ok(!e.message.includes("upstream-secret-do-not-echo")); return true;
      });
    } finally { await srv.close(); }
  }
  const oversized = await fakeServer((req, b, res) => json(res, { code: "model_unavailable", message: "x".repeat(20 * 1024) }, 400));
  try {
    await assert.rejects(probe(provider("chat_completions", oversized.url + "/v1"), "m", { classifyErrors: true, retryChat400: false }), (e) => e.code === "bad_request");
  } finally { await oversized.close(); }
});

test("CheckOptions.signal covers request, body read, and non-blocking cancellation", async () => {
  const requestAbort = new AbortController(); let requestStarted = false; let requestWasAborted = false;
  const requestFetch = async (url, init) => {
    requestStarted = true;
    return new Promise((resolve, reject) => init.signal.addEventListener("abort", () => { requestWasAborted = true; reject(new DOMException("Aborted", "AbortError")); }, { once: true }));
  };
  const requestPending = probe(provider("chat_completions", "https://request.example.com/v1"), "m", { fetch: requestFetch, signal: requestAbort.signal, timeoutMs: 1000 });
  while (!requestStarted) await new Promise(r => setImmediate(r));
  requestAbort.abort();
  await assert.rejects(requestPending, e => e.code === "timeout"); assert.equal(requestWasAborted, true);

  const bodyAbort = new AbortController(); let bodyCancelled = false;
  const bodyFetch = async () => new Response(new ReadableStream({ cancel() { bodyCancelled = true; } }), { headers: { "content-type": "application/json" } });
  const bodyPending = probe(provider("responses", "https://body.example.com/v1"), "m", { fetch: bodyFetch, signal: bodyAbort.signal, timeoutMs: 1000 });
  await new Promise(r => setImmediate(r)); bodyAbort.abort();
  await assert.rejects(bodyPending, e => e.code === "timeout"); assert.equal(bodyCancelled, true);

  let cancelCalled = false;
  const hangingCancel = async () => new Response(new ReadableStream({ cancel() { cancelCalled = true; return new Promise(() => {}); } }), { status: 401 });
  const started = Date.now();
  const result = await Promise.race([
    probe(provider("responses", "https://cancel.example.com/v1"), "m", { fetch: hangingCancel }).catch(e => e),
    new Promise(resolve => setTimeout(() => resolve(null), 100)),
  ]);
  assert.ok(result instanceof ConnectionCheckError); assert.equal(result.code, "invalid_key"); assert.equal(cancelCalled, true); assert.ok(Date.now() - started < 100);
});

test("CheckOptions body budget rejects oversized probe data without buffering it", async () => {
  let cancelled = false;
  const fetch = async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(33 * 1024)); }, cancel() { cancelled = true; } }), { headers: { "content-type": "application/json" } });
  await assert.rejects(probe(provider("chat_completions", "https://budget.example.com/v1"), "m", { fetch, retryChat400: false }), e => e.code === "too_large");
  assert.equal(cancelled, true);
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
