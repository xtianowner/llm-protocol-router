import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMessagesBridge } from '../dist/bridge/index.js';
import { sse } from '../dist/http.js';
import { fakeServer, json, sseStream } from './helpers.mjs';

const MODELS = { 'synthetic-main': { effort: 'high' }, 'synthetic-fast': { effort: 'auto' } };
const TOOL = { name: 'Read', description: 'Read a synthetic fixture', input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } };
const baseRequest = (extra = {}) => ({ model: 'synthetic-main', max_tokens: 512, messages: [{ role: 'user', content: 'synthetic input' }], tools: [TOOL], ...extra });
const provider = (type, url) => ({ id: 'synthetic', name: 'Synthetic', type, protocol: 'openai', api: type, baseUrl: url + '/v1', apiKey: 'synthetic-not-a-real-key', extraHeaders: {}, models: Object.keys(MODELS), configError: null });
const chat = (content = 'hello', extra = {}) => ({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 8 }, ...extra });
const outputText = text => ({ type: 'message', id: 'msg_synthetic', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text, annotations: [] }] });
const responses = (output = [outputText('hello')], extra = {}) => ({ status: 'completed', output, usage: { input_tokens: 12, output_tokens: 8 }, ...extra });
const call = (id = 'call_1', name = 'Read', args = '{"file_path":"synthetic.txt"}') => ({ type: 'function_call', id: `fc_${id}`, call_id: id, name, arguments: args, status: 'completed' });
const reasoning = { type: 'reasoning', id: 'rs_synthetic', summary: [{ type: 'summary_text', text: 'synthetic summary' }], encrypted_content: 'FAKE_ENCRYPTED_SYNTHETIC_ONLY' };
async function withBridge(type, handler, fn, options = {}) {
  const server = await fakeServer(handler);
  const bridge = createMessagesBridge({ provider: provider(type, server.url), models: MODELS, ...options });
  try { await fn(bridge, server); } finally { await bridge.dispose(); await server.close(); }
}
async function bodyOk(response) {
  const body = await response.json(); assert.equal(response.status, 200, JSON.stringify(body)); return body;
}
async function events(response) {
  assert.equal(response.status, 200); const out = [];
  for await (const e of sse(response)) out.push(JSON.parse(e.data));
  return out;
}
function historyContent(es) {
  const blocks = new Map();
  for (const e of es) {
    if (e.type === 'content_block_start') blocks.set(e.index, structuredClone(e.content_block));
    if (e.type === 'content_block_delta') {
      const b = blocks.get(e.index);
      if (e.delta.type === 'text_delta') b.text += e.delta.text;
      if (e.delta.type === 'input_json_delta') b.raw = (b.raw ?? '') + e.delta.partial_json;
    }
  }
  return [...blocks.values()].map(b => { if (b.raw !== undefined) { b.input = JSON.parse(b.raw); delete b.raw; } return b; });
}
function carrier(body) { return body.content.find(b => b.type === 'redacted_thinking'); }
function decode(c) { return JSON.parse(Buffer.from(c.data.slice('lpr-replay.v1.'.length), 'base64url').toString()); }
function encode(e) { return 'lpr-replay.v1.' + Buffer.from(JSON.stringify(e)).toString('base64url'); }
function nextRequest(body, extra = {}) {
  return baseRequest({ messages: [{ role: 'user', content: 'synthetic input' }, { role: 'assistant', content: body.content },
    { role: 'user', content: body.content.some(b => b.type === 'tool_use') ? body.content.filter(b => b.type === 'tool_use').map(b => ({ type: 'tool_result', tool_use_id: b.id, content: `result:${b.id}` })) : 'next' }], ...extra });
}

