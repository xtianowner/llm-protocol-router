import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMessagesBridge } from '../dist/bridge/index.js';
import { SessionHistory } from '../dist/bridge/history.js';
import { binding, chatCompletion, encodeCarrier } from '../dist/bridge/replay.js';
import { sse } from '../dist/http.js';

const A = 'synthetic-a', B = 'synthetic-b';
const MODELS = { [A]: {}, [B]: {} };
const TOOLS = [{ name: 'Read', input_schema: { type: 'object' } }];
const user = content => ({ role: 'user', content });
const visible = result => result.content.filter(b => b.type !== 'redacted_thinking');
const assistant = (result, strip = true) => ({ role: 'assistant', content: strip ? visible(result) : result.content });
const carrier = result => result.content.find(b => b.type === 'redacted_thinking');
const decode = result => JSON.parse(Buffer.from(carrier(result).data.slice('lpr-replay.v1.'.length), 'base64url'));
const request = (extra = {}) => ({ model: A, max_tokens: 64, metadata: { user_id: 'synthetic-session' }, tools: TOOLS, messages: [user('question')], ...extra });
function raw(type, text = 'answer', { reasoning = 'synthetic reasoning', tool, args = '{ "path": "synthetic.txt" }' } = {}) {
  if (type === 'chat_completions') return { role: 'assistant', content: text,
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(tool ? { tool_calls: [{ id: tool, type: 'function', function: { name: 'Read', arguments: args } }] } : {}) };
  return [
    ...(reasoning ? [{ type: 'reasoning', id: 'rs_fake', summary: [], encrypted_content: reasoning }] : []),
    { type: 'message', id: 'msg_fake', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] },
    ...(tool ? [{ type: 'function_call', id: `fc_${tool}`, call_id: tool, name: 'Read', arguments: args, status: 'completed' }] : []),
  ];
}
function jsonResult(type, output, stop) {
  return type === 'responses' ? { status: 'completed', output } : { choices: [{ message: output, finish_reason: stop ?? (output.tool_calls ? 'tool_calls' : 'stop') }] };
}
function streamResult(type, output, { truncate = false, error = false } = {}) {
  const events = type === 'responses'
    ? [{ type: 'response.output_text.delta', delta: output.find(v => v.type === 'message').content[0].text },
      ...(!truncate ? [{ type: 'response.completed', response: jsonResult(type, output) }] : [])]
    : [{ choices: [{ delta: output }] }, ...(!truncate ? [{ choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]'] : [])];
  if (error) events.splice(1, events.length, { error: { message: 'synthetic-error-must-not-echo' } });
  return new Response(events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}
function harness(type, opts = {}) {
  const hits = [];
  let next = () => new Response(JSON.stringify(jsonResult(type, raw(type))), { headers: { 'content-type': 'application/json' } });
  const provider = { id: 'fake', name: 'Fake', type, protocol: 'openai', api: type,
    baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'synthetic-only', extraHeaders: {}, models: [A, B], configError: null };
  const options = { provider, models: MODELS, history: { mode: 'session' }, ...opts,
    fetchImpl: async (url, init) => { assert.ok(url.startsWith('http://127.0.0.1:1/')); hits.push(JSON.parse(init.body)); return next(url, init); } };
  return { bridge: createMessagesBridge(options), hits, options,
    respond(output, stop) { next = () => new Response(JSON.stringify(jsonResult(type, output, stop)), { headers: { 'content-type': 'application/json' } }); },
    setFetch(fn) { next = fn; } };
}
async function ok(response) { const b = await response.json(); assert.equal(response.status, 200, JSON.stringify(b)); return b; }
async function denied(h, req, code) {
  const n = h.hits.length, response = await h.bridge.messages(req), body = await response.json();
  assert.equal(response.status, 400, JSON.stringify(body));
  if (code) assert.equal(body.error.code, code);
  assert.equal(h.hits.length, n, 'invalid history must fail before upstream');
  assert.ok(!JSON.stringify(body).includes('synthetic reasoning'));
  return body.error.code;
}
function resultFor(id, content = 'synthetic result') { return user([{ type: 'tool_result', tool_use_id: id, content }]); }
async function readEvents(response) {
  const events = [];
  for await (const wire of sse(response)) events.push(JSON.parse(wire.data));
  return events;
}
function eventBody(events) {
  const blocks = new Map();
  for (const e of events) {
    if (e.type === 'content_block_start') blocks.set(e.index, structuredClone(e.content_block));
    if (e.delta?.type === 'text_delta') blocks.get(e.index).text += e.delta.text;
    if (e.delta?.type === 'input_json_delta') blocks.get(e.index).input = JSON.parse(e.delta.partial_json);
  }
  return { content: [...blocks.values()] };
}

for (const type of ['chat_completions', 'responses']) {
  for (const reasoning of ['', 'synthetic reasoning']) test(`history ${type}: A-B-A-B mixed history, reasoning=${Boolean(reasoning)}`, async t => {
    const h = harness(type); t.after(() => h.bridge.dispose());
    const messages = [user('question')], outputs = [], results = [];
    for (const [i, model] of [A, B, A, B].entries()) {
      const output = raw(type, `answer${i}`, { reasoning }); h.respond(output);
      const result = await ok(await h.bridge.messages(request({ model, messages })));
      const sent = h.hits.at(-1), input = sent.input ?? sent.messages;
      for (const [j, earlier] of outputs.entries()) {
        if (type === 'chat_completions') assert.deepEqual(input.filter(m => m.role === 'assistant')[j], earlier);
        else {
          const start = input.findIndex(m => m.role === 'assistant' && m.content[0].text === `answer${j}`);
          if ([A, B, A, B][j] === model) {
            assert.deepEqual(input.slice(start - (reasoning ? 1 : 0), start + 1), earlier);
          } else {
            assert.deepEqual(input[start], { role: 'assistant', content: [{ type: 'output_text', text: `answer${j}` }] });
            assert.notEqual(input[start - 1]?.type, 'reasoning');
          }
        }
      }
      assert.equal(sent.model, model); assert.equal(decode(result).binding.model, model);
      outputs.push(output); results.push(result);
      messages.push(assistant(result, i !== 1), user(`next${i}`)); // mix missing and intact carriers
    }
    assert.deepEqual(decode(results[0]).replay, outputs[0], 'origin carrier was not rebound');
  });

  test(`history ${type}: strict remains default, session requires recorded completion even with full carrier`, async t => {
    const strict = harness(type, { history: undefined }), h = harness(type);
    t.after(async () => { await strict.bridge.dispose(); await h.bridge.dispose(); });
    const first = await ok(await strict.bridge.messages(request()));
    await denied(strict, request({ messages: [user('question'), assistant(first), user('next')] }), 'replay_carrier_missing_or_duplicate');
    await denied(strict, request({ model: B, messages: [user('question'), assistant(first, false), user('next')] }), 'reasoning_binding_mismatch');
    await denied(h, request({ model: B, messages: [user('question'), assistant(first, false), user('next')] }), 'history_completion_required');
    // Same-model full-carrier resume remains stateless and exact.
    await ok(await h.bridge.messages(request({ messages: [user('question'), assistant(first, false), user('next')] })));
  });

  test(`history ${type}: scope, exact prefix, visible content, branch and auxiliary isolation`, async t => {
    const h = harness(type); t.after(() => h.bridge.dispose());
    const first = await ok(await h.bridge.messages(request()));
    const next = request({ model: B, messages: [user('question'), assistant(first), user('next')] });
    for (const metadata of [undefined, {}, { user_id: '' }, { user_id: 'another-session' }]) await denied(h, { ...next, metadata });
    for (const change of [r => r.messages[0].content = 'different', r => r.messages.unshift(user('extra')),
      r => r.messages[1].content[0].text += '!', r => r.system = 'new system', r => r.messages[0].role = 'system',
      r => r.messages[0].content = [{ type: 'text', text: 'ques' }, { type: 'text', text: 'tion' }]]) {
      const r = structuredClone(next); change(r); await denied(h, r, 'history_not_found');
    }
    // Same visible text from other scopes/branches must not create an ambiguity here.
    h.respond(raw(type, 'answer', { reasoning: 'other raw' }));
    await ok(await h.bridge.messages(request({ metadata: { user_id: 'auxiliary' } })));
    await ok(await h.bridge.messages(request({ messages: [user('side branch')] })));
    await ok(await h.bridge.messages(next));
  });

  // Exercise the CLI's actual wire representation change, not pre-normalized
  // test input. Every field changes independently so one early mismatch cannot
  // hide an untested system or nested tool_result mismatch.
  for (const field of ['system', 'system-message', 'user', 'tool_result']) {
    const setText = (req, value) => {
      if (field === 'system') req.system = value;
      else if (field === 'system-message') req.messages[0].content = value;
      else if (field === 'user') req.messages[1].content = value;
      else req.messages.at(-1).content[0].content = value;
    };
    const prepare = async h => {
      const req = request({ system: 'top system', messages: [{ role: 'system', content: 'inline system' }, user('question')] });
      if (field === 'tool_result') {
        h.respond(raw(type, 'tool', { tool: 'representation_call', args: '{ "content": "opaque tool input", "path": "synthetic.txt" }' }));
        const tool = await ok(await h.bridge.messages(req));
        req.messages.push(assistant(tool), resultFor('representation_call'));
      }
      h.respond(raw(type, 'final'));
      return req;
    };
    for (const direction of ['string-to-single-block', 'single-block-to-string']) {
      test(`history ${type}: ${field} ${direction} recovers across models`, async t => {
        const h = harness(type); t.after(() => h.bridge.dispose());
        const initial = await prepare(h);
        const text = 'same visible text';
        const stringFirst = direction === 'string-to-single-block';
        setText(initial, stringFirst ? text : [{ type: 'text', text, cache_control: { type: 'ephemeral' } }]);
        const first = await ok(await h.bridge.messages(initial));
        const replay = structuredClone(initial);
        setText(replay, stringFirst ? [{ type: 'text', text, cache_control: { type: 'ephemeral', ttl: '1h' } }] : text);
        assert.notDeepEqual(replay, initial, 'the real string/array transform must reach the bridge');
        replay.model = B; replay.messages.push(assistant(first), user('next'));
        const untouched = structuredClone(replay), before = h.hits.length;
        await ok(await h.bridge.messages(replay));
        assert.equal(h.hits.length, before + 1);
        assert.deepEqual(replay, untouched, 'wire input is not rewritten by the test or bridge');
        const input = h.hits.at(-1).input ?? h.hits.at(-1).messages;
        if (field === 'tool_result') {
          const result = input.find(v => v.type === 'function_call_output' || v.role === 'tool');
          assert.equal(result.output ?? result.content, text);
          const call = type === 'responses' ? input.find(v => v.type === 'function_call') : input.find(v => v.tool_calls).tool_calls[0].function;
          assert.deepEqual(JSON.parse(call.arguments), { content: 'opaque tool input', path: 'synthetic.txt' });
        }
      });
    }
    for (const multiFirst of [false, true]) {
      test(`history ${type}: ${field} multi-block boundaries stay distinct, multiFirst=${multiFirst}`, async t => {
        const h = harness(type); t.after(() => h.bridge.dispose());
        const initial = await prepare(h);
        const parts = [{ type: 'text', text: 'left' }, { type: 'text', text: 'right' }];
        setText(initial, multiFirst ? parts : 'leftright');
        const first = await ok(await h.bridge.messages(initial));
        const variants = multiFirst ? ['leftright', [{ type: 'text', text: 'leftright' }], [...parts].reverse()] : [parts];
        for (const value of variants) {
          const replay = structuredClone(initial); setText(replay, value);
          replay.model = B; replay.messages.push(assistant(first), user('next'));
          await denied(h, replay, 'history_not_found');
        }
        // The identical ordered multi-block form (or string) remains usable.
        await ok(await h.bridge.messages({ ...initial, model: B, messages: [...initial.messages, assistant(first), user('next')] }));
      });
    }
  }

  for (const strip of [false, true]) for (const afterTools of [false, true]) {
    test(`history ${type}: completed refusal closes turn, strip=${strip}, afterTools=${afterTools}`, async t => {
      const h = harness(type); t.after(() => h.bridge.dispose());
      const initial = request();
      if (afterTools) {
        h.respond(raw(type, 'tool', { tool: 'refusal_call' }));
        const tool = await ok(await h.bridge.messages(initial));
        initial.messages.push(assistant(tool, strip), resultFor('refusal_call'));
        await denied(h, { ...initial, model: B }, 'history_turn_incomplete');
      }
      const refusal = type === 'chat_completions'
        ? { role: 'assistant', content: null, reasoning_content: 'synthetic refusal reasoning', refusal: 'Cannot help.' }
        : [{ type: 'reasoning', id: 'rs_refusal', summary: [], encrypted_content: 'synthetic refusal reasoning' },
          { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'Cannot help.' }] }];
      h.respond(refusal);
      const first = await ok(await h.bridge.messages(initial));
      assert.equal(first.stop_reason, 'refusal'); assert.ok(!visible(first).some(v => v.type === 'tool_use'));
      const replay = request({ model: B, messages: [...initial.messages, assistant(first, strip), user('new question')] });
      const before = h.hits.length; h.respond(raw(type, 'next'));
      await ok(await h.bridge.messages(replay)); assert.equal(h.hits.length, before + 1);
      const input = h.hits.at(-1).input ?? h.hits.at(-1).messages;
      assert.deepEqual(input.filter(v => v.role === 'assistant').at(-1), type === 'chat_completions'
        ? refusal : { role: 'assistant', content: [{ type: 'output_text', text: 'Cannot help.' }] });
    });
  }

  test(`history ${type}: validated cache hints alone can change, tools/results cannot`, async t => {
    const h = harness(type); t.after(() => h.bridge.dispose());
    const sys = [{ type: 'text', text: 'system', cache_control: { type: 'ephemeral' } }];
    const messages = [user([{ type: 'text', text: 'question', cache_control: { type: 'ephemeral', ttl: '1h' } }])];
    h.respond(raw(type, 'tool', { tool: 'c1', args: '{ "cache_control": {"data":"keep"}, "path": "synthetic.txt" }' }));
    const tool = await ok(await h.bridge.messages(request({ system: sys, messages })));
    const noCache = structuredClone(messages); delete noCache[0].content[0].cache_control;
    h.respond(raw(type, 'done'));
    const follow = request({ system: [{ type: 'text', text: 'system' }], messages: [...noCache, assistant(tool), resultFor('c1', [{ type: 'text', text: 'ok', cache_control: { type: 'ephemeral' } }])] });
    const final = await ok(await h.bridge.messages(follow));
    const switchRequest = { ...follow, model: B, messages: [...follow.messages, assistant(final), user('next')] };
    delete switchRequest.messages[2].content[0].content[0].cache_control;
    await ok(await h.bridge.messages(switchRequest));
    for (const change of [r => r.messages[1].content.find(v => v.type === 'tool_use').input.cache_control.data = 'changed',
      r => r.messages[2].content[0].content[0].text = 'changed', r => r.messages[2].content[0].is_error = true,
      r => r.messages[0].content[0].cache_control = { type: 'not-valid' }]) {
      const r = structuredClone(switchRequest); change(r); await denied(h, r);
    }
  });

  test(`history ${type}: tools require original final end_turn; older A does not block B tool loop`, async t => {
    const h = harness(type); t.after(() => h.bridge.dispose());
    const aRaw = raw(type, 'A tool', { tool: 'a_call' }); h.respond(aRaw);
    const aTool = await ok(await h.bridge.messages(request()));
    const aPending = [user('question'), assistant(aTool), resultFor('a_call')];
    for (const strip of [true, false]) {
      await denied(h, request({ model: B, messages: [user('question'), assistant(aTool, strip), resultFor('a_call'), user('/model B')] }), 'history_turn_incomplete');
    }
    await denied(h, request({ model: B, messages: [user('question'), assistant(aTool), user('next')] }), 'missing_tool_results');
    await denied(h, request({ messages: [user('question'), assistant(aTool), resultFor('wrong')] }), 'orphan_or_duplicate_tool_result');
    h.respond(raw(type, 'A final'));
    const aFinal = await ok(await h.bridge.messages(request({ messages: aPending })));
    if (type === 'chat_completions') assert.deepEqual(h.hits.at(-1).messages[1], aRaw);
    else assert.deepEqual(h.hits.at(-1).input.slice(1, 4), aRaw);
    const bStart = [...aPending, assistant(aFinal), user('B question')];
    const bRaw = raw(type, 'B tool', { tool: 'b_call' }); h.respond(bRaw);
    const bTool = await ok(await h.bridge.messages(request({ model: B, messages: bStart })));
    const switched = h.hits.at(-1);
    if (type === 'chat_completions') assert.deepEqual(switched.messages[1], aRaw);
    else {
      assert.equal(switched.input.filter(v => v.type === 'reasoning').length, 0);
      assert.deepEqual(switched.input.find(v => v.type === 'function_call'), { type: 'function_call', call_id: 'a_call', name: 'Read', arguments: '{"path":"synthetic.txt"}' });
      assert.equal(switched.input.find(v => v.type === 'function_call_output').output, 'synthetic result');
    }
    const bPending = [...bStart, assistant(bTool), resultFor('b_call')];
    await denied(h, request({ messages: bPending }), 'history_turn_incomplete');
    h.respond(raw(type, 'B final'));
    const bFinal = await ok(await h.bridge.messages(request({ model: B, messages: bPending })));
    const bInput = h.hits.at(-1).input ?? h.hits.at(-1).messages;
    if (type === 'chat_completions') assert.deepEqual(bInput.filter(v => v.role === 'assistant').at(-1), bRaw);
    else assert.deepEqual(bInput.slice(-4, -1), bRaw);
    await ok(await h.bridge.messages(request({ messages: [...bPending, assistant(bFinal), user('A again')] })));
  });

  test(`history ${type}: damaged, duplicate, unknown and endpoint/type/model changes do not recover`, async t => {
    const h = harness(type); t.after(() => h.bridge.dispose());
    const first = await ok(await h.bridge.messages(request()));
    const full = request({ model: B, messages: [user('question'), assistant(first, false), user('next')] });
    for (const change of [r => r.messages[1].content.push(carrier(first)), r => r.messages[1].content[0].data = 'unknown',
      r => r.messages[1].content[0].data += '!', r => r.messages[1].content[1].text += 'tamper',
      r => r.messages[1].content[0].cache_control = { type: 'bad' }]) {
      const r = structuredClone(full); change(r); await denied(h, r);
    }
    for (const mutate of [e => e.binding.endpoint = '0'.repeat(64), e => e.binding.model = 'unlisted',
      e => { e.binding.type = type === 'responses' ? 'chat_completions' : 'responses'; e.replay = raw(e.binding.type); }]) {
      const r = structuredClone(full), e = decode(first); mutate(e);
      r.messages[1].content[0].data = 'lpr-replay.v1.' + Buffer.from(JSON.stringify(e)).toString('base64url');
      await denied(h, r);
    }
  });

  test(`history ${type}: conflicting raw candidates become permanent digest-only ambiguity`, async t => {
    const h = harness(type, { history: { mode: 'session', maxEntries: 2 } }); t.after(() => h.bridge.dispose());
    const first = await ok(await h.bridge.messages(request()));
    h.respond(raw(type, 'answer', { reasoning: 'different raw' }));
    await ok(await h.bridge.messages(request()));
    const next = request({ model: B, messages: [user('question'), assistant(first), user('next')] });
    await denied(h, next, 'history_ambiguous');
    for (const content of ['branch1', 'branch2', 'branch3']) await ok(await h.bridge.messages(request({ messages: [user(content)] })));
    await denied(h, next, 'history_ambiguous');
    // Even repeating the original candidate must not remove the tombstone.
    h.respond(raw(type)); await ok(await h.bridge.messages(request()));
    await denied(h, next, 'history_ambiguous');
  });

  test(`history ${type}: concurrent branches and concurrent duplicate-key ambiguity`, async t => {
    const h = harness(type); t.after(() => h.bridge.dispose());
    let sequence = 0;
    h.setFetch(async () => {
      const reasoning = `raw${sequence++}`;
      await new Promise(resolve => setImmediate(resolve));
      return new Response(JSON.stringify(jsonResult(type, raw(type, 'same visible', { reasoning }))));
    });
    const [a, b] = await Promise.all(['one', 'two'].map(text => h.bridge.messages(request({ messages: [user(text)] })).then(ok)));
    await Promise.all([[a, 'one'], [b, 'two']].map(([v, text]) => h.bridge.messages(request({ model: B, messages: [user(text), assistant(v), user('next')] })).then(ok)));
    const duplicates = await Promise.all([1, 2].map(() => h.bridge.messages(request()).then(ok)));
    await denied(h, request({ model: B, messages: [user('question'), assistant(duplicates[0]), user('next')] }), 'history_ambiguous');
  });

  test(`history ${type}: SSE commits only at message_stop enqueue, not carrier or message_delta`, async t => {
    const h = harness(type); t.after(() => h.bridge.dispose());
    h.setFetch(() => streamResult(type, raw(type)));
    const response = await h.bridge.messages(request({ stream: true }));
    const reader = response.body.getReader(), events = [];
    let body;
    for (;;) {
      const item = await reader.read(); assert.equal(item.done, false);
      const event = JSON.parse(new TextDecoder().decode(item.value).split('\ndata: ')[1]); events.push(event);
      if (event.type === 'message_delta') { body = eventBody(events); break; }
    }
    const next = request({ model: B, messages: [user('question'), assistant(body), user('next')] });
    await denied(h, next, 'history_not_found');
    const terminal = await reader.read(); assert.match(new TextDecoder().decode(terminal.value), /event: message_stop/);
    // No extra read to advance the generator; stop being ENQUEUED is the gate.
    h.respond(raw(type, 'next'));
    await ok(await h.bridge.messages(next));
    await reader.cancel();
  });

  for (const ending of ['cancel', 'abort', 'truncated', 'error']) test(`history ${type}: SSE ${ending} cannot seed recovery`, async t => {
    const h = harness(type); t.after(() => h.bridge.dispose());
    h.setFetch(() => streamResult(type, raw(type), { truncate: ending === 'truncated', error: ending === 'error' }));
    const controller = new AbortController();
    const response = await h.bridge.messages(request({ stream: true }), { signal: controller.signal });
    if (ending === 'cancel' || ending === 'abort') {
      const reader = response.body.getReader();
      for (;;) {
        const item = await reader.read(); assert.equal(item.done, false);
        if (new TextDecoder().decode(item.value).includes('event: message_delta')) break;
      }
      if (ending === 'abort') controller.abort();
      await reader.cancel();
    } else {
      const events = await readEvents(response);
      assert.equal(events.at(-1).type, 'error'); assert.ok(!events.some(e => e.type === 'message_stop'));
      assert.ok(!JSON.stringify(events).includes('synthetic-error-must-not-echo'));
    }
    await denied(h, request({ model: B, messages: [user('question'), { role: 'assistant', content: [{ type: 'text', text: 'answer' }] }, user('next')] }), 'history_not_found');
  });

  test(`history ${type}: valid full SSE delivers recoverable same-model raw`, async t => {
    const h = harness(type); t.after(() => h.bridge.dispose());
    const output = raw(type); h.setFetch(() => streamResult(type, output));
    const events = await readEvents(await h.bridge.messages(request({ stream: true })));
    assert.equal(events.at(-1).type, 'message_stop');
    const first = eventBody(events); h.respond(raw(type, 'next'));
    await ok(await h.bridge.messages(request({ messages: [user('question'), assistant(first), user('next')] })));
    const payload = h.hits.at(-1);
    assert.deepEqual(type === 'responses' ? payload.input.slice(1, 3) : payload.messages[1], output);
  });
}

test('history: max_tokens never closes a turn, later recorded end_turn does', async t => {
  const h = harness('chat_completions'); t.after(() => h.bridge.dispose());
  h.respond(raw('chat_completions', 'partial'), 'length');
  const first = await ok(await h.bridge.messages(request())); assert.equal(first.stop_reason, 'max_tokens');
  const messages = [user('question'), assistant(first), user('continue')];
  await denied(h, request({ model: B, messages }), 'history_turn_incomplete');
  h.respond(raw('chat_completions', 'final'));
  const end = await ok(await h.bridge.messages(request({ messages })));
  await ok(await h.bridge.messages(request({ model: B, messages: [...messages, assistant(end), user('next')] })));
});

test('history: LRU evictions and exhausted tombstones fail closed; intact same-model carriers still work', async t => {
  const h = harness('chat_completions', { history: { mode: 'session', maxEntries: 1 } }); t.after(() => h.bridge.dispose());
  const first = await ok(await h.bridge.messages(request()));
  await ok(await h.bridge.messages(request({ messages: [user('other')] })));
  const next = request({ messages: [user('question'), assistant(first), user('next')] });
  await denied(h, next, 'history_evicted');
  await ok(await h.bridge.messages(request())); // third distinct key cannot discard the first tombstone
  await ok(await h.bridge.messages(request({ messages: [user('third')] })));
  await denied(h, next, 'history_recovery_disabled');
  await ok(await h.bridge.messages(request({ messages: [user('question'), assistant(first, false), user('next')] })));
});

test('history: bytes, default 8h TTL, expiry tombstone, identical duplicate and disposal', () => {
  const bound = binding('chat_completions', 'http://127.0.0.1:1/v1/chat/completions', A);
  const final = { completion: chatCompletion(raw('chat_completions')), stop: 'end_turn', usage: {} };
  const car = encodeCarrier(final.completion, bound);
  const history = new SessionHistory({ mode: 'session' });
  const trace = history.trace('synthetic-session', bound); trace.append('user', 'question');
  const key = trace.key(final.completion.visible);
  history.commit(trace, bound, final, car);
  const originalNow = Date.now, started = Date.now();
  try {
    Date.now = () => started + 7 * 60 * 60 * 1000;
    history.commit(trace, bound, final, car); // duplicate must not refresh original TTL
    assert.equal(history.lookup(key, '$').carrier, car.data);
    Date.now = () => started + 8 * 60 * 60 * 1000 + 1;
    assert.throws(() => history.lookup(key, '$'), /history_expired/);
    history.commit(trace, bound, final, car);
    assert.throws(() => history.lookup(key, '$'), /history_expired/);
  } finally { Date.now = originalNow; }
  const recordBytes = Buffer.byteLength(JSON.stringify({ key, carrier: car.data, bound, stop: final.stop, created: started }));
  const small = new SessionHistory({ mode: 'session', maxBytes: recordBytes - 1 });
  small.commit(trace, bound, final, car);
  assert.throws(() => small.lookup(key, '$'), /history_evicted/);
  const exact = new SessionHistory({ mode: 'session', maxBytes: recordBytes });
  exact.commit(trace, bound, final, car); assert.equal(exact.lookup(key, '$').carrier, car.data);
  exact.dispose(); exact.commit(trace, bound, final, car);
  assert.throws(() => exact.lookup(key, '$'), /history_recovery_disabled/);
  const tiny = new SessionHistory({ mode: 'session', maxBytes: 1 }); tiny.commit(trace, bound, final, car);
  assert.throws(() => tiny.lookup(key, '$'), /history_recovery_disabled/);
  for (const bad of [{ mode: 'other' }, { mode: 'session', maxEntries: 0 }, { mode: 'session', maxBytes: 1.1 }, { mode: 'session', ttlMs: -1 }]) assert.throws(() => new SessionHistory(bad));
});

test('history: default entry bound and LRU touch preserve live records without resurrecting evictions', () => {
  const bound = binding('chat_completions', 'http://127.0.0.1:1/v1/chat/completions', A);
  const final = { completion: chatCompletion(raw('chat_completions')), stop: 'end_turn', usage: {} };
  const car = encodeCarrier(final.completion, bound);
  const history = new SessionHistory({ mode: 'session' });
  const makeTrace = n => { const trace = history.trace('synthetic', bound); trace.append('user', `question${n}`); return trace; };
  const traces = Array.from({ length: 257 }, (_, i) => makeTrace(i));
  for (const trace of traces.slice(0, 256)) history.commit(trace, bound, final, car);
  assert.equal(history.lookup(traces[0].key(final.completion.visible), '$').carrier, car.data); // touch oldest
  history.commit(traces[256], bound, final, car);
  assert.throws(() => history.lookup(traces[1].key(final.completion.visible), '$'), /history_evicted/);
  assert.equal(history.lookup(traces[0].key(final.completion.visible), '$').carrier, car.data);
  assert.equal(history.lookup(traces[256].key(final.completion.visible), '$').carrier, car.data);
  history.commit(traces[1], bound, final, car);
  assert.throws(() => history.lookup(traces[1].key(final.completion.visible), '$'), /history_evicted/);
});

test('history: equal raw but different stop reasons remain ambiguous; byte eviction retains tombstone', () => {
  const bound = binding('chat_completions', 'http://127.0.0.1:1/v1/chat/completions', A);
  const final = { completion: chatCompletion(raw('chat_completions', '多字节正文')), stop: 'max_tokens', usage: {} };
  const car = encodeCarrier(final.completion, bound);
  const history = new SessionHistory({ mode: 'session' }), trace = history.trace('synthetic', bound);
  trace.append('user', 'question'); const key = trace.key(final.completion.visible);
  history.commit(trace, bound, final, car);
  history.commit(trace, bound, { ...final, stop: 'end_turn' }, car);
  assert.throws(() => history.lookup(key, '$'), /history_ambiguous/);
  const recordBytes = Buffer.byteLength(JSON.stringify({ key, carrier: car.data, bound, stop: final.stop, created: Date.now() }));
  const small = new SessionHistory({ mode: 'session', maxBytes: recordBytes + 200 });
  small.commit(trace, bound, final, car);
  const next = small.trace('synthetic', bound); next.append('user', 'other');
  small.commit(next, bound, final, car);
  assert.throws(() => small.lookup(key, '$'), /history_evicted/);
  assert.equal(small.lookup(next.key(final.completion.visible), '$').carrier, car.data);
});

test('history: missing metadata output cannot seed a later supplied scope', async t => {
  const h = harness('chat_completions'); t.after(() => h.bridge.dispose());
  const first = await ok(await h.bridge.messages(request({ metadata: undefined })));
  await denied(h, request({ model: B, messages: [user('question'), assistant(first), user('next')] }), 'history_not_found');
  await denied(h, request({ model: B, messages: [user('question'), assistant(first, false), user('next')] }), 'history_completion_required');
});

test('history: failed/aborted JSON and noncooperative late completion do not commit after disposal', async t => {
  const h = harness('chat_completions'); t.after(() => h.bridge.dispose());
  const next = request({ model: B, messages: [user('question'), { role: 'assistant', content: [{ type: 'text', text: 'answer' }] }, user('next')] });
  for (const fail of [() => new Response('invalid JSON'), () => new Response('{}', { status: 500 }), () => { throw new Error('synthetic failure'); }]) {
    h.setFetch(fail); assert.notEqual((await h.bridge.messages(request())).status, 200); await denied(h, next, 'history_not_found');
  }
  let finish;
  h.setFetch(() => new Promise(resolve => { finish = resolve; }));
  const controller = new AbortController(), pending = h.bridge.messages(request(), { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve)); controller.abort(); assert.equal((await pending).status, 408);
  finish(new Response(JSON.stringify(jsonResult('chat_completions', raw('chat_completions')))));
  await new Promise(resolve => setImmediate(resolve)); await denied(h, next, 'history_not_found');
  const late = h.bridge.messages(request()); await new Promise(resolve => setImmediate(resolve)); await h.bridge.dispose();
  finish(new Response(JSON.stringify(jsonResult('chat_completions', raw('chat_completions')))));
  assert.equal((await late).status, 408); assert.equal((await h.bridge.messages(next)).status, 503);
  const fresh = createMessagesBridge(h.options); t.after(() => fresh.dispose());
  assert.equal((await (await fresh.messages(next)).json()).error.code, 'history_not_found');
});


for (const type of ['chat_completions', 'responses']) {
  test(`history ${type}: onMissing visible rebuilds an unrecorded zero-carrier turn`, async t => {
    const strict = harness(type); t.after(() => strict.bridge.dispose());
    const relaxed = harness(type, { history: { mode: 'session', onMissing: 'visible' } }); t.after(() => relaxed.bridge.dispose());
    const foreign = { role: 'assistant', content: [{ type: 'text', text: 'foreign answer' }] };
    const messages = [user('first'), foreign, user('second')];
    await denied(strict, request({ messages }), 'history_not_found');
    relaxed.respond(raw(type, 'new answer'));
    const first = await ok(await relaxed.bridge.messages(request({ messages })));
    const sent = relaxed.hits.at(-1), input = sent.input ?? sent.messages;
    assert.equal(input.length, 3);
    const rebuilt = input[1];
    assert.equal(rebuilt.role, 'assistant');
    assert.ok(JSON.stringify(rebuilt).includes('foreign answer'));
    assert.ok(!JSON.stringify(rebuilt).includes('reasoning_content'), 'rebuilt turn must not leak reasoning');
    assert.ok(!JSON.stringify(rebuilt).includes('lpr-replay'), 'rebuilt turn must not carry a replay envelope');
    if (type === 'responses') assert.deepEqual(rebuilt.content, [{ type: 'output_text', text: 'foreign answer' }]);
    relaxed.respond(raw(type, 'next answer'));
    await ok(await relaxed.bridge.messages(request({ model: B, messages: [user('first'), foreign, user('second'), assistant(first, false), user('third')] })));
    assert.equal(relaxed.hits.length, 2);
  });

  test(`history ${type}: onMissing visible still rejects duplicate carriers`, async t => {
    const h = harness(type, { history: { mode: 'session', onMissing: 'visible' } }); t.after(() => h.bridge.dispose());
    const bad = { role: 'assistant', content: [{ type: 'text', text: 'answer' },
      { type: 'redacted_thinking', data: 'lpr-replay.v1.one' }, { type: 'redacted_thinking', data: 'lpr-replay.v1.two' }] };
    await denied(h, request({ messages: [user('first'), bad, user('second')] }), 'replay_carrier_missing_or_duplicate');
  });
}

test('history: onMissing only accepts refuse or visible', () => {
  assert.throws(() => harness('chat_completions', { history: { mode: 'session', onMissing: 'lenient' } }), /unsupported_history_on_missing/);
});
