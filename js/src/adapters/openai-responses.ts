/** OpenAI Responses adapter (POST {base}/responses). */
import type { RoleSpec } from "../config.js";
import { authHeaders, ensureOk, parseArgs, send, sse, wrapNetworkError } from "../http.js";
import type { CallOptions, ChatResponse, Message, StreamChunk, Tool, ToolCall, Usage } from "../types.js";
import { emptyChunk, endpointFor, type Adapter, type AdapterDeps } from "./base.js";

const LABEL = "OpenAI Responses endpoint";

export function messagesToResponsesInput(messages: Message[]): unknown[] {
  const out: unknown[] = [];
  for (const m of messages) {
    if (m.role === "tool") {
      out.push({ type: "function_call_output", call_id: m.toolCallId, output: m.content ?? "" });
      continue;
    }
    for (const c of m.toolCalls ?? []) out.push({ type: "function_call", call_id: c.id, name: c.name, arguments: JSON.stringify(c.arguments) });
    if (m.content || !m.toolCalls?.length) out.push({ role: m.role, content: m.content ?? "" });
  }
  return out;
}

const toolsToResponses = (tools: Tool[]) => tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters }));

function callFromItem(item: any): ToolCall {
  return { id: item.call_id ?? item.id ?? "", name: item.name ?? "", arguments: parseArgs(item.arguments) };
}

function usageOf(u: any): Usage {
  return u ? { inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0 } : {};
}

function outputText(data: any): string {
  if (typeof data.output_text === "string") return data.output_text; // some gateways add it
  let s = "";
  for (const item of data.output ?? []) {
    if (item.type !== "message") continue;
    for (const part of item.content ?? []) if (part.type === "output_text" && typeof part.text === "string") s += part.text;
  }
  return s;
}

export class OpenAIResponsesAdapter implements Adapter {
  private url: string;
  constructor(private role: RoleSpec, private deps: AdapterDeps = {}) {
    this.url = endpointFor(role);
  }

  private payload(messages: Message[], opts: CallOptions, stream: boolean): string {
    const body: Record<string, unknown> = { ...this.role.params, ...opts.params, model: this.role.model, input: messagesToResponsesInput(messages) };
    if ("max_tokens" in body) {
      body.max_output_tokens = body.max_tokens;
      delete body.max_tokens;
    }
    if (opts.tools?.length) body.tools = toolsToResponses(opts.tools);
    if (stream) body.stream = true;
    else if (opts.responseFormat?.type === "json_object") body.text = { format: { type: "json_object" } };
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
    const toolCalls = (data.output ?? []).filter((i: any) => i.type === "function_call").map(callFromItem);
    const finishReason = toolCalls.length ? "tool_use" : data.status === undefined || data.status === "completed" ? "stop" : "other";
    return { content: outputText(data), toolCalls, finishReason, usage: usageOf(data.usage), raw: data };
  }

  async *stream(messages: Message[], opts: CallOptions = {}): AsyncGenerator<StreamChunk> {
    const res = await this.post(messages, opts, true);
    let sawCall = false;
    try {
      for await (const ev of sse(res)) {
        let j: any;
        try {
          j = JSON.parse(ev.data);
        } catch {
          continue;
        }
        if (j.type === "response.output_text.delta") {
          yield { ...emptyChunk(), deltaText: j.delta ?? "", raw: j };
        } else if (j.type === "response.output_item.done" && j.item?.type === "function_call") {
          sawCall = true;
          yield { ...emptyChunk(), deltaToolCall: callFromItem(j.item), raw: j };
        } else if (j.type === "response.completed") {
          yield { ...emptyChunk(), finishReason: sawCall ? "tool_use" : "stop", usage: usageOf(j.response?.usage), raw: j };
        } else if (j.type === "response.failed" || j.type === "error") {
          wrapNetworkError(new Error(j.response?.error?.message ?? j.message ?? "stream failed"), LABEL + " stream");
        }
      }
    } catch (e) {
      wrapNetworkError(e, LABEL + " stream");
    }
  }
}
