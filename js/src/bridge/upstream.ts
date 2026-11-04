import { sse } from "../http.js";
import { chatCompletion, responsesCompletion, type Completion, type UpstreamType } from "./replay.js";
import { argumentsObject, array, fail, integer, keys, MAX_OUTPUT, object, parseJson, stable, str, usage, type Obj } from "./validation.js";

export interface Finished { completion: Completion; usage: Obj; stop: "end_turn" | "tool_use" | "max_tokens" | "refusal" }
export type Piece = { text: string } | { finished: Finished };
function finish(completion: Completion, used: Obj, reason: unknown, type: UpstreamType, tools: Set<string>): Finished {
  const calls = completion.visible.filter(b => b.type === "tool_use");
  if (calls.some(c => !tools.has(c.name))) fail("unadvertised_tool", "upstream.output", 502);
  if (type === "responses") {
    if (reason !== "completed") fail("upstream_incomplete", "upstream.status", 502);
  } else if (!["stop", "tool_calls", "length", "content_filter"].includes(reason as string)) fail("unknown_finish_reason", "upstream.finish_reason", 502);
  if (calls.length && (type === "chat_completions" && reason !== "tool_calls" || completion.refusal)) fail("unsafe_tool_completion", "upstream.output", 502);
  if (type === "chat_completions" && reason === "tool_calls" && !calls.length) fail("missing_tool_calls", "upstream.output", 502);
  return { completion, usage: used, stop: calls.length ? "tool_use" : completion.refusal || reason === "content_filter" ? "refusal" : reason === "length" ? "max_tokens" : "end_turn" };
}
export function jsonCompletion(value: unknown, type: UpstreamType, tools: Set<string>): Finished {
  const data = object(value, "upstream");
  if (data.error != null) fail("upstream_reported_error", "upstream", 502);
  if (type === "responses") return finish(responsesCompletion(data.output), usage(data.usage, type), data.status, type, tools);
  const choices = array(data.choices, "upstream.choices", 1);
  if (choices.length !== 1) fail("missing_choice", "upstream.choices", 502);
  const c = object(choices[0], "upstream.choices[0]");
  if (c.index !== undefined && c.index !== 0 || c.logprobs != null) fail("unsupported_choice", "upstream.choices[0]", 502);
  return finish(chatCompletion(c.message), usage(data.usage, type), c.finish_reason, type, tools);
}
function checkText(final: Finished, seen: string) {
  const expected = final.completion.visible.filter(b => b.type === "text").map(b => b.text).join("");
  // Some compatible servers omit deltas but send the complete final object.
  if (seen && seen !== expected) fail("stream_manifest_mismatch", "upstream.output", 502);
  return expected;
}
export async function* streamCompletion(res: Response, type: UpstreamType, tools: Set<string>): AsyncGenerator<Piece> {
  let seen = "", reason: unknown, used: Obj = {}, terminal = false;
  let content = "", reasoning = "", refusal = "";
  const calls = new Map<number, Obj>();
  const responseArgs = new Map<number, string>();
  const responseItems = new Map<number, Obj>();
  const responseIds = new Map<number, { id: string; type: string }>();
  const argsDone = new Map<number, string>();
  for await (const event of sse(res)) {
    if (event.data === "[DONE]") {
      if (type !== "chat_completions" || reason === undefined) fail("premature_stream_end", "upstream.stream", 502);
      terminal = true; break;
    }
    const d = object(parseJson(event.data, "upstream.stream"), "upstream.stream");
    if (d.error || d.type === "error") fail("upstream_reported_error", "upstream.stream", 502);
    if (type === "chat_completions") {
      if (d.usage !== undefined && d.usage !== null) used = usage(d.usage, type);
      for (const raw of array(d.choices, "upstream.choices", 1)) {
        const c = object(raw, "upstream.choice");
        if (c.logprobs != null) fail("unsupported_logprobs", "upstream.choice", 502);
        if (c.index !== undefined && c.index !== 0) fail("multiple_choices", "upstream.choices", 502);
        if (reason !== undefined && (c.finish_reason != null || Object.keys(c.delta ?? {}).length)) fail("data_after_finish", "upstream.stream", 502);
        const delta = object(c.delta ?? {}, "upstream.delta");
        keys(delta, ["role", "content", "tool_calls", "reasoning_content", "refusal"], "upstream.delta");
        if (delta.role !== undefined && delta.role !== "assistant") fail("invalid_output_role", "upstream.delta", 502);
        if (delta.content != null) { const text = str(delta.content, "upstream.delta.content"); content += text; seen += text; if (text) yield { text }; }
        if (delta.refusal != null) { const text = str(delta.refusal, "upstream.delta.refusal"); refusal += text; seen += text; if (text) yield { text }; }
        if (delta.reasoning_content != null) reasoning += str(delta.reasoning_content, "upstream.delta.reasoning_content");
        if (delta.tool_calls != null) for (const raw of array(delta.tool_calls, "upstream.delta.tool_calls", 2048)) {
          const t = object(raw, "upstream.delta.tool_call"); keys(t, ["index", "id", "type", "function"], "upstream.delta.tool_call");
          const index = integer(t.index, "upstream.delta.tool_call.index", 0, 2047);
          const call = calls.get(index) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
          if (t.type !== undefined && t.type !== "function") fail("unsupported_tool_type", "upstream.delta.tool_call", 502);
          if (t.id !== undefined) {
            const id = str(t.id, "upstream.delta.tool_call.id", 256, false);
            if (call.id && call.id !== id) fail("tool_id_changed", "upstream.delta.tool_call", 502);
            call.id = id;
          }
          if (t.function !== undefined) {
            const f = object(t.function, "upstream.delta.tool_call.function"); keys(f, ["name", "arguments"], "upstream.delta.tool_call.function");
            if (f.name !== undefined) call.function.name += str(f.name, "upstream.delta.tool_call.name", 256);
            if (f.arguments !== undefined) call.function.arguments += str(f.arguments, "upstream.delta.tool_call.arguments");
          }
          calls.set(index, call);
        }
        if (c.finish_reason != null) reason = c.finish_reason;
      }
    } else {
      if (d.type === "response.output_text.delta" || d.type === "response.refusal.delta") {
        const text = str(d.delta, "upstream.delta"); seen += text; if (text) yield { text };
      } else if (d.type === "response.output_item.added" || d.type === "response.output_item.done") {
        const index = integer(d.output_index, "upstream.output_index", 0, 2047);
        const item = object(d.item, "upstream.item");
        if (!["message", "reasoning", "function_call"].includes(item.type)) fail("unsupported_output_item", "upstream.item", 502);
        const id = str(item.id, "upstream.item.id", 256, false);
        const previous = responseIds.get(index);
        if (previous && (previous.id !== id || previous.type !== item.type)) fail("output_item_changed", "upstream.item", 502);
        if (responseItems.has(index)) fail("duplicate_output_item", "upstream.item", 502);
        responseIds.set(index, { id, type: item.type });
        if (d.type === "response.output_item.done") {
          responsesCompletion([item]); // validate even if the completed response omits it later
          responseItems.set(index, item);
        }
      } else if (d.type === "response.function_call_arguments.delta" || d.type === "response.function_call_arguments.done") {
        const index = integer(d.output_index, "upstream.output_index", 0, 2047);
        if (argsDone.has(index)) fail("tool_data_after_done", "upstream.arguments", 502);
        if (d.type.endsWith(".delta")) responseArgs.set(index, (responseArgs.get(index) ?? "") + str(d.delta, "upstream.delta"));
        else {
          const args = str(d.arguments, "upstream.arguments"); argumentsObject(args, "upstream.arguments");
          if (responseArgs.has(index) && responseArgs.get(index) !== args) fail("tool_delta_mismatch", "upstream.arguments", 502);
          argsDone.set(index, args);
        }
      } else if (d.type === "response.completed") {
        const final = jsonCompletion(d.response, type, tools);
        const output = final.completion.raw as Obj[];
        for (const [index, item] of responseItems) if (stable(output[index]) !== stable(item)) fail("output_item_manifest_mismatch", "upstream.output", 502);
        for (const [index, identity] of responseIds) if (output[index]?.id !== identity.id || output[index]?.type !== identity.type) fail("output_item_changed", "upstream.output", 502);
        for (const [index, args] of argsDone) if (output[index]?.type !== "function_call" || output[index].arguments !== args) fail("tool_delta_mismatch", "upstream.output", 502);
        for (const [index, args] of responseArgs) {
          const item = (final.completion.raw as Obj[])[index];
          if (item?.type !== "function_call" || item.arguments !== args) fail("tool_delta_mismatch", "upstream.output", 502);
          argumentsObject(args, "upstream.arguments");
        }
        const expected = checkText(final, seen);
        if (!seen && expected) yield { text: expected };
        yield { finished: final }; terminal = true; break;
      } else if (["response.failed", "response.incomplete", "response.cancelled"].includes(d.type)) {
        fail("upstream_incomplete", "upstream.stream", 502);
      } else if (!["response.created", "response.in_progress", "response.output_item.added", "response.output_item.done",
        "response.content_part.added", "response.content_part.done", "response.output_text.done", "response.refusal.done",
        "response.function_call_arguments.done", "response.reasoning_summary_part.added", "response.reasoning_summary_part.done",
        "response.reasoning_summary_text.delta", "response.reasoning_summary_text.done", "ping"].includes(d.type)) {
        fail("unsupported_stream_event", "upstream.stream", 502);
      }
    }
    if (Buffer.byteLength(seen) + Buffer.byteLength(reasoning) > MAX_OUTPUT) fail("output_too_large", "upstream.stream", 502);
  }
  if (!terminal) fail("upstream_stream_truncated", "upstream.stream", 502);
  if (type === "chat_completions") {
    const indices = [...calls.keys()].sort((a, b) => a - b);
    if (indices.some((n, i) => n !== i)) fail("tool_index_gap", "upstream.tool_calls", 502);
    const raw: Obj = { role: "assistant", content: content || null,
      ...(calls.size ? { tool_calls: indices.map(i => calls.get(i)) } : {}),
      ...(reasoning ? { reasoning_content: reasoning } : {}), ...(refusal ? { refusal } : {}) };
    const final = finish(chatCompletion(raw), used, reason, type, tools);
    checkText(final, seen);
    yield { finished: final };
  }
}
