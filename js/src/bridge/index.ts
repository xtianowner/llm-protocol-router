import { randomUUID } from "node:crypto";
import type { ProviderSpec } from "../config.js";
import { resolveEndpoint } from "../endpoints.js";
import { authHeaders, send, type FetchLike } from "../http.js";
import { encodeCarrier, type UpstreamType } from "./replay.js";
import { SessionHistory, type SessionHistoryOptions } from "./history.js";
import { planRequest, type Models, type RequestPlan } from "./request.js";
import { jsonCompletion, streamCompletion, type Finished, type Piece } from "./upstream.js";
import { BridgeError, clone, errorBody, fail, integer, MAX_OUTPUT, object, parseJson, type Obj } from "./validation.js";
export { BridgeError } from "./validation.js";

export interface MessagesBridgeOptions {
  provider: ProviderSpec;
  models: Models;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  history?: SessionHistoryOptions;
}
export interface MessagesBridge {
  messages(body: unknown, options?: { signal?: AbortSignal }): Promise<Response>;
  dispose(): Promise<void>;
}
const encoder = new TextEncoder();
const eventBytes = (type: string, value: Obj = {}) => encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
const jsonResponse = (body: Obj, status = 200) => new Response(JSON.stringify(body), { status,
  headers: { "content-type": "application/json", "cache-control": "no-store", "x-should-retry": "false" } });
