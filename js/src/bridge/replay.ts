import { createHash } from "node:crypto";
import { array, argumentsObject, fail, integer, jsonText, keys, MAX_CARRIER, object, parseJson, stable, str, type Obj } from "./validation.js";

export type UpstreamType = "chat_completions" | "responses";
export interface Binding { type: UpstreamType; endpoint: string; model: string }
export interface Completion { raw: Obj | Obj[]; visible: Obj[]; hasReasoning: boolean; refusal: boolean }
const PREFIX = "lpr-replay.v1.";
const hash = (v: unknown) => createHash("sha256").update(stable(v)).digest("hex");
export function binding(type: UpstreamType, endpoint: string, model: string): Binding {
  return { type, endpoint: hash(endpoint), model };
}
function name(v: unknown, p: string): string {
  const s = str(v, p, 256, false);
  if (!/^[a-zA-Z0-9_.:-]+$/.test(s)) fail("invalid_identifier", p);
  return s;
}
export function toolBlock(id: unknown, toolName: unknown, args: unknown, p: string): Obj {
  return { type: "tool_use", id: name(id, `${p}.id`), name: name(toolName, `${p}.name`), input: argumentsObject(args, `${p}.arguments`) };
}
function uniqueCalls(blocks: Obj[], p: string) {
  const calls = blocks.filter(b => b.type === "tool_use");
  if (new Set(calls.map(b => b.id)).size !== calls.length) fail("duplicate_tool_id", p);
}
// A narrow raw-item schema prevents a forged carrier from supplying system input,
// function outputs, instructions, arbitrary top-level parameters or other tools.
// Carriers are untrusted history, NOT authenticated tokens or provider signatures.
export function responsesCompletion(value: unknown): Completion {
  const raw = array(value, "upstream.output", 2048);
  let text = "", hasReasoning = false, refusal = false;
  const tools: Obj[] = [];
  for (const [i, value] of raw.entries()) {
    const p = `upstream.output[${i}]`, item = object(value, p);
    if (item.type === "reasoning") {
      keys(item, ["type", "id", "summary", "encrypted_content", "status", "content"], p);
      name(item.id, `${p}.id`);
      if (item.status !== undefined && item.status !== "completed") fail("incomplete_reasoning", p);
      if (item.content !== undefined && array(item.content, `${p}.content`).length) fail("unsupported_reasoning_content", p);
      for (const s of array(item.summary, `${p}.summary`)) {
        const part = object(s, `${p}.summary`); keys(part, ["type", "text"], `${p}.summary`);
        if (part.type !== "summary_text") fail("unsupported_reasoning_summary", p);
        str(part.text, `${p}.summary.text`);
      }
      str(item.encrypted_content, `${p}.encrypted_content`, MAX_CARRIER, false);
      hasReasoning = true;
    } else if (item.type === "message") {
      keys(item, ["type", "id", "role", "content", "status", "phase"], p);
      if (item.id !== undefined) name(item.id, `${p}.id`);
      if (item.role !== "assistant") fail("invalid_output_role", p);
      if (item.status !== undefined && item.status !== "completed") fail("incomplete_message", p);
      if (item.phase !== undefined && item.phase !== null && !["commentary", "final_answer"].includes(item.phase)) fail("unsupported_phase", p);
      for (const value of array(item.content, `${p}.content`)) {
        const part = object(value, `${p}.content`);
        if (part.type === "output_text") {
          keys(part, ["type", "text", "annotations", "logprobs"], `${p}.content`);
          if (part.annotations !== undefined && array(part.annotations, p).length) fail("unsupported_annotations", p);
          if (part.logprobs !== undefined && array(part.logprobs, p).length) fail("unsupported_logprobs", p);
          text += str(part.text, `${p}.content.text`);
        } else if (part.type === "refusal") {
          keys(part, ["type", "refusal"], `${p}.content`); text += str(part.refusal, `${p}.content.refusal`); refusal = true;
        } else fail("unsupported_output_content", p);
      }
    } else if (item.type === "function_call") {
      keys(item, ["type", "id", "call_id", "name", "arguments", "status"], p);
      if (item.id !== undefined) name(item.id, `${p}.id`);
      if (item.status !== undefined && item.status !== "completed") fail("incomplete_tool", p);
      tools.push(toolBlock(item.call_id, item.name, item.arguments, p));
    } else fail("unsupported_output_item", p);
  }
  if (refusal && tools.length) fail("refusal_with_tools", "upstream.output");
  uniqueCalls(tools, "upstream.output");
  return { raw, visible: [...(text ? [{ type: "text", text }] : []), ...tools], hasReasoning, refusal };
}
export function chatCompletion(value: unknown): Completion {
  const raw = object(value, "upstream.message");
  keys(raw, ["role", "content", "tool_calls", "reasoning_content", "refusal"], "upstream.message");
  if (raw.role !== "assistant") fail("invalid_output_role", "upstream.message");
  let text = raw.content == null ? "" : str(raw.content, "upstream.message.content");
  let refusal = false;
  if (raw.refusal != null) { text += str(raw.refusal, "upstream.message.refusal"); refusal = Boolean(raw.refusal); }
  const reasoning = raw.reasoning_content == null ? "" : str(raw.reasoning_content, "upstream.message.reasoning_content", MAX_CARRIER);
  const tools = raw.tool_calls === undefined ? [] : array(raw.tool_calls, "upstream.message.tool_calls", 2048).map((v, i) => {
    const p = `upstream.message.tool_calls[${i}]`, c = object(v, p);
    // Non-stream DeepSeek tool_calls can carry the streaming `index`; tolerated like the delta path.
    keys(c, ["index", "id", "type", "function"], p);
    if (c.type !== "function") fail("unsupported_tool_type", p);
    const f = object(c.function, `${p}.function`); keys(f, ["name", "arguments"], `${p}.function`);
    return toolBlock(c.id, f.name, f.arguments, p);
  });
  if (refusal && tools.length) fail("refusal_with_tools", "upstream.message");
  uniqueCalls(tools, "upstream.message.tool_calls");
  return { raw, visible: [...(text ? [{ type: "text", text }] : []), ...tools], hasReasoning: reasoning.length > 0, refusal };
}
export function encodeCarrier(completion: Completion, bound: Binding): Obj {
  const envelope = { namespace: "llm-protocol-router/replay", version: 1, binding: bound,
    manifest: { blocks: completion.visible.length, sha256: hash(completion.visible), hasReasoning: completion.hasReasoning }, replay: completion.raw };
  const data = PREFIX + Buffer.from(jsonText(envelope, "carrier", MAX_CARRIER)).toString("base64url");
  if (Buffer.byteLength(data) > MAX_CARRIER) fail("carrier_too_large", "carrier", 502);
  return { type: "redacted_thinking", data };
}
export function decodeCarrier(data: unknown, visible: Obj[], target: Binding, p: string, session = false): {
  raw: Obj | Obj[]; source: Binding; projection: "raw" | "visible";
} {
  const s = str(data, p, MAX_CARRIER, false);
  if (!s.startsWith(PREFIX)) fail("unknown_replay_carrier", p);
  const encoded = s.slice(PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) fail("invalid_replay_encoding", p);
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) fail("invalid_replay_encoding", p);
  const e = object(parseJson(bytes.toString("utf8"), p), p);
  keys(e, ["namespace", "version", "binding", "manifest", "replay"], p);
  if (e.namespace !== "llm-protocol-router/replay" || e.version !== 1) fail("unsupported_replay_version", p);
  const b = object(e.binding, p); keys(b, ["type", "endpoint", "model"], p);
  if (!["responses", "chat_completions"].includes(b.type) || !/^[a-f0-9]{64}$/.test(str(b.endpoint, p, 64)) || !str(b.model, p, 256, false)) fail("invalid_replay_binding", p);
  const m = object(e.manifest, p); keys(m, ["blocks", "sha256", "hasReasoning"], p);
  integer(m.blocks, p, 0, 10000);
  const checked = b.type === "responses" ? responsesCompletion(e.replay) : chatCompletion(e.replay);
  if (m.blocks !== visible.length || m.sha256 !== hash(visible) || m.hasReasoning !== checked.hasReasoning
      || stable(checked.visible) !== stable(visible)) fail("replay_manifest_mismatch", p);
  const sameBinding = b.type === target.type && b.endpoint === target.endpoint && b.model === target.model;
  if (session) {
    if (b.type !== target.type || b.endpoint !== target.endpoint) fail("replay_binding_mismatch", p);
  } else if (checked.hasReasoning && !sameBinding) fail("reasoning_binding_mismatch", p);
  // Session policy never rewrites the carrier's origin. Chat raw history is
  // portable within this endpoint/type; Responses encrypted items are not.
  const projection = sameBinding || session && target.type === "chat_completions" ? "raw" : "visible";
  return { raw: checked.raw, source: b as Binding, projection };
}
