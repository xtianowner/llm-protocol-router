/** OpenAI Chat Completions adapter (POST {base}/chat/completions). */
import type { RoleSpec } from "../config.js";
import { authHeaders, ensureOk, parseArgs, send, sse, wrapNetworkError } from "../http.js";
import type { CallOptions, ChatResponse, FinishReason, Message, StreamChunk, Tool, ToolCall } from "../types.js";
import { emptyChunk, endpointFor, type Adapter, type AdapterDeps } from "./base.js";

const FINISH: Record<string, FinishReason> = { stop: "stop", length: "length", tool_calls: "tool_use", content_filter: "content_filter", function_call: "tool_use" };
const finish = (r: string | null | undefined): FinishReason => FINISH[r ?? ""] ?? "other";
const LABEL = "OpenAI Chat Completions endpoint";

export function messagesToOpenAI(messages: Message[]): unknown[] {
  return messages.map((m) => {
    if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.content ?? "" };
    const d: Record<string, unknown> = { role: m.role, content: m.content ?? "" };
    if (m.toolCalls?.length) {
      d.tool_calls = m.toolCalls.map((tc) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: JSON.stringify(tc.arguments) } }));
      if (!m.content) d.content = null;
    }
    return d;
  });
}

export const toolsToOpenAI = (tools: Tool[]) =>
  tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));

export class OpenAIChatAdapter implements Adapter {
  private url: string;
  constructor(private role: RoleSpec, private deps: AdapterDeps = {}) {
    this.url = endpointFor(role);
  }

  private payload(messages: Message[], opts: CallOptions, stream: boolean): string {
    const body: Record<string, unknown> = { ...this.role.params, ...opts.params, model: this.role.model, messages: messagesToOpenAI(messages) };
    if (opts.tools?.length) body.tools = toolsToOpenAI(opts.tools);
    if (stream) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    } else if (opts.responseFormat) {
      body.response_format = opts.responseFormat;
    }
    return JSON.stringify(body);
  }

  private async post(messages: Message[], opts: CallOptions, stream: boolean): Promise<Response> {
    const p = this.role.provider;
    try {
      const res = await send(this.url, {
        method: "POST",
        headers: authHeaders("openai", p.apiKey, p.extraHeaders),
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
    const choice = data?.choices?.[0];
    if (!choice) wrapNetworkError(new Error("response has no choices"), LABEL);
    const msg = choice.message ?? {};
    const toolCalls: ToolCall[] = (msg.tool_calls ?? []).map((tc: any) => ({ id: tc.id, name: tc.function?.name, arguments: parseArgs(tc.function?.arguments) }));
    const u = data.usage;
    return {
      content: msg.content ?? "",
      toolCalls,
      finishReason: finish(choice.finish_reason),
      usage: u ? { inputTokens: u.prompt_tokens, outputTokens: u.completion_tokens } : {},
      raw: data,
    };
  }

  async *stream(messages: Message[], opts: CallOptions = {}): AsyncGenerator<StreamChunk> {
    const res = await this.post(messages, opts, true);
    const acc = new Map<number, { id: string | null; name: string | null; args: string }>();
    let finishReason: string | null = null;
    const flush = function* (): Generator<StreamChunk> {
      for (const idx of [...acc.keys()].sort((a, b) => a - b)) {
        const a = acc.get(idx)!;
        yield { ...emptyChunk(), deltaToolCall: { id: a.id ?? "", name: a.name ?? "", arguments: parseArgs(a.args) } };
      }
      acc.clear();
    };
    try {
      for await (const ev of sse(res)) {
        if (ev.data.trim() === "[DONE]") break;
        let j: any;
        try {
          j = JSON.parse(ev.data);
        } catch {
          continue;
        }
        if (j.usage) {
          yield* flush();
          yield { ...emptyChunk(), finishReason: finishReason ? finish(finishReason) : null, usage: { inputTokens: j.usage.prompt_tokens, outputTokens: j.usage.completion_tokens }, raw: j };
          continue;
        }
        const ch = j.choices?.[0];
        if (!ch) continue;
        const chunk = { ...emptyChunk(), raw: j };
        if (ch.delta?.content) chunk.deltaText = ch.delta.content;
        for (const tc of ch.delta?.tool_calls ?? []) {
          const a = acc.get(tc.index ?? 0) ?? { id: null, name: null, args: "" };
          if (tc.id) a.id = tc.id;
          if (tc.function?.name) a.name = tc.function.name;
          if (tc.function?.arguments) a.args += tc.function.arguments;
          acc.set(tc.index ?? 0, a);
        }
        if (ch.finish_reason) {
          finishReason = ch.finish_reason;
          yield* flush();
          chunk.finishReason = finish(ch.finish_reason);
        }
        if (chunk.deltaText || chunk.finishReason) yield chunk;
      }
    } catch (e) {
      wrapNetworkError(e, LABEL + " stream");
    }
  }
}
