import { binding, decodeCarrier, type Binding, type UpstreamType } from "./replay.js";
import type { HistoryTrace, SessionHistory } from "./history.js";
import { array, bool, cache, clone, fail, integer, jsonText, keys, object, str, type Obj } from "./validation.js";

export interface RequestPlan { model: string; stream: boolean; payload: Obj; bound: Binding; tools: Set<string>; historyTrace?: HistoryTrace }
export type Models = Record<string, { effort?: string }>;
function effort(value: unknown): string | undefined {
  if (value === undefined || value === "auto") return undefined;
  if (!["none", "minimal", "low", "medium", "high", "xhigh"].includes(value as string)) fail("unsupported_effort", "$.output_config.effort");
  return value as string;
}
function textBlock(value: unknown, p: string): Obj {
  const b = object(value, p); keys(b, ["type", "text", "cache_control"], p); cache(b.cache_control, p);
  if (b.type !== "text") fail("unsupported_content_block", p);
  return { type: "text", text: str(b.text, `${p}.text`) };
}
function imageBlock(value: Obj, p: string): string {
  keys(value, ["type", "source", "cache_control"], p); cache(value.cache_control, p);
  const s = object(value.source, `${p}.source`);
  if (s.type === "base64") {
    keys(s, ["type", "media_type", "data"], `${p}.source`);
    if (!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(s.media_type)) fail("unsupported_image_type", p);
    const data = str(s.data, `${p}.source.data`, 6 * 1024 * 1024, false);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || Buffer.from(data, "base64").toString("base64") !== data) fail("invalid_image_base64", p);
    return `data:${s.media_type};base64,${data}`;
  }
  if (s.type === "url") {
    keys(s, ["type", "url"], `${p}.source`);
    const url = str(s.url, `${p}.source.url`, 8192, false);
    let u: URL; try { u = new URL(url); } catch { fail("invalid_image_url", p); }
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) fail("invalid_image_url", p);
    return url;
  }
  fail("unsupported_image_source", p);
}
function cleanTool(v: unknown, p: string): Obj {
  const b = object(v, p); keys(b, ["type", "id", "name", "input", "cache_control"], p); cache(b.cache_control, p);
  return { type: "tool_use", id: str(b.id, `${p}.id`, 256, false), name: str(b.name, `${p}.name`, 256, false), input: object(b.input, `${p}.input`) };
}
function plainAssistant(blocks: Obj[], type: UpstreamType): Obj[] {
  if (type === "chat_completions") {
    const calls = blocks.filter(b => b.type === "tool_use").map(b => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input) } }));
    return [{ role: "assistant", content: blocks.filter(b => b.type === "text").map(b => b.text).join("") || null, ...(calls.length ? { tool_calls: calls } : {}) }];
  }
  return blocks.map(b => b.type === "text" ? { role: "assistant", content: [{ type: "output_text", text: b.text }] }
    : { type: "function_call", call_id: b.id, name: b.name, arguments: JSON.stringify(b.input) });
}
// Run only after the corresponding wire fields were validated. Never recurse
// into tool inputs: a property named cache_control there is visible tool data.
function historyContent(content: unknown): unknown {
  // Claude can replay one text block as a string. Canonicalize that wire
  // shorthand only; preserve every multi-block boundary, role and data field.
  if (typeof content === "string") return [{ type: "text", text: content }];
  return (content as Obj[]).map(block => {
    const { cache_control: _cache, ...clean } = block;
    if (clean.type === "tool_result" && clean.content !== undefined) clean.content = historyContent(clean.content);
    return clean;
  });
}
export function planRequest(value: unknown, type: UpstreamType, endpoint: string, models: Models, history?: SessionHistory): RequestPlan {
  // Clone to a JSON-only tree before traversal; never merge arbitrary request keys.
  jsonText(value, "$");
  const b = object(clone(value), "$");
  keys(b, ["model", "messages", "system", "max_tokens", "stream", "tools", "tool_choice", "temperature", "top_p", "stop_sequences", "metadata", "thinking", "output_config", "cache_control", "service_tier"], "$");
  const model = str(b.model, "$.model", 256, false);
  if (!Object.hasOwn(models, model)) fail("model_not_allowed", "$.model");
  const bound = binding(type, endpoint, model);
  const stream = b.stream === undefined ? false : bool(b.stream, "$.stream");
  const maxTokens = integer(b.max_tokens, "$.max_tokens", 1, 10_000_000);
  const payload: Obj = { model, stream, [type === "responses" ? "max_output_tokens" : "max_completion_tokens"]: maxTokens };
  cache(b.cache_control, "$.cache_control");
  if (b.metadata !== undefined) { const m = object(b.metadata, "$.metadata"); keys(m, ["user_id"], "$.metadata"); if (m.user_id !== undefined) str(m.user_id, "$.metadata.user_id", 4096); }
  if (b.service_tier !== undefined && b.service_tier !== "auto") fail("unsupported_service_tier", "$.service_tier");
  for (const field of ["temperature", "top_p"]) if (b[field] !== undefined) {
    if (typeof b[field] !== "number" || !Number.isFinite(b[field]) || b[field] < 0 || b[field] > 1) fail("invalid_sampling_parameter", `$.${field}`);
    payload[field] = b[field];
  }
  if (b.stop_sequences !== undefined) {
    const stop = array(b.stop_sequences, "$.stop_sequences", 4).map(v => str(v, "$.stop_sequences", 1024, false));
    if (stop.length) { if (type === "responses") fail("unsupported_stop_sequences", "$.stop_sequences"); payload.stop = stop; }
  }
  let effortValue = models[model].effort;
  if (b.output_config !== undefined) {
    const o = object(b.output_config, "$.output_config"); keys(o, ["effort"], "$.output_config");
    if (o.effort !== undefined) effortValue = o.effort;
  }
  if (b.thinking !== undefined) {
    const t = object(b.thinking, "$.thinking"); keys(t, ["type", "budget_tokens"], "$.thinking");
    if (t.budget_tokens !== undefined || t.type === "enabled") fail("unsupported_thinking_budget", "$.thinking");
    if (!["adaptive", "disabled"].includes(t.type)) fail("unsupported_thinking_mode", "$.thinking");
    if (t.type === "disabled") {
      if (b.output_config?.effort !== undefined && !["auto", "none"].includes(b.output_config.effort)) fail("thinking_effort_conflict", "$.thinking");
      effortValue = "none";
    }
  }
  const chosenEffort = effort(effortValue);
  if (chosenEffort !== undefined) {
    if (type === "responses") payload.reasoning = { effort: chosenEffort };
    else payload.reasoning_effort = chosenEffort;
  }
  const tools = new Set<string>();
  if (b.tools !== undefined) {
    payload.tools = array(b.tools, "$.tools", 512).map((v, i) => {
      const p = `$.tools[${i}]`, t = object(v, p);
      keys(t, ["type", "name", "description", "input_schema", "cache_control", "strict", "defer_loading", "eager_input_streaming"], p);
      if (t.type !== undefined && t.type !== "custom") fail("unsupported_tool_type", p);
      if (t.defer_loading !== undefined && t.defer_loading !== false) fail("unsupported_deferred_tool", p);
      if (t.eager_input_streaming !== undefined) bool(t.eager_input_streaming, p); // local output is always validated before tools are emitted
      cache(t.cache_control, p);
      const name = str(t.name, `${p}.name`, 256, false);
      if (!/^[a-zA-Z0-9_.:-]+$/.test(name) || tools.has(name)) fail("invalid_tool_name", p);
      tools.add(name);
      const tool: Obj = { name, parameters: object(t.input_schema, `${p}.input_schema`) };
      if (t.description !== undefined) tool.description = str(t.description, `${p}.description`);
      if (t.strict !== undefined) tool.strict = bool(t.strict, `${p}.strict`);
      return type === "responses" ? { type: "function", ...tool } : { type: "function", function: tool };
    });
  }
  if (b.tool_choice !== undefined) {
    const c = object(b.tool_choice, "$.tool_choice"); keys(c, ["type", "name", "disable_parallel_tool_use"], "$.tool_choice");
    if (c.disable_parallel_tool_use !== undefined) payload.parallel_tool_calls = !bool(c.disable_parallel_tool_use, "$.tool_choice.disable_parallel_tool_use");
    if (["auto", "any", "none"].includes(c.type)) {
      if (c.name !== undefined) fail("invalid_tool_choice", "$.tool_choice");
      payload.tool_choice = c.type === "any" ? "required" : c.type;
    } else if (c.type === "tool" && tools.has(c.name)) payload.tool_choice = type === "responses"
      ? { type: "function", name: c.name } : { type: "function", function: { name: c.name } };
    else fail("unsupported_tool_choice", "$.tool_choice");
    if (!tools.size && c.type !== "none" && c.type !== "auto") fail("tool_choice_without_tools", "$.tool_choice");
  }
  const input: Obj[] = [];
  const contentText = (content: unknown, p: string): Obj[] => typeof content === "string" ? [{ type: "text", text: str(content, p) }]
    : array(content, p).map((v, i) => textBlock(v, `${p}[${i}]`));
  // A tool result may carry image blocks (e.g. a Read tool that returned a
  // screenshot). The upstream tool output is a plain string, so an image has no
  // faithful representation: degrade it to a readable placeholder instead of
  // failing the whole turn on a historical replay. The image is still validated
  // so malformed source objects stay rejected.
  const toolResultText = (content: unknown, p: string): Obj[] => typeof content === "string"
    ? [{ type: "text", text: str(content, p) }]
    : array(content, p).map((v, i) => {
        const q = `${p}[${i}]`;
        const c = object(v, q);
        if (c.type === "image") { imageBlock(c, q); return { type: "text", text: "[image]" }; }
        return textBlock(c, q);
      });
  const appendTextRole = (role: string, content: unknown, p: string) => {
    // Preserve system block boundaries and their position, including mid-history system entries.
    for (const c of contentText(content, p)) input.push({ role, content: c.text });
  };
  if (b.system !== undefined) appendTextRole("system", b.system, "$.system");
  const historyTrace = history?.trace(b.metadata?.user_id, bound, b.system === undefined ? undefined : historyContent(b.system));
  const pending = new Set<string>(), used = new Set<string>();
  // Track individual unfinished turns, not whether ANY past assistant used a
  // different model. A completed A turn must not block B's own tool continuation.
  let openTurn: { model: string; crossModel: boolean } | undefined;
  for (const [i, v] of array(b.messages, "$.messages").entries()) {
    const p = `$.messages[${i}]`, m = object(v, p); keys(m, ["role", "content", "cache_control"], p); cache(m.cache_control, p);
    if (m.role === "system") {
      appendTextRole("system", m.content, `${p}.content`);
      historyTrace?.append("system", historyContent(m.content)); continue;
    }
    if (m.role === "assistant") {
      if (pending.size) fail("missing_tool_results", p);
      const blocks = array(m.content, `${p}.content`);
      const carriers = blocks.filter(x => x?.type === "redacted_thinking");
      // Only zero carriers may be recovered. Duplicate, damaged or unknown
      // envelopes must still fail their original schema/manifest checks.
      if (carriers.length !== 1 && (!history || carriers.length !== 0)) fail("replay_carrier_missing_or_duplicate", p);
      const visible = blocks.filter(x => x?.type !== "redacted_thinking").map((v, j) => {
        const o = object(v, `${p}.content[${j}]`);
        return o.type === "text" ? textBlock(o, p) : o.type === "tool_use" ? cleanTool(o, p) : fail("unsupported_assistant_block", p);
      });
      const key = historyTrace?.key(visible);
      // Zero-carrier messages normally require this bridge's stored record. The
      // session policy may instead accept a miss and rebuild from visible blocks
      // only when the miss cannot be correlated with an already recorded turn.
      const rebuild = history !== undefined && carriers.length === 0 && history.onMissing === "visible";
      let record = carriers.length ? undefined : history!.lookup(key, p, !rebuild);
      if (rebuild && record === undefined) history!.checkRecovery(historyTrace, bound, visible, p);
      const carrier = carriers.length ? object(carriers[0], p) : record !== undefined ? { type: "redacted_thinking", data: record.carrier } : undefined;
      if (carrier !== undefined) { keys(carrier, ["type", "data", "cache_control"], p); cache(carrier.cache_control, p); }
      const replay = carrier === undefined ? undefined : decodeCarrier(carrier.data, visible, bound, `${p}.content.data`, Boolean(history));
      if (history !== undefined && carrier !== undefined && replay !== undefined) {
        const crossModel = replay.source.model !== model;
        if (!Object.hasOwn(models, replay.source.model)) fail("replay_model_not_allowed", p);
        record ??= history.lookup(key, p, false);
        // A full carrier alone does not prove this bridge delivered a completed
        // turn. Matching the exact envelope also prevents forged stop semantics.
        if (record?.carrier !== carrier.data) record = undefined;
        if (crossModel && !record) fail("history_completion_required", p);
        if (openTurn && openTurn.model !== replay.source.model) fail("history_turn_incomplete", p);
        if (record?.stop === "end_turn" || record?.stop === "refusal") openTurn = undefined;
        else openTurn = { model: replay.source.model, crossModel };
      }
      for (const t of visible.filter(v => v.type === "tool_use")) {
        if (used.has(t.id)) fail("duplicate_tool_id", p);
        used.add(t.id); pending.add(t.id);
      }
      // A rebuilt turn has no carrier and no record: only the visible projection
      // can be replayed. openTurn stays untouched because this instance never
      // produced a completion for these blocks.
      input.push(...(replay === undefined || replay.projection !== "raw" ? plainAssistant(visible, type) : type === "responses" ? replay.raw as Obj[] : [replay.raw as Obj]));
      historyTrace?.append("assistant", visible);
      continue;
    }
    if (m.role !== "user") fail("unsupported_role", p);
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : array(m.content, `${p}.content`);
    let chunk: Obj[] = [];
    const flush = () => { if (chunk.length) { input.push({ role: "user", content: chunk }); chunk = []; } };
    for (const [j, v] of blocks.entries()) {
      const q = `${p}.content[${j}]`, c = object(v, q);
      if (c.type === "tool_result") {
        flush(); keys(c, ["type", "tool_use_id", "content", "is_error", "cache_control"], q); cache(c.cache_control, q);
        const id = str(c.tool_use_id, `${q}.tool_use_id`, 256, false);
        if (!pending.delete(id)) fail("orphan_or_duplicate_tool_result", q);
        const error = c.is_error === undefined ? false : bool(c.is_error, `${q}.is_error`);
        const resultBlocks = c.content === undefined ? [] : toolResultText(c.content, `${q}.content`);
        // Preserve boundaries in multi-block tool results instead of silently inserting text.
        const text = resultBlocks.length <= 1 ? resultBlocks[0]?.text ?? "" : JSON.stringify(resultBlocks);
        const output = error ? JSON.stringify({ is_error: true, content: text }) : text;
        input.push(type === "responses" ? { type: "function_call_output", call_id: id, output } : { role: "tool", tool_call_id: id, content: output });
      } else if (c.type === "text") {
        const text = textBlock(c, q).text;
        chunk.push({ type: type === "responses" ? "input_text" : "text", text });
      } else if (c.type === "image") {
        const url = imageBlock(c, q);
        chunk.push(type === "responses" ? { type: "input_image", image_url: url, detail: "auto" } : { type: "image_url", image_url: { url } });
      } else fail("unsupported_user_block", q);
    }
    flush();
    historyTrace?.append("user", historyContent(m.content));
  }
  if (pending.size) fail("missing_tool_results", "$.messages");
  if (openTurn?.crossModel) fail("history_turn_incomplete", "$.messages");
  if (!input.length) fail("empty_messages", "$.messages");
  if (type === "responses") { payload.input = input; payload.store = false; payload.include = ["reasoning.encrypted_content"]; }
  else { payload.messages = input; if (stream) payload.stream_options = { include_usage: true }; }
  return { model, stream, payload, bound, tools, historyTrace };
}
