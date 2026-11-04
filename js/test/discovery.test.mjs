import test from 'node:test';
import assert from 'node:assert/strict';
import { detectProtocol, ProtocolDetectionError, resolveEndpoint } from '../dist/discovery.js';
const json = (body, status=200) => new Response(JSON.stringify(body), {status,headers:{'content-type':'application/json'}});
const response = {output:[{type:'message',content:[{type:'output_text',text:'OK'}]}]};
const chat = {choices:[{message:{role:'assistant',content:'OK'}}]};
const anthropic = {content:[{type:'text',text:'OK'}]};
const options = more => ({baseUrl:'https://example.invalid',apiKey:'synthetic-secret',model:'opaque-model',timeoutMs:1000,...more});

test('manual selection uses exactly its native endpoint/auth and never tries another protocol', async()=>{
 for (const type of ['responses','chat_completions','anthropic']) {
  const calls=[];
  const result=await detectProtocol(options({selection:type,fetch:async(url,init)=>{
   calls.push(url);assert.equal(init.redirect,'manual');
   assert.equal(init.headers[type==='anthropic'?'x-api-key':'authorization'],type==='anthropic'?'synthetic-secret':'Bearer synthetic-secret');
   return json(type==='responses'?response:type==='anthropic'?anthropic:chat);
  }}));
  assert.equal(result.protocol,type);assert.deepEqual(calls,[resolveEndpoint(type,'https://example.invalid')]);
 }
});
test('auto selects next allowed native protocol only after endpoint mismatch',async()=>{
 const calls=[];
 const result=await detectProtocol(options({allowedTypes:['chat_completions','anthropic'],preferredTypes:['chat_completions'],fetch:async url=>{calls.push(url);return url.endsWith('chat/completions')?json({},404):json(anthropic);}}));
 assert.equal(result.protocol,'anthropic');assert.deepEqual(calls,['https://example.invalid/chat/completions','https://example.invalid/v1/messages']);
});
test('manual selection not supported by a target client fails with zero requests',async()=>{
 let calls=0;await assert.rejects(detectProtocol(options({selection:'anthropic',allowedTypes:['responses'],fetch:async()=>{calls++;return json(anthropic);}})),{code:'protocol_not_allowed'});assert.equal(calls,0);
});
test('invalid selection and invalid allowed types fail instead of silently switching to auto',async()=>{
 for(const opts of [{selection:'typo'},{allowedTypes:['typo']},{allowedTypes:[]}])await assert.rejects(detectProtocol(options(opts)),ProtocolDetectionError);
});
for(const status of [401,403,429,500,503,302])test(`HTTP ${status} is terminal even with an upstream protocol_mismatch machine code`,async()=>{
 let calls=0;await assert.rejects(detectProtocol(options({fetch:async()=>{calls++;return json({error:{code:'protocol_mismatch',message:'synthetic-secret private raw text'}},status);}})),error=>{
  assert.doesNotMatch(error.message,/synthetic-secret|private raw text/);return error.statusCode===status;
 });assert.equal(calls,1);
});
test('manual endpoint mismatch does not fall back to an allowed different protocol',async()=>{
 let calls=0;await assert.rejects(detectProtocol(options({selection:'chat_completions',fetch:async()=>{calls++;return json({},404);}})),{code:'not_found'});assert.equal(calls,1);
});
test('empty/wrong protocol shapes and Responses id alone are never successful',async()=>{
 for(const [selection,payload] of [['responses',{id:'resp_fake'}],['responses',{output:[]}],['chat_completions',{choices:[]}],['anthropic',{content:[]}]]){
  await assert.rejects(detectProtocol(options({selection,fetch:async()=>json(payload)})));
 }
});
test('automatic shape mismatch can select the next protocol',async()=>{
 const result=await detectProtocol(options({allowedTypes:['chat_completions','anthropic'],preferredTypes:['chat_completions'],fetch:async url=>json(url.endsWith('messages')?anthropic:{choices:[]})}));assert.equal(result.protocol,'anthropic');
});
test('cache is endpoint/model/key/mode/allowed-protocol scoped and does not expose keys',async()=>{
 const cache=new Map();let calls=0;const fetch=async()=>{calls++;return json(response);};
 const first=await detectProtocol(options({cache,fetch,allowedTypes:['responses']}));assert.equal(first.cached,false);
 assert.equal((await detectProtocol(options({cache,fetch,allowedTypes:['responses']}))).cached,true);assert.equal(calls,1);
 for(const change of [{model:'second-model'},{apiKey:'second-secret'},{baseUrl:'https://example.invalid/another'},{selection:'responses'},{allowedTypes:['responses','anthropic']}])await detectProtocol(options({cache,fetch,allowedTypes:['responses'],...change}));
 assert.equal(calls,6);assert.doesNotMatch(JSON.stringify([...cache]),/synthetic-secret|second-secret/);
});
test('caller cancellation/global deadline bounds fetch which ignores AbortSignal and does not switch protocols',async()=>{
 let calls=0;const start=Date.now();await assert.rejects(detectProtocol(options({timeoutMs:20,fetch:async()=>{calls++;return new Promise(()=>{});}})),{code:'timeout'});assert.equal(calls,1);assert.ok(Date.now()-start<500);
});
test('already cancelled input cannot hit cache or issue requests',async()=>{
 const ctrl=new AbortController();ctrl.abort();let calls=0;await assert.rejects(detectProtocol(options({signal:ctrl.signal,fetch:async()=>{calls++;return json(response);}})),{code:'timeout'});assert.equal(calls,0);
});
function stream(complete=true){
 const events=[{type:'response.output_text.delta',delta:'OK'},...(complete?[{type:'response.completed',response:{status:'completed',output:response.output}}]:[])];
 return new Response(events.map(data=>`data: ${JSON.stringify(data)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});
}
test('Responses stream-only endpoints require content and response.completed and remain native',async()=>{
 const calls=[];const result=await detectProtocol(options({allowedTypes:['responses'],fetch:async(url,init)=>{const body=JSON.parse(init.body);calls.push({url,stream:body.stream});return body.stream?stream():json({},400);}}));
 assert.equal(result.protocol,'responses');assert.deepEqual(calls.map(x=>x.url),['https://example.invalid/responses','https://example.invalid/responses']);assert.equal(result.attempts.at(-1).transport,'stream');
});
test('truncated Responses stream is not accepted',async()=>{
 await assert.rejects(detectProtocol(options({selection:'responses',fetch:async(_url,init)=>JSON.parse(init.body).stream?stream(false):json({},400)})),{code:'unexpected_shape'});
});
test('Responses stream fallback refuses redirects and never attempts another protocol',async()=>{
 let calls=0;await assert.rejects(detectProtocol(options({fetch:async()=>{calls++;return calls===1?json({},400):json({},302);}})),{code:'redirect_refused'});assert.equal(calls,2);
});
test('total deadline covers a streaming body which never completes',async()=>{
 await assert.rejects(detectProtocol(options({selection:'responses',timeoutMs:20,fetch:async(_url,init)=>JSON.parse(init.body).stream?new Response(new ReadableStream({start(){}}),{headers:{'content-type':'text/event-stream'}}):json({},400)})),{code:'timeout'});
});

test('shared endpoint profiles normalize full endpoints and standard /v1 without losing custom business prefixes',async()=>{
 for(const [baseUrl,selection,expected] of [
  ['https://example.invalid/v1','anthropic','https://example.invalid/v1/messages'],
  ['https://example.invalid/custom/v1','anthropic','https://example.invalid/custom/v1/messages'],
  ['https://example.invalid/custom/v1/messages','anthropic','https://example.invalid/custom/v1/messages'],
  ['https://example.invalid/custom/v1/responses','responses','https://example.invalid/custom/v1/responses'],
  ['https://example.invalid/custom/v1/chat/completions','chat_completions','https://example.invalid/custom/v1/chat/completions'],
  ['https://example.invalid','responses','https://example.invalid/responses'],
 ]) {
  const calls=[];
  const result=await detectProtocol(options({baseUrl,selection,fetch:async url=>{calls.push(url);return json(selection==='responses'?response:selection==='anthropic'?anthropic:chat);}}));
  assert.deepEqual(calls,[expected]);assert.equal(result.endpoint,expected);
 }
});

test('strict discovery rejects plausible-looking failed/empty content rather than accepting field names',async()=>{
 const cases=[
  ['responses',{status:'failed',output:[{}]}],
  ['responses',{status:'incomplete',output:response.output}],
  ['responses',{status:'completed',output:[{}]}],
  ['responses',{output:[{type:'message',content:[{type:'output_text',text:''}]}]}],
  ['chat_completions',{choices:[{message:{}}]}],
  ['chat_completions',{choices:[{message:{content:' '}}]}],
  ['anthropic',{content:[{type:'not-a-real-content-type'}]}],
  ['anthropic',{content:[{type:'text',text:''}]}]
 ];
 for(const [selection,payload] of cases)await assert.rejects(detectProtocol(options({selection,fetch:async()=>json(payload)})));
});
test('strict discovery accepts valid native tool-call output',async()=>{
 const tools={
  responses:{status:'completed',output:[{type:'function_call',call_id:'c1',name:'example',arguments:'{}'}]},
  chat_completions:{choices:[{message:{tool_calls:[{id:'c1',type:'function',function:{name:'example',arguments:'{}'}}]},finish_reason:'tool_calls'}]},
  anthropic:{content:[{type:'tool_use',id:'c1',name:'example',input:{}}]}
 };
 for(const selection of Object.keys(tools))assert.equal((await detectProtocol(options({selection,fetch:async()=>json(tools[selection])}))).protocol,selection);
});
test('SSE output array without semantic content is not success evidence',async()=>{
 const fake='data: '+JSON.stringify({type:'response.completed',response:{status:'completed',output:[{}]}})+'\n\n';
 await assert.rejects(detectProtocol(options({selection:'responses',fetch:async(_url,init)=>JSON.parse(init.body).stream?new Response(fake,{headers:{'content-type':'text/event-stream'}}):json({},400)})),{code:'unexpected_shape'});
});