function aborted(signal: AbortSignal): never {
  fail(signal.reason instanceof BridgeError ? signal.reason.code : "request_aborted", "$", 408);
}
function wait<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { p.catch(() => {}); aborted(signal); }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new BridgeError(signal.reason instanceof BridgeError ? signal.reason.code : "request_aborted", "$", 408));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
// A streaming byte budget before the shared SSE parser prevents unbounded frames.
// Cancellation is wired to the actual upstream reader, not just a helper function.
function bounded(res: Response, signal: AbortSignal): Response {
  if (!res.body) fail("empty_upstream_body", "upstream", 502);
  const reader = res.body.getReader(); let total = 0, done = false;
  const cancel = () => { if (!done) void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const finish = () => { done = true; signal.removeEventListener("abort", cancel); reader.releaseLock(); };
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const value = await wait(reader.read(), signal);
        if (value.done) { finish(); controller.close(); return; }
        total += value.value.byteLength;
        if (total > MAX_OUTPUT) fail("upstream_body_too_large", "upstream", 502);
        controller.enqueue(value.value);
      } catch (e) {
        await reader.cancel().catch(() => {}); finish(); controller.error(e);
      }
    },
    async cancel() { await reader.cancel().catch(() => {}); if (!done) finish(); },
  }, { highWaterMark: 1 }), { status: res.status, headers: res.headers });
}
function message(plan: RequestPlan, final: Finished, id: string): Obj {
  return { id, type: "message", role: "assistant", model: plan.model,
    content: [encodeCarrier(final.completion, plan.bound), ...final.completion.visible],
    stop_reason: final.stop, stop_sequence: null, usage: final.usage };
}
type TerminalEvent = { bytes: Uint8Array; final: Finished; carrier: Obj };
async function* messagesEvents(upstream: Response, plan: RequestPlan, type: UpstreamType, id: string, signal: AbortSignal): AsyncGenerator<Uint8Array | TerminalEvent> {
  // Empty usage means unknown so far, NOT a fabricated zero-token invoice.
  yield eventBytes("message_start", { message: { id, type: "message", role: "assistant", model: plan.model, content: [], stop_reason: null, stop_sequence: null, usage: {} } });
  const iter = streamCompletion(upstream, type, plan.tools);
  let pending: Promise<IteratorResult<Piece, void>> | undefined;
  let textOpen = false, textIndex = -1, index = 0, complete = false;
  try {
    for (;;) {
      if (!pending) pending = iter.next();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ping = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 10000); timer.unref(); });
      let next;
      try { next = await wait(Promise.race([pending, ping]), signal); }
      finally { clearTimeout(timer); }
      if (next === null) { yield eventBytes("ping"); continue; }
      pending = undefined;
      if (next.done) break;
      if ("text" in next.value) {
        if (!textOpen) {
          textIndex = index++;
          yield eventBytes("content_block_start", { index: textIndex, content_block: { type: "text", text: "" } }); textOpen = true;
        }
        yield eventBytes("content_block_delta", { index: textIndex, delta: { type: "text_delta", text: next.value.text } });
      } else {
        const final = next.value.finished;
        // Keep the already-streamed text block open. Claude emits each completed
        // block as an assistant event and derives the final result from the last one.
        // Complete the carrier first, then the full text, without duplicating a delta
        // or buffering first text until the opaque replay envelope is available.
        // Validate the whole carrier before emitting any executable tool block.
        const carrier = encodeCarrier(final.completion, plan.bound);
        yield eventBytes("content_block_start", { index, content_block: carrier });
        yield eventBytes("content_block_stop", { index }); index++;
        if (textOpen) { yield eventBytes("content_block_stop", { index: textIndex }); textOpen = false; }
        for (const block of final.completion.visible.filter(b => b.type === "tool_use")) {
          yield eventBytes("content_block_start", { index, content_block: { ...block, input: {} } });
          yield eventBytes("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
          yield eventBytes("content_block_stop", { index }); index++;
        }
        yield eventBytes("message_delta", { delta: { stop_reason: final.stop, stop_sequence: null }, usage: final.usage });
        yield { bytes: eventBytes("message_stop"), final, carrier }; complete = true;
      }
    }
    if (!complete) fail("upstream_stream_truncated", "upstream.stream", 502);
  } finally {
    // If an upstream read is pending, cancellation of the bounded body unblocks it.
    pending?.catch(() => {});
    // Returning from an async generator cannot interrupt its pending reader.read().
    // Release it through the upstream signal/body; do not await a non-cooperative iterator here.
    void iter.return(undefined).catch(() => {});
  }
}
export function createMessagesBridge(options: MessagesBridgeOptions): MessagesBridge {
  const provider = { ...options.provider, extraHeaders: { ...options.provider.extraHeaders } };
  const models = clone(object(options.models, "models")) as Models;
  if (!["chat_completions", "responses"].includes(provider.type)) fail("unsupported_bridge_provider", "provider.type");
  const type = provider.type as UpstreamType;
  const endpoint = resolveEndpoint(type, provider.baseUrl);
  if (!endpoint || provider.configError || typeof provider.apiKey !== "string" || !provider.apiKey) fail("invalid_bridge_provider", "provider");
  if (!Object.keys(models).length) fail("empty_model_allowlist", "models");
  for (const model of Object.values(models)) {
    const value = object(model, "models");
    if (Object.keys(value).some(k => k !== "effort") || value.effort !== undefined && typeof value.effort !== "string") fail("invalid_model_options", "models");
  }
  const timeoutMs = integer(options.timeoutMs ?? 120000, "timeoutMs", 1, 600000);
  const history = options.history === undefined ? undefined : new SessionHistory(options.history);
  const active = new Set<{ controller: AbortController; close: () => void }>();
  let disposed = false;
  return {
    async messages(body, opts = {}) {
      let resource: { controller: AbortController; close: () => void } | undefined;
      let upstream: Response | undefined;
      try {
        if (disposed) fail("bridge_disposed", "$", 503);
        const plan = planRequest(body, type, endpoint, models, history);
        const controller = new AbortController();
        const onAbort = () => controller.abort(new BridgeError("request_aborted", "$", 408));
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        if (opts.signal?.aborted) {
          opts.signal.removeEventListener("abort", onAbort);
          onAbort(); aborted(controller.signal);
        }
        const timer = setTimeout(() => controller.abort(new BridgeError("upstream_timeout", "$", 408)), timeoutMs);
        timer.unref();
        let closed = false;
        const close = () => {
          if (closed) return; closed = true; clearTimeout(timer);
          opts.signal?.removeEventListener("abort", onAbort); controller.abort();
          if (upstream?.body && !upstream.body.locked) void upstream.body.cancel().catch(() => {});
          if (resource) active.delete(resource);
        };
        resource = { controller, close }; active.add(resource);
        controller.signal.addEventListener("abort", close, { once: true });
        let raw: Response;
        try {
          const requested = send(endpoint, { method: "POST", headers: authHeaders("openai", provider.apiKey, provider.extraHeaders),
            body: JSON.stringify(plan.payload), signal: controller.signal, timeoutMs, fetchImpl: options.fetchImpl });
          // Handle even a custom fetch that ignores AbortSignal and resolves late.
          requested.then(r => { if (closed) void r.body?.cancel().catch(() => {}); }, () => {});
          raw = await wait(requested, controller.signal);
        } catch (e) { if (e instanceof BridgeError) throw e; fail("upstream_network_error", "upstream", 502); }
        if (closed || controller.signal.aborted) {
          void raw.body?.cancel().catch(() => {}); aborted(controller.signal);
        }
        if (!raw.ok) {
          // A custom response's cancel() may never settle; the failure response and
          // lifecycle abort must not wait for untrusted upstream cleanup.
          void raw.body?.cancel().catch(() => {});
          fail(raw.status >= 300 && raw.status < 400 ? "upstream_redirect_refused" : "upstream_http_error", "upstream",
            raw.status === 429 ? 429 : raw.status >= 500 ? 502 : 400);
        }
        upstream = bounded(raw, controller.signal);
        const id = `msg_lpr_${randomUUID().replaceAll("-", "")}`;
        if (!plan.stream) {
          const text = await wait(upstream.text(), controller.signal);
          const final = jsonCompletion(parseJson(text, "upstream"), type, plan.tools);
          const completed = message(plan, final, id);
          const response = jsonResponse(completed);
          if (controller.signal.aborted) aborted(controller.signal);
          if (!disposed) history?.commit(plan.historyTrace, plan.bound, final, completed.content[0]);
          close(); return response;
        }
        if (!(raw.headers.get("content-type") ?? "").includes("text/event-stream")) fail("upstream_not_sse", "upstream", 502);
        const events = messagesEvents(upstream, plan, type, id, controller.signal);
        const stream = new ReadableStream<Uint8Array>({
          async pull(out) {
            try {
              // The generator may already hold a validated final tool batch. Check
              // both sides of every await, not just while reading upstream bytes.
              if (controller.signal.aborted) aborted(controller.signal);
              const next = await wait(events.next(), controller.signal);
              if (controller.signal.aborted) aborted(controller.signal);
              if (next.done) { close(); out.close(); }
              else if (next.value instanceof Uint8Array) out.enqueue(next.value);
              else {
                // Commit only after the terminal event enters the consumer queue,
                // never when the generator merely constructs/yields that event.
                out.enqueue(next.value.bytes);
                if (!disposed && !controller.signal.aborted) history?.commit(plan.historyTrace, plan.bound, next.value.final, next.value.carrier);
                close(); out.close(); void events.return(undefined).catch(() => {});
              }
            } catch (e) {
              // An error is the only event allowed after cancellation; no queued
              // tool arguments, block stops or normal message terminal may escape.
              const error = errorBody(controller.signal.aborted
                ? new BridgeError(controller.signal.reason instanceof BridgeError ? controller.signal.reason.code : "request_aborted", "$", 408)
                : e).body.error;
              close(); void events.return(undefined).catch(() => {});
              out.enqueue(eventBytes("error", { error })); out.close();
            }
          },
          cancel() { close(); void events.return(undefined).catch(() => {}); },
        // Do not prefetch an executable event ahead of consumer observation: the
        // caller may abort when it sees the preceding carrier/block boundary.
        }, { highWaterMark: 0 });
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-should-retry": "false" } });
      } catch (e) {
        resource?.close(); const error = errorBody(e); return jsonResponse(error.body, error.status);
      }
    },
    async dispose() { disposed = true; history?.dispose(); for (const resource of [...active]) resource.close(); },
  };
}
