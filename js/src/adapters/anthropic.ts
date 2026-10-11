/** Anthropic Messages adapter (POST {base}/v1/messages). */
import type { RoleSpec } from "../config.js";
import { authHeaders, ensureOk, parseArgs, send, sse, wrapNetworkError } from "../http.js";
import type { CallOptions, ChatResponse, FinishReason, Message, StreamChunk, Tool, ToolCall } from "../types.js";
import { emptyChunk, endpointFor, type Adapter, type AdapterDeps } from "./base.js";

const DEFAULT_MAX_TOKENS = 1024;
const LABEL = "Anthropic Messages endpoint";
const FINISH: Record<string, FinishReason> = { end_turn: "stop", max_tokens: "length", stop_sequence: "stop", tool_use: "tool_use", refusal: "content_filter", pause_turn: "other" };
const finish = (r: string | null | undefined): FinishReason => FINISH[r ?? ""] ?? "other";

export function splitSystem(messages: Message[]): { system: string | null; rest: Message[] } {
  const parts: string[] = [];
  const rest: Message[] = [];
  for (const m of messages) {
    if (m.role === "system") {
      if (m.content) parts.push(m.content);
    } else rest.push(m);
  }
  return { system: parts.length ? parts.join("\n\n") : null, rest };
}

export function messagesToAnthropic(messages: Message[]): unknown[] {
  const out: unknown[] = [];
  let toolBuf: unknown[] = [];
  const flush = () => {
    if (toolBuf.length) out.push({ role: "user", content: toolBuf });
    toolBuf = [];
  };
  for (const m of messages) {
    if (m.role === "tool") {
      toolBuf.push({ type: "tool_result", tool_use_id: m.toolCallId, content: m.content ?? "" });
      continue;
    }
    flush();
    const blocks: unknown[] = [];
    if (m.content) blocks.push({ type: "text", text: m.content });
    for (const tc of m.toolCalls ?? []) blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments });
    if (!blocks.length) continue;
    out.push({ role: m.role, content: blocks });
  }
  flush();
  return out;
}

const toolsToAnthropic = (tools: Tool[]) => tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));

export class AnthropicAdapter implements Adapter {
  private url: string;
  constructor(private role: RoleSpec, private deps: AdapterDeps = {}) {
    this.url = endpointFor(role);
  }

  private payload(messages: Message[], opts: CallOptions, stream: boolean): string {
    const { system, rest } = splitSystem(messages);
    const body: Record<string, unknown> = { ...this.role.params, ...opts.params };
    body.max_tokens ??= DEFAULT_MAX_TOKENS;
    body.model = this.role.model;
    body.messages = messagesToAnthropic(rest);
    if (system) body.system = system;
    if (opts.tools?.length) body.tools = toolsToAnthropic(opts.tools);
    if (stream) body.stream = true;
    // opts.responseFormat is ignored: the Messages API has no JSON mode (use a tool or a strict prompt)
    return JSON.stringify(body);
  }

  private async post(messages: Message[], opts: CallOptions, stream: boolean): Promise<Response> {
    const p = this.role.provider;
    try {
      const res = await send(this.url, {
        method: "POST",
        headers: authHeaders("anthropic", p.apiKey, p.extraHeaders),
        body: this.payload(messages, opts, stream),
        signal: opts.signal,
        timeoutMs: opts.timeoutMs,
        fetchImpl: this.deps.fetchImpl,
      });
      await ensureOk(res, LABEL);
      return res;
    } catch (e) {
      return wrapNetworkError(e, LABEL);
    }
  }

  async chat(messages: Message[], opts: CallOptions = {}): Promise<ChatResponse> {
    const res = await this.post(messages, opts, false);
    const data: any = await res.json().catch(() => wrapNetworkError(new Error("response is not JSON"), LABEL));
    let content = "";
    const toolCalls: ToolCall[] = [];
    for (const b of data.content ?? []) {
      if (b.type === "text") content += b.text;
      else if (b.type === "tool_use") toolCalls.push({ id: b.id, name: b.name, arguments: b.input ?? {} });
    }
    return {
      content,
      toolCalls,
      finishReason: finish(data.stop_reason),
      usage: { inputTokens: data.usage?.input_tokens ?? 0, outputTokens: data.usage?.output_tokens ?? 0 },
      raw: data,
    };
  }

  async *stream(messages: Message[], opts: CallOptions = {}): AsyncGenerator<StreamChunk> {
    const res = await this.post(messages, opts, true);
    let inputTokens = 0;
    let outputTokens = 0;
    let stopReason: string | null = null;
    const blocks = new Map<number, { type: string; id?: string; name?: string; json: string }>();
    try {
      for await (const ev of sse(res)) {
        let j: any;
        try {
          j = JSON.parse(ev.data);
        } catch {
          continue;
        }
        switch (j.type) {
          case "message_start":
            inputTokens = j.message?.usage?.input_tokens ?? 0;
            outputTokens = j.message?.usage?.output_tokens ?? 0;
            break;
          case "content_block_start":
            blocks.set(j.index, { type: j.content_block?.type, id: j.content_block?.id, name: j.content_block?.name, json: "" });
            break;
          case "content_block_delta": {
            const d = j.delta ?? {};
            if (d.type === "text_delta" && d.text) yield { ...emptyChunk(), deltaText: d.text, raw: j };
            else if (d.type === "input_json_delta") {
              const b = blocks.get(j.index);
              if (b) b.json += d.partial_json ?? "";
            }
            break;
          }
          case "content_block_stop": {
            const b = blocks.get(j.index);
            if (b?.type === "tool_use") yield { ...emptyChunk(), deltaToolCall: { id: b.id ?? "", name: b.name ?? "", arguments: parseArgs(b.json) }, raw: j };
            blocks.delete(j.index);
            break;
          }
          case "message_delta":
            stopReason = j.delta?.stop_reason ?? stopReason;
            outputTokens = j.usage?.output_tokens ?? outputTokens;
            if (j.usage?.input_tokens) inputTokens = j.usage.input_tokens;
            break;
          case "message_stop":
            yield { ...emptyChunk(), finishReason: finish(stopReason), usage: { inputTokens, outputTokens }, raw: j };
            break;
          case "error":
            wrapNetworkError(new Error(j.error?.message ?? "stream error"), LABEL + " stream");
        }
      }
    } catch (e) {
      wrapNetworkError(e, LABEL + " stream");
    }
  }
}