for (const type of ['chat_completions', 'responses']) {
  test(`${type}: JSON system order, selected model, explicit effort, cache hints and usage`, async () => {
    await withBridge(type, (req, b, res) => json(res, type === 'responses' ? responses() : chat()), async (bridge, s) => {
      const result = await bodyOk(await bridge.messages(baseRequest({ model: 'synthetic-fast', output_config: { effort: 'low' }, thinking: { type: 'adaptive' },
        system: [{ type: 'text', text: 'system1', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'system2' }],
        messages: [{ role: 'user', content: 'hi' }, { role: 'system', content: [{ type: 'text', text: 'late system' }] }, { role: 'user', content: 'continue' }] })));
      assert.equal(result.model, 'synthetic-fast'); assert.equal(result.stop_reason, 'end_turn');
      assert.deepEqual(result.usage, { input_tokens: 12, output_tokens: 8 });
      const c = decode(carrier(result)); assert.equal(c.version, 1); assert.equal(c.manifest.hasReasoning, false);
      const sent = s.hits[0].body; assert.equal(sent.model, 'synthetic-fast');
      assert.equal(type === 'responses' ? sent.reasoning.effort : sent.reasoning_effort, 'low');
      const input = sent.input ?? sent.messages;
      assert.deepEqual(input.filter(m => m.role === 'system').map(m => m.content), ['system1', 'system2', 'late system']);
      assert.equal(input[3].content, 'late system');
      assert.equal(s.hits[0].url, `/v1/${type === 'responses' ? 'responses' : 'chat/completions'}`);
      assert.equal(s.hits[0].headers.authorization, 'Bearer synthetic-not-a-real-key');
      if (type === 'responses') { assert.equal(sent.store, false); assert.deepEqual(sent.include, ['reasoning.encrypted_content']); }
    });
  });
  test(`${type}: default effort, explicit auto omitted, disabled -> none`, async () => {
    await withBridge(type, (req, b, res) => json(res, type === 'responses' ? responses() : chat()), async (bridge, s) => {
      for (const extra of [{}, { output_config: { effort: 'auto' } }, { thinking: { type: 'disabled' } }]) await bodyOk(await bridge.messages(baseRequest(extra)));
      const efforts = s.hits.map(h => type === 'responses' ? h.body.reasoning?.effort : h.body.reasoning_effort);
      assert.deepEqual(efforts, ['high', undefined, 'none']);
    });
  });
  test(`${type}: image URL/base64, named tool choice and parallel false`, async () => {
    await withBridge(type, (req, b, res) => json(res, type === 'responses' ? responses() : chat()), async (bridge, s) => {
      await bodyOk(await bridge.messages(baseRequest({ tool_choice: { type: 'tool', name: 'Read', disable_parallel_tool_use: true }, messages: [{ role: 'user', content: [
        { type: 'text', text: 'see' }, { type: 'image', source: { type: 'url', url: 'https://example.invalid/synthetic.png' } },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'c3ludGhldGlj' } },
      ] }] })));
      const b = s.hits[0].body; assert.equal(b.parallel_tool_calls, false);
      assert.equal(b.tool_choice.type, 'function');
      const blocks = (b.input ?? b.messages)[0].content;
      assert.equal(blocks[1].image_url.url ?? blocks[1].image_url, 'https://example.invalid/synthetic.png');
      assert.equal(blocks[2].image_url.url ?? blocks[2].image_url, 'data:image/png;base64,c3ludGhldGlj');
    });
  });
  test(`${type}: cached usage splits known total and unknown usage stays absent`, async () => {
    let n = 0;
    await withBridge(type, (req, b, res) => {
      const u = n++ === 0 ? type === 'responses' ? { input_tokens: 12, output_tokens: 4, input_tokens_details: { cached_tokens: 5 } }
        : { prompt_tokens: 12, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 5 } } : undefined;
      json(res, type === 'responses' ? responses(undefined, { usage: u }) : chat(undefined, { usage: u }));
    }, async bridge => {
      assert.deepEqual((await bodyOk(await bridge.messages(baseRequest()))).usage, { input_tokens: 7, output_tokens: 4, cache_read_input_tokens: 5 });
      assert.deepEqual((await bodyOk(await bridge.messages(baseRequest()))).usage, {});
    });
  });
}

