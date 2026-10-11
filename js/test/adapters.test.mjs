import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatClient, ProviderError } from "../dist/index.js";
import { fakeServer, json, project, sseStream, yamlFor } from "./helpers.mjs";

process.env.LPR_TEST_KEY = "sk-test-secret";
const tool = { name: "get_weather", description: "weather", parameters: { type: "object", properties: { city: { type: "string" } } } };
const history = [
  { role: "system", content: "sys" },
  { role: "user", content: "weather?" },
  { role: "assistant", toolCalls: [{ id: "c1", name: "get_weather", arguments: { city: "Paris" } }] },
  { role: "tool", toolCallId: "c1", content: "sunny" },
];

async function withServer(type, handler, fn, extra = "") {
  const srv = await fakeServer(handler);
  try {
    const base = type === "anthropic" ? srv.url : srv.url + "/v1";
    await fn(new ChatClient("reasoning", { projectRoot: project(yamlFor(type, base, extra)) }), srv);
  } finally {
    await srv.close();
  }
}

test("chat_completions: chat, tools, JSON mode, 401 error", async () => {
  await withServer("chat_completions", (req, body, res) => {
    if (body.messages.at(-1).content === "boom") return json(res, { error: { message: "bad key" } }, 401);
    json(res, { choices: [{ message: { content: "hi", tool_calls: [{ id: "t1", function: { name: "get_weather", arguments: '{"city":"Rome"}' } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 3, completion_tokens: 4 } });
  }, async (c, srv) => {
    const r = await c.chat(history, { tools: [tool], responseFormat: { type: "json_object" } });
    assert.equal(r.content, "hi");
    assert.deepEqual(r.toolCalls, [{ id: "t1", name: "get_weather", arguments: { city: "Rome" } }]);
    assert.equal(r.finishReason, "tool_use");
    assert.deepEqual(r.usage, { inputTokens: 3, outputTokens: 4 });
    const h = srv.hits[0];
    assert.equal(h.url, "/v1/chat/completions");
    assert.equal(h.headers.authorization, "Bearer sk-test-secret");
    assert.equal(h.body.model, "m1"); assert.equal(h.body.max_tokens, 64);
    assert.deepEqual(h.body.response_format, { type: "json_object" });
    assert.equal(h.body.tools[0].function.name, "get_weather");
    assert.equal(h.body.messages[2].tool_calls[0].function.arguments, '{"city":"Paris"}');
    assert.equal(h.body.messages[2].content, null);
    assert.deepEqual(h.body.messages[3], { role: "tool", tool_call_id: "c1", content: "sunny" });
    await assert.rejects(c.chat([{ role: "user", content: "boom" }]), (e) => e instanceof ProviderError && e.statusCode === 401 && !e.message.includes("sk-test-secret"));
  });
});

test("chat_completions: streaming text, tool-call assembly, usage", async () => {
  await withServer("chat_completions", (req, body, res) => {
    assert.equal(body.stream, true); assert.deepEqual(body.stream_options, { include_usage: true });
    sseStream(res, [
      { data: { choices: [{ delta: { content: "Hel" } }] } },
      { data: { choices: [{ delta: { content: "lo" } }] } },
      { data: { choices: [{ delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "get_weather", arguments: '{"ci' } }] } }] } },
      { data: { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"Rome"}' } }] } }] } },
      { data: { choices: [{ delta: {}, finish_reason: "tool_calls" }] } },
      { data: { choices: [], usage: { prompt_tokens: 5, completion_tokens: 6 } } },
      { data: "[DONE]" },
    ]);
  }, async (c) => {
    let text = "", calls = [], fin = null, usage = null;
    for await (const ch of c.stream(history, { tools: [tool] })) {
      text += ch.deltaText; if (ch.deltaToolCall) calls.push(ch.deltaToolCall);
      if (ch.finishReason) fin = ch.finishReason; if (ch.usage.inputTokens !== undefined) usage = ch.usage;
    }
    assert.equal(text, "Hello"); assert.deepEqual(calls, [{ id: "t1", name: "get_weather", arguments: { city: "Rome" } }]);
    assert.equal(fin, "tool_use"); assert.deepEqual(usage, { inputTokens: 5, outputTokens: 6 });
  });
});

test("responses: chat, tools, JSON mode, max_tokens renamed", async () => {
  await withServer("responses", (req, body, res) => {
    json(res, { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "yo" }] }, { type: "function_call", call_id: "c9", name: "get_weather", arguments: '{"city":"Oslo"}' }], usage: { input_tokens: 7, output_tokens: 8 } });
  }, async (c, srv) => {
    const r = await c.chat(history, { tools: [tool], responseFormat: { type: "json_object" } });
    assert.equal(r.content, "yo"); assert.equal(r.finishReason, "tool_use");
    assert.deepEqual(r.toolCalls, [{ id: "c9", name: "get_weather", arguments: { city: "Oslo" } }]);
    assert.deepEqual(r.usage, { inputTokens: 7, outputTokens: 8 });
    const b = srv.hits[0].body;
    assert.equal(srv.hits[0].url, "/v1/responses");
    assert.equal(b.max_output_tokens, 64); assert.ok(!("max_tokens" in b));
    assert.deepEqual(b.text, { format: { type: "json_object" } });
    assert.deepEqual(b.input[2], { type: "function_call", call_id: "c1", name: "get_weather", arguments: '{"city":"Paris"}' });
    assert.deepEqual(b.input[3], { type: "function_call_output", call_id: "c1", output: "sunny" });
    assert.deepEqual(b.tools[0], { type: "function", name: "get_weather", description: "weather", parameters: tool.parameters });
  });
});