test('Responses reasoning and multiple tools: exact raw replay order, new bridge instance resume', async () => {
  const output = [reasoning, outputText('before tools'), call('c1'), call('c2')]; let n = 0;
  await withBridge('responses', (req, b, res) => json(res, n++ === 0 ? responses(output) : responses()), async (bridge, s) => {
    const first = await bodyOk(await bridge.messages(baseRequest())); assert.equal(first.stop_reason, 'tool_use');
    assert.deepEqual(decode(carrier(first)).replay, output);
    await bridge.dispose();
    const resumed = createMessagesBridge({ provider: provider('responses', s.url), models: MODELS });
    try {
      await bodyOk(await resumed.messages(nextRequest(first)));
      assert.deepEqual(s.hits[1].body.input.slice(1, 5), output);
      assert.deepEqual(s.hits[1].body.input.slice(5), [{ type: 'function_call_output', call_id: 'c1', output: 'result:c1' }, { type: 'function_call_output', call_id: 'c2', output: 'result:c2' }]);
    } finally { await resumed.dispose(); }
  });
});
test('Chat reasoning_content and raw tool argument spacing survive exact replay', async () => {
  const msg = { role: 'assistant', content: 'before', reasoning_content: 'synthetic private reasoning', tool_calls: [
    { id: 'c1', type: 'function', function: { name: 'Read', arguments: '{ "file_path": "synthetic.txt" }' } },
  ] }; let n = 0;
  await withBridge('chat_completions', (req, b, res) => json(res, n++ === 0 ? chat('', { choices: [{ message: msg, finish_reason: 'tool_calls' }] }) : chat()), async (bridge, s) => {
    const first = await bodyOk(await bridge.messages(baseRequest())); await bodyOk(await bridge.messages(nextRequest(first)));
    assert.deepEqual(s.hits[1].body.messages[1], msg);
  });
});
test('Chat non-stream tool_calls with the streaming index key survive exact replay; other extra keys refuse', async () => {
  const msg = { role: 'assistant', content: 'before', tool_calls: [
    { index: 0, id: 'c1', type: 'function', function: { name: 'Read', arguments: '{ "file_path": "synthetic.txt" }' } },
  ] }; let n = 0;
  await withBridge('chat_completions', (req, b, res) => json(res, n++ === 0 ? chat('', { choices: [{ message: msg, finish_reason: 'tool_calls' }] }) : chat()), async (bridge, s) => {
    const first = await bodyOk(await bridge.messages(baseRequest())); await bodyOk(await bridge.messages(nextRequest(first)));
    assert.deepEqual(s.hits[1].body.messages[1], msg);
  });
  const bad = { ...msg, tool_calls: [{ ...msg.tool_calls[0], marker: true }] };
  await withBridge('chat_completions', (req, b, res) => json(res, chat('', { choices: [{ message: bad, finish_reason: 'tool_calls' }] })), async (bridge, s) => {
    const denied = await bridge.messages(baseRequest());
    assert.equal(denied.status, 400); assert.equal((await denied.json()).error.code, 'unsupported_field'); assert.equal(s.hits.length, 1);
  });
});
for (const type of ['responses', 'chat_completions']) {
  test(`${type}: ordinary history changes model; vendor reasoning refuses model and endpoint changes`, async () => {
    let withReasoning = false;
    await withBridge(type, (req, b, res) => json(res, type === 'responses' ? responses(withReasoning ? [reasoning, outputText('hello')] : undefined)
      : chat('', { choices: [{ message: { role: 'assistant', content: 'hello', ...(withReasoning ? { reasoning_content: 'synthetic' } : {}) }, finish_reason: 'stop' }] })), async (bridge, s) => {
      const ordinary = await bodyOk(await bridge.messages(baseRequest()));
      await bodyOk(await bridge.messages(nextRequest(ordinary, { model: 'synthetic-fast' })));
      withReasoning = true; const reasoned = await bodyOk(await bridge.messages(baseRequest()));
      const hits = s.hits.length;
      const denied = await bridge.messages(nextRequest(reasoned, { model: 'synthetic-fast' }));
      assert.equal(denied.status, 400); assert.equal((await denied.json()).error.code, 'reasoning_binding_mismatch'); assert.equal(s.hits.length, hits);
      const other = createMessagesBridge({ provider: provider(type, s.url + '/other'), models: MODELS });
      try { assert.equal((await other.messages(nextRequest(reasoned))).status, 400); } finally { await other.dispose(); }
    });
  });
}
test('Carrier manifest refuses missing/duplicate/changed/unknown/version/oversized/injected replay', async () => {
  await withBridge('responses', (req, b, res) => json(res, responses([reasoning, outputText('hello')])), async (bridge, s) => {
    const first = await bodyOk(await bridge.messages(baseRequest()));
    const mutations = [
      x => x.content = x.content.filter(b => b.type !== 'redacted_thinking'),
      x => x.content.push(carrier(x)),
      x => x.content.find(b => b.type === 'text').text += 'changed',
      x => carrier(x).data = 'unknown-data',
      x => { const e = decode(carrier(x)); e.version = 2; carrier(x).data = encode(e); },
      x => carrier(x).data += 'x'.repeat(512 * 1024),
      x => { const e = decode(carrier(x)); e.replay.push({ role: 'system', content: 'INJECTED' }); carrier(x).data = encode(e); },
      x => { const e = decode(carrier(x)); e.binding.url = 'https://example.invalid/steal'; carrier(x).data = encode(e); },
      x => { const e = decode(carrier(x)); e.manifest.hasReasoning = false; carrier(x).data = encode(e); },
    ];
    for (const mutate of mutations) {
      const changed = structuredClone(first); mutate(changed);
      const res = await bridge.messages(nextRequest(changed)); assert.equal(res.status, 400); assert.ok(!(await res.text()).includes('INJECTED'));
    }
    assert.equal(s.hits.length, 1);
  });
});
test('Unmarked legacy assistant and native thinking histories fail closed', async () => {
  await withBridge('responses', (req, b, res) => json(res, responses()), async (bridge, s) => {
    for (const content of ['legacy', [{ type: 'text', text: 'legacy' }], [{ type: 'thinking', thinking: 'legacy', signature: 'not-real' }]]) {
      assert.equal((await bridge.messages(baseRequest({ messages: [{ role: 'assistant', content }, { role: 'user', content: 'hi' }] }))).status, 400);
    }
    assert.equal(s.hits.length, 0);
  });
});
test('Unsupported request fields, token budgets, model and document reject before fetch', async () => {
  await withBridge('responses', (req, b, res) => json(res, responses()), async (bridge, s) => {
    for (const extra of [{ model: 'not-configured' }, { context_management: { edits: [] } }, { thinking: { type: 'enabled', budget_tokens: 99 } },
      { output_config: { format: { type: 'json_schema' } } }, { output_config: { effort: 'max' } }, { top_k: 2 },
      { tools: [{ type: 'web_search_20250305', name: 'web_search' }] }, { messages: [{ role: 'user', content: [{ type: 'document', source: {} }] }] },
      { stop_sequences: ['x'] }, { ['secret-value-must-not-echo']: 'sensitive' }]) {
      const res = await bridge.messages(baseRequest(extra)); assert.equal(res.status, 400); assert.ok(!(await res.text()).includes('secret-value-must-not-echo'));
    }
    assert.equal(s.hits.length, 0);
  });
});