test("responses: streaming text, tool call, completion", async () => {
  await withServer("responses", (req, body, res) => {
    sseStream(res, [
      { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "A" } },
      { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "B" } },
      { event: "response.output_item.done", data: { type: "response.output_item.done", item: { type: "function_call", call_id: "c2", name: "get_weather", arguments: "{}" } } },
      { event: "response.completed", data: { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 2 } } } },
    ]);
  }, async (c) => {
    let text = "", calls = [], fin = null, usage = null;
    for await (const ch of c.stream([{ role: "user", content: "x" }], { tools: [tool] })) {
      text += ch.deltaText; if (ch.deltaToolCall) calls.push(ch.deltaToolCall); if (ch.finishReason) { fin = ch.finishReason; usage = ch.usage; }
    }
    assert.equal(text, "AB"); assert.equal(calls[0].name, "get_weather"); assert.equal(fin, "tool_use"); assert.deepEqual(usage, { inputTokens: 1, outputTokens: 2 });
  });
});

test("anthropic: chat with system split, tool_result merge, JSON mode ignored", async () => {
  await withServer("anthropic", (req, body, res) => {
    json(res, { content: [{ type: "text", text: "hey" }, { type: "tool_use", id: "tu1", name: "get_weather", input: { city: "Oslo" } }], stop_reason: "tool_use", usage: { input_tokens: 2, output_tokens: 3 } });
  }, async (c, srv) => {
    const msgs = [...history, { role: "tool", toolCallId: "c2", content: "rain" }];
    const r = await c.chat(msgs, { tools: [tool], responseFormat: { type: "json_object" } });
    assert.equal(r.content, "hey"); assert.equal(r.finishReason, "tool_use");
    assert.deepEqual(r.toolCalls, [{ id: "tu1", name: "get_weather", arguments: { city: "Oslo" } }]);
    const h = srv.hits[0];
    assert.equal(h.url, "/v1/messages");
    assert.equal(h.headers["x-api-key"], "sk-test-secret"); assert.equal(h.headers["anthropic-version"], "2023-06-01");
    assert.equal(h.body.system, "sys"); assert.ok(!("response_format" in h.body));
    assert.equal(h.body.max_tokens, 64);
    assert.deepEqual(h.body.messages[2], { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "sunny" }, { type: "tool_result", tool_use_id: "c2", content: "rain" }] });
    assert.deepEqual(h.body.tools[0].input_schema, tool.parameters);
  });
});

test("anthropic: default max_tokens when role has none", async () => {
  const srv = await fakeServer((req, b, res) => json(res, { content: [], stop_reason: "end_turn", usage: {} }));
  try {
    const dir = project(`providers:\n  p:\n    type: anthropic\n    base_url: ${srv.url}\n    api_key_env: LPR_TEST_KEY\nroles:\n  fast: { provider: p, model: m }\n`);
    await new ChatClient("fast", { projectRoot: dir }).chat([{ role: "user", content: "x" }]);
    assert.equal(srv.hits[0].body.max_tokens, 1024);
  } finally { await srv.close(); }
});

test("anthropic: streaming text, tool_use assembly, usage, stop reason", async () => {
  await withServer("anthropic", (req, body, res) => {
    sseStream(res, [
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 11, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi " } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "there" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu7", name: "get_weather", input: {} } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"city":' } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"Rome"}' } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);
  }, async (c) => {
    let text = "", calls = [], fin = null, usage = null;
    for await (const ch of c.stream(history, { tools: [tool] })) {
      text += ch.deltaText; if (ch.deltaToolCall) calls.push(ch.deltaToolCall); if (ch.finishReason) { fin = ch.finishReason; usage = ch.usage; }
    }
    assert.equal(text, "Hi there"); assert.deepEqual(calls, [{ id: "tu7", name: "get_weather", arguments: { city: "Rome" } }]);
    assert.equal(fin, "tool_use"); assert.deepEqual(usage, { inputTokens: 11, outputTokens: 20 });
  });
});

test("redirects are not followed (key must not travel)", async () => {
  const evil = await fakeServer((r, b, res) => json(res, {}));
  await withServer("chat_completions", (req, body, res) => { res.writeHead(307, { location: evil.url + "/steal" }); res.end(); }, async (c) => {
    await assert.rejects(c.chat([{ role: "user", content: "x" }]), (e) => e instanceof ProviderError && e.statusCode === 307);
    assert.equal(evil.hits.length, 0);
  });
  await evil.close();
});

test("per-call params override role defaults; timeout aborts", async () => {
  await withServer("chat_completions", (req, body, res) => { if (body.temperature === 9) return; json(res, { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }); }, async (c, srv) => {
    await c.chat([{ role: "user", content: "x" }], { params: { max_tokens: 5, temperature: 0.1 } });
    assert.equal(srv.hits[0].body.max_tokens, 5); assert.equal(srv.hits[0].body.temperature, 0.1);
    await assert.rejects(c.chat([{ role: "user", content: "x" }], { params: { temperature: 9 }, timeoutMs: 100 }), ProviderError);
  });
});