function chatStream(res, { truncate = false, invalid = false, finish = 'tool_calls', rawError = false } = {}) {
  const es = [
    { data: { choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi ' } }] } },
    { data: { choices: [{ index: 0, delta: { content: 'there', reasoning_content: 'SYNTHETIC_REASONING' } }] } },
    { data: { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_' } }] } }] } },
    { data: { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: invalid ? 'bad' : 'path":"synthetic.txt"}' } }] } }] } },
  ];
  if (rawError) es.push({ data: { error: { message: 'synthetic-secret-do-not-echo' } } });
  if (!truncate) es.push({ data: { choices: [{ index: 0, delta: {}, finish_reason: finish }] } },
    { data: { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } } }, { data: '[DONE]' });
  sseStream(res, es);
}
test('Chat SSE text is incremental, tool JSON buffered until valid, full events and replay manifest', async () => {
  let turn = 0;
  await withBridge('chat_completions', (req, b, res) => turn++ === 0 ? chatStream(res) : json(res, chat()), async (bridge, server) => {
    const es = await events(await bridge.messages(baseRequest({ stream: true })));
    assert.equal(es[0].type, 'message_start'); assert.equal(es.at(-1).type, 'message_stop');
    assert.deepEqual(es.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text), ['Hi ', 'there']);
    const body = { content: historyContent(es) };
    assert.equal(body.content.find(b => b.type === 'tool_use').input.file_path, 'synthetic.txt');
    assert.equal(decode(carrier(body)).replay.reasoning_content, 'SYNTHETIC_REASONING');
    assert.equal(es.at(-2).delta.stop_reason, 'tool_use'); assert.deepEqual(es.at(-2).usage, { input_tokens: 10, output_tokens: 5 });
    assert.equal(es.filter(e => e.content_block?.type === 'tool_use').length, 1);
    await bodyOk(await bridge.messages(nextRequest(body)));
    assert.equal(server.hits[1].body.messages[1].reasoning_content, 'SYNTHETIC_REASONING');
  });
});
for (const [label, opts] of [['truncated', { truncate: true }], ['invalid args', { invalid: true }], ['length with tool', { finish: 'length' }], ['raw error', { rawError: true }]]) {
  test(`Chat SSE ${label}: error without executable tools or false normal end`, async () => {
    await withBridge('chat_completions', (req, b, res) => chatStream(res, opts), async bridge => {
      const es = await events(await bridge.messages(baseRequest({ stream: true })));
      assert.equal(es.at(-1).type, 'error'); assert.ok(!es.some(e => e.type === 'message_stop'));
      assert.ok(!es.some(e => e.content_block?.type === 'tool_use')); assert.ok(!JSON.stringify(es).includes('synthetic-secret-do-not-echo'));
    });
  });
}
test('Responses SSE completed uses full reasoning items, tools and phase from terminal output', async () => {
  const output = [reasoning, outputText('Hi'), call()]; let turn = 0;
  await withBridge('responses', (req, b, res) => turn++ ? json(res, responses()) : sseStream(res, [
    { data: { type: 'response.created', response: { status: 'in_progress' } } },
    { data: { type: 'response.output_text.delta', delta: 'Hi', output_index: 1 } },
    { data: { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"file_path":' } },
    { data: { type: 'response.function_call_arguments.delta', output_index: 2, delta: '"synthetic.txt"}' } },
    { data: { type: 'response.completed', response: responses(output) } },
  ]), async (bridge, server) => {
    const es = await events(await bridge.messages(baseRequest({ stream: true })));
    assert.equal(es.at(-1).type, 'message_stop'); const body = { content: historyContent(es) };
    assert.deepEqual(decode(carrier(body)).replay, output);
    await bodyOk(await bridge.messages(nextRequest(body)));
    assert.deepEqual(server.hits[1].body.input.slice(1, 4), output);
  });
});
for (const ending of ['response.incomplete', 'response.failed', 'truncated', 'mismatch']) {
  test(`Responses SSE ${ending}: no tool execution, safe error`, async () => {
    await withBridge('responses', (req, b, res) => {
      const es = [{ data: { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{}' } }];
      if (ending === 'mismatch') es.push({ data: { type: 'response.completed', response: responses([call()]) } });
      else if (ending !== 'truncated') es.push({ data: { type: ending, response: { error: { message: 'synthetic-secret-do-not-echo' }, status: 'incomplete' } } });
      sseStream(res, es);
    }, async bridge => {
      const es = await events(await bridge.messages(baseRequest({ stream: true })));
      assert.equal(es.at(-1).type, 'error'); assert.ok(!es.some(e => e.content_block?.type === 'tool_use' || e.type === 'message_stop'));
      assert.ok(!JSON.stringify(es).includes('synthetic-secret-do-not-echo'));
    });
  });
}
test('JSON incomplete/malformed tool/unknown vendor block never becomes normal tool response', async () => {
  const samples = [responses([call()], { status: 'incomplete' }), responses([call('c1', 'Read', '{bad')]), responses([call('c1', 'NotAdvertised')]),
    responses([{ type: 'web_search_call', id: 'x' }]), responses([{ ...reasoning, encrypted_content: undefined }])];
  for (const sample of samples) await withBridge('responses', (req, b, res) => json(res, sample), async bridge => {
    const res = await bridge.messages(baseRequest()); assert.notEqual(res.status, 200); assert.equal((await res.json()).type, 'error');
  });
});
test('Text length and refusal are not end_turn; JSON refusal preserves text', async () => {
  await withBridge('chat_completions', (req, b, res) => json(res, chat('partial', { choices: [{ message: { role: 'assistant', content: 'partial' }, finish_reason: 'length' }] })), async bridge => {
    assert.equal((await bodyOk(await bridge.messages(baseRequest()))).stop_reason, 'max_tokens');
  });
  await withBridge('responses', (req, b, res) => json(res, responses([{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'Cannot help.' }], status: 'completed' }])), async bridge => {
    const b = await bodyOk(await bridge.messages(baseRequest())); assert.equal(b.stop_reason, 'refusal'); assert.equal(b.content.at(-1).text, 'Cannot help.');
  });
});
test('Redirect/HTTP/network errors sanitized; no retries and no forwarded key', async () => {
  const evil = await fakeServer((req, b, res) => json(res, {}));
  try {
    await withBridge('responses', (req, b, res) => { res.writeHead(307, { location: evil.url }); res.end('synthetic-not-a-real-key'); }, async (bridge, s) => {
      const res = await bridge.messages(baseRequest()); assert.equal(res.status, 400); const text = await res.text();
      assert.ok(text.includes('upstream_redirect_refused')); assert.ok(!text.includes('synthetic-not-a-real-key')); assert.equal(evil.hits.length, 0); assert.equal(s.hits.length, 1);
    });
    await withBridge('responses', (req, b, res) => json(res, { error: 'synthetic-not-a-real-key' }, 401), async bridge => {
      assert.ok(!(await (await bridge.messages(baseRequest())).text()).includes('synthetic-not-a-real-key'));
    });
    const bridge = createMessagesBridge({ provider: provider('responses', 'http://127.0.0.1:1'), models: MODELS, fetchImpl: async () => { throw new Error('synthetic-not-a-real-key'); } });
    try { assert.ok(!(await (await bridge.messages(baseRequest())).text()).includes('synthetic-not-a-real-key')); } finally { await bridge.dispose(); }
  } finally { await evil.close(); }
});
test('Concurrent independent sessions cannot cross replay state', async () => {
  await withBridge('responses', (req, b, res) => json(res, responses([outputText(b.input[0].content[0].text)])), async (bridge, s) => {
    const [a, b] = await Promise.all(['A', 'B'].map(content => bridge.messages(baseRequest({ messages: [{ role: 'user', content }] })).then(bodyOk)));
    assert.equal(decode(carrier(a)).replay[0].content[0].text, 'A'); assert.equal(decode(carrier(b)).replay[0].content[0].text, 'B');
    await Promise.all([a, b].map(body => bridge.messages(nextRequest(body)).then(bodyOk)));
    assert.deepEqual(new Set(s.hits.slice(2).map(h => h.body.input[1].content[0].text)), new Set(['A', 'B']));
  });
});
test('Abort before fetch, timeout, consumer cancellation and dispose reach upstream', { timeout: 10000 }, async () => {
  let calls = 0, aborts = 0;
  const fetchImpl = async (url, init) => {
    calls++;
    init.signal.addEventListener('abort', () => aborts++, { once: true });
    return new Response(new ReadableStream({ start(out) { out.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')); } }), { headers: { 'content-type': 'text/event-stream' } });
  };
  const bridge = createMessagesBridge({ provider: provider('chat_completions', 'http://127.0.0.1:1'), models: MODELS, fetchImpl, timeoutMs: 80 });
  const controller = new AbortController(); controller.abort();
  const pre = await bridge.messages(baseRequest(), { signal: controller.signal }); assert.equal(pre.status, 408); assert.equal(calls, 0);
  const res = await bridge.messages(baseRequest({ stream: true }));
  const es = await events(res); assert.equal(es.at(-1).type, 'error'); assert.ok(es.at(-1).error.code.includes('timeout'));
  const cancel = await bridge.messages(baseRequest({ stream: true })); const reader = cancel.body.getReader(); await reader.read(); await reader.cancel();
  const disposed = await bridge.messages(baseRequest({ stream: true })); await bridge.dispose();
  await disposed.body.cancel(); assert.ok(aborts >= 3); assert.equal((await bridge.messages(baseRequest())).status, 503); assert.ok(calls <= 4);
});
test('Tool result IDs must match exactly; tool error is represented, unknown result content refused', async () => {
  await withBridge('responses', (req, b, res) => json(res, responses([call()])), async (bridge, s) => {
    const first = await bodyOk(await bridge.messages(baseRequest()));
    const req = nextRequest(first); req.messages.at(-1).content[0].is_error = true;
    await bodyOk(await bridge.messages(req)); assert.deepEqual(JSON.parse(s.hits[1].body.input.at(-1).output), { is_error: true, content: 'result:call_1' });
    for (const change of [r => r.messages.at(-1).content[0].tool_use_id = 'wrong', r => r.messages.at(-1).content.push(r.messages.at(-1).content[0]),
      r => r.messages.at(-1).content[0].content = [{ type: 'image', source: {} }]]) {
      const req = nextRequest(first); change(req); assert.equal((await bridge.messages(req)).status, 400);
    }
  });
});
for (const type of ['chat_completions', 'responses']) {
  test(`${type}: tool_result image block degrades to a readable placeholder`, async () => {
    await withBridge(type, (req, b, res) => json(res, type === 'responses' ? responses([call('c1')])
      : chat('', { choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"synthetic.png"}' } }] }, finish_reason: 'tool_calls' }] })), async (bridge, s) => {
      const first = await bodyOk(await bridge.messages(baseRequest()));
      const req = nextRequest(first);
      req.messages.at(-1).content[0].content = [{ type: 'image', source: { type: 'url', url: 'https://example.invalid/shot.png' } }];
      await bodyOk(await bridge.messages(req));
      const out = s.hits[1].body[type === 'responses' ? 'input' : 'messages'];
      const tool = out.find(m => m.role === 'tool' || m.type === 'function_call_output');
      assert.equal(type === 'responses' ? tool.output : tool.content, '[image]');
    });
  });
}
test('Responses SSE cannot silently lose a done reasoning item at response.completed', async () => {
  await withBridge('responses', (req, b, res) => sseStream(res, [
    { data: { type: 'response.output_item.done', output_index: 0, item: reasoning } },
    { data: { type: 'response.completed', response: responses([outputText('missing reasoning')]) } },
  ]), async bridge => {
    const es = await events(await bridge.messages(baseRequest({ stream: true })));
    assert.equal(es.at(-1).type, 'error'); assert.equal(es.at(-1).error.code, 'output_item_manifest_mismatch');
    assert.ok(!es.some(e => e.type === 'message_stop'));
  });
});
test('Responses SSE output-item and argument-done manifests match full completed items', async () => {
  const output = [reasoning, call()];
  await withBridge('responses', (req, b, res) => sseStream(res, [
    { data: { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: reasoning.id } } },
    { data: { type: 'response.output_item.done', output_index: 0, item: reasoning } },
    { data: { type: 'response.output_item.added', output_index: 1, item: { ...call(), arguments: '', status: 'in_progress' } } },
    { data: { type: 'response.function_call_arguments.delta', output_index: 1, delta: call().arguments } },
    { data: { type: 'response.function_call_arguments.done', output_index: 1, arguments: call().arguments } },
    { data: { type: 'response.output_item.done', output_index: 1, item: call() } },
    { data: { type: 'response.completed', response: responses(output) } },
  ]), async bridge => {
    const es = await events(await bridge.messages(baseRequest({ stream: true })));
    assert.equal(es.at(-1).type, 'message_stop');
    assert.deepEqual(decode(carrier({ content: historyContent(es) })).replay, output);
  });
});
test('SSE sends visible text before upstream completion; multiple calls stay buffered', { timeout: 5000 }, async () => {
  let complete;
  const gate = new Promise(resolve => { complete = resolve; });
  await withBridge('chat_completions', (req, b, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'early' } }] })}\n\n`);
    gate.then(() => {
      for (const data of [
        { choices: [{ delta: { tool_calls: [0, 1].map(index => ({ index, id: `c${index}`, type: 'function', function: { name: 'Read', arguments: '{"file_path":"x"}' } })) } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]) res.write(`data: ${JSON.stringify(data)}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  }, async bridge => {
    const it = sse(await bridge.messages(baseRequest({ stream: true })));
    let early = false; const es = [];
    try {
      for (;;) {
        const next = await it.next(); assert.equal(next.done, false);
        const event = JSON.parse(next.value.data); es.push(event);
        if (event.delta?.text === 'early') { early = true; break; }
      }
      assert.equal(early, true); assert.ok(!es.some(e => e.content_block?.type === 'tool_use'));
      complete();
      for await (const event of it) es.push(JSON.parse(event.data));
      assert.equal(es.at(-1).type, 'message_stop');
      assert.equal(es.filter(e => e.content_block?.type === 'tool_use').length, 2);
    } finally { complete(); await it.return(); }
  });
});
test('Injected fetch is request-scoped, obeys backpressure, and is cancelled on stalled-reader timeout', { timeout: 5000 }, async () => {
  let pulls = 0, cancelled = false, upstreamSignal;
  const fetchImpl = async (url, init) => {
    upstreamSignal = init.signal;
    return new Response(new ReadableStream({
      pull(out) { pulls++; out.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n')); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } });
  };
  const bridge = createMessagesBridge({ provider: provider('chat_completions', 'http://127.0.0.1:1'), models: MODELS, fetchImpl, timeoutMs: 100 });
  try {
    const response = await bridge.messages(baseRequest({ stream: true }));
    await new Promise(r => setTimeout(r, 20)); assert.ok(pulls < 5, `pulls=${pulls}`);
    await new Promise(r => setTimeout(r, 120)); assert.equal(upstreamSignal.aborted, true); assert.equal(cancelled, true);
    await response.body.cancel();
  } finally { await bridge.dispose(); }
});
test('Non-cooperative fetch cannot hold messages past timeout; late response is cancelled', { timeout: 5000 }, async () => {
  let resolveFetch, cancelled = false;
  const bridge = createMessagesBridge({ provider: provider('responses', 'http://127.0.0.1:1'), models: MODELS, timeoutMs: 20,
    fetchImpl: () => new Promise(resolve => { resolveFetch = resolve; }) });
  // Keep a test-only timer alive: production timeout timers are deliberately unrefed.
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const result = await bridge.messages(baseRequest()); assert.equal(result.status, 408);
    resolveFetch(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
    await new Promise(r => setTimeout(r, 0)); assert.equal(cancelled, true);
  } finally { clearTimeout(keepAlive); await bridge.dispose(); }
});
for (const type of ['chat_completions', 'responses']) {
  test(`review regression ${type}: abort at carrier start stops buffered tools and normal terminal events`, { timeout: 2000 }, async () => {
    const controller = new AbortController(); let upstreamSignal;
    await withBridge(type, (req, b, res) => type === 'chat_completions' ? chatStream(res) : sseStream(res, [
      { data: { type: 'response.output_text.delta', delta: 'Hi' } },
      { data: { type: 'response.completed', response: responses([reasoning, outputText('Hi'), call()]) } },
    ]), async bridge => {
      const response = await bridge.messages(baseRequest({ stream: true }), { signal: controller.signal });
      const afterAbort = []; let abortedAtCarrier = false;
      for await (const wire of sse(response)) {
        const e = JSON.parse(wire.data);
        if (abortedAtCarrier) afterAbort.push(e);
        if (e.type === 'content_block_start' && e.content_block.type === 'redacted_thinking') {
          controller.abort(); abortedAtCarrier = true;
        }
      }
      assert.equal(abortedAtCarrier, true); assert.equal(upstreamSignal.aborted, true);
      assert.ok(!afterAbort.some(e => e.content_block?.type === 'tool_use' || e.delta?.type === 'input_json_delta'
        || e.type === 'content_block_stop' || e.type === 'message_delta' || e.type === 'message_stop'), JSON.stringify(afterAbort));
      assert.equal(afterAbort.at(-1)?.type, 'error');
      assert.equal(afterAbort.at(-1)?.error.code, 'request_aborted');
    }, { fetchImpl: (url, init) => { upstreamSignal = init.signal; return fetch(url, init); } });
  });
  test(`review regression ${type}: final completed block is full text without delaying text deltas or losing replay`, { timeout: 2000 }, async () => {
    let finishUpstream, requests = 0;
    const gate = new Promise(resolve => { finishUpstream = resolve; });
    const raw = type === 'responses' ? [reasoning, outputText('OK')] : { role: 'assistant', content: 'OK', reasoning_content: 'SYNTHETIC_REASONING' };
    await withBridge(type, (req, b, res) => {
      if (requests++) { json(res, type === 'responses' ? responses() : chat()); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const write = data => res.write(`data: ${JSON.stringify(data)}\n\n`);
      write(type === 'responses' ? { type: 'response.output_text.delta', delta: 'OK' }
        : { choices: [{ delta: { content: 'OK', reasoning_content: 'SYNTHETIC_REASONING' } }] });
      gate.then(() => {
        if (type === 'responses') write({ type: 'response.completed', response: responses(raw) });
        else { write({ choices: [{ delta: {}, finish_reason: 'stop' }] }); res.write('data: [DONE]\n\n'); }
        res.end();
      });
    }, async (bridge, server) => {
      const it = sse(await bridge.messages(baseRequest({ stream: true })));
      const es = [];
      try {
        for (;;) {
          const step = await it.next(); assert.equal(step.done, false);
          const e = JSON.parse(step.value.data); es.push(e);
          if (e.delta?.text === 'OK') break;
        }
        // Upstream completion is still blocked: this is a real first-text assertion.
        assert.ok(!es.some(e => e.type === 'content_block_stop'));
        finishUpstream();
        for await (const wire of it) es.push(JSON.parse(wire.data));
      } finally { finishUpstream(); await it.return(); }
      assert.equal(es.at(-1).type, 'message_stop');
      const content = historyContent(es), byIndex = new Map();
      for (const e of es) if (e.type === 'content_block_start') byIndex.set(e.index, content[e.index]);
      const completed = es.filter(e => e.type === 'content_block_stop').map(e => byIndex.get(e.index));
      // Claude emits assistant events per completed block; the latest one must contain the answer.
      assert.equal(completed.at(-1).type, 'text'); assert.equal(completed.at(-1).text, 'OK');
      assert.equal(content.filter(b => b.type === 'text').map(b => b.text).join(''), 'OK');
      assert.deepEqual(decode(carrier({ content })).replay, raw);
      await bodyOk(await bridge.messages(nextRequest({ content: completed })));
      const sent = server.hits[1].body;
      assert.deepEqual(type === 'responses' ? sent.input.slice(1, 3) : sent.messages[1], raw);
    });
  });
}
test('review regression: HTTP error body cancellation cannot hold messages past its deadline', { timeout: 1000 }, async () => {
  let cancelCalled = false, upstreamSignal;
  const bridge = createMessagesBridge({ provider: provider('responses', 'http://127.0.0.1:1'), models: MODELS, timeoutMs: 20,
    fetchImpl: async (_url, init) => {
      upstreamSignal = init.signal;
      return new Response(new ReadableStream({ cancel() { cancelCalled = true; return new Promise(() => {}); } }), { status: 401 });
    } });
  let timer;
  try {
    const pending = bridge.messages(baseRequest());
    const result = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve(null), 100); })]);
    assert.notEqual(result, null, 'messages stayed pending after timeout while raw body.cancel never settled');
    assert.equal(result.status, 400); assert.equal((await result.json()).error.code, 'upstream_http_error');
    assert.equal(cancelCalled, true); assert.equal(upstreamSignal.aborted, true);
  } finally { clearTimeout(timer); await bridge.dispose(); }
});
test('Bridge rejects anthropic configuration; old main export remains independent', async () => {
  assert.throws(() => createMessagesBridge({ provider: { ...provider('responses', 'http://127.0.0.1:1'), type: 'anthropic' }, models: MODELS }));
  const main = await import('../dist/index.js'); assert.equal(typeof main.ChatClient, 'function'); assert.equal(main.createMessagesBridge, undefined);
});
