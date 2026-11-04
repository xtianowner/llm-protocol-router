import { createHash } from "node:crypto";
import type { Binding } from "./replay.js";
import type { Finished } from "./upstream.js";
import { fail, integer, keys, object, stable, type Obj } from "./validation.js";

export interface SessionHistoryOptions { mode: "session"; maxEntries?: number; maxBytes?: number; ttlMs?: number; onMissing?: "refuse" | "visible" }
const digest = (value: unknown) => createHash("sha256").update(stable(value)).digest("hex");
export interface HistoryRecord { key: string; carrier: string; bound: Binding; stop: Finished["stop"]; created: number }
type Entry = { record: HistoryRecord; bytes: number };
type Tombstone = { reason: "expired" | "evicted" | "ambiguous"; bytes: number };

// Guard data is a side table keyed by the record key, never part of
// HistoryRecord: record bytes stay exactly as before, while a carrierless
// rebuild can still be correlated with the digest-only position of an
// already recorded completion.
type RecoveryGuard = { scope: string; type: string; endpoint: string; context: string; visible: string };

// Only digests of scope and visible request history survive planning. Tool input
// objects are data: do not recursively strip their cache_control or other keys.
export class HistoryTrace {
  private prefix: string;
  constructor(private scope: string, private bound: Binding, system: unknown) {
    this.prefix = digest({ system: system ?? null });
  }
  append(role: string, content: unknown): void { this.prefix = digest([this.prefix, { role, content }]); }
  key(visible: Obj[]): string { return digest([this.scope, this.bound.type, this.bound.endpoint, this.prefix, visible]); }
  /** Digest of the canonical conversation state before the pending completion. */
  get context(): string { return this.prefix; }
  /** Digest of the session scope this trace was opened for. */
  get scopeDigest(): string { return this.scope; }
}

export class SessionHistory {
  private entries = new Map<string, Entry>(); // insertion order is the live LRU
  private tombstones = new Map<string, Tombstone>();
  private readonly guards = new Map<string, RecoveryGuard>();
  private bytes = 0;
  private disabled = false;
  private disposed = false;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  readonly onMissing: "refuse" | "visible";
  constructor(options: SessionHistoryOptions) {
    const o = object(options, "$.history"); keys(o, ["mode", "maxEntries", "maxBytes", "ttlMs", "onMissing"], "$.history");
    if (o.mode !== "session") fail("unsupported_history_mode", "$.history.mode");
    if (o.onMissing !== undefined && o.onMissing !== "refuse" && o.onMissing !== "visible") fail("unsupported_history_on_missing", "$.history.onMissing");
    this.onMissing = o.onMissing ?? "refuse";
    this.maxEntries = integer(o.maxEntries ?? 256, "$.history.maxEntries", 1);
    this.maxBytes = integer(o.maxBytes ?? 32 * 1024 * 1024, "$.history.maxBytes", 1);
    this.ttlMs = integer(o.ttlMs ?? 8 * 60 * 60 * 1000, "$.history.ttlMs", 1);
  }
  trace(userId: unknown, bound: Binding, system: unknown): HistoryTrace | undefined {
    return typeof userId === "string" && userId.length ? new HistoryTrace(digest(userId), bound, system) : undefined;
  }
  private disable(): void { this.disabled = true; this.entries.clear(); this.tombstones.clear(); this.guards.clear(); this.bytes = 0; }
  private retire(key: string, reason: Tombstone["reason"]): void {
    const old = this.entries.get(key);
    if (old) { this.bytes -= old.bytes; this.entries.delete(key); }
    this.guards.delete(key);
    if (this.tombstones.has(key)) return;
    const bytes = Buffer.byteLength(JSON.stringify({ key, reason }));
    // Live entries and digest-only tombstones each have a count cap; both share
    // the byte budget. Tombstones NEVER expire/evict: losing one could turn a
    // previously ambiguous or evicted key into a misleading unique match.
    if (this.tombstones.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) { this.disable(); return; }
    this.tombstones.set(key, { reason, bytes }); this.bytes += bytes;
  }
  private prune(): void {
    const now = Date.now();
    for (const [key, { record }] of this.entries) {
      if (now - record.created >= this.ttlMs) this.retire(key, "expired");
      if (this.disabled) break;
    }
  }
  lookup(key: string | undefined, p: string, required = true): HistoryRecord | undefined {
    this.prune();
    const entry = key === undefined ? undefined : this.entries.get(key);
    if (!this.disposed && !this.disabled && entry) {
      this.entries.delete(key!); this.entries.set(key!, entry);
      return entry.record;
    }
    if (!required) return undefined;
    if (this.disposed || this.disabled) fail("history_recovery_disabled", p);
    if (key === undefined) fail("history_scope_missing", p);
    const tombstone = this.tombstones.get(key);
    fail(tombstone ? `history_${tombstone.reason}` : "history_not_found", p);
  }
  // A carrierless rebuild is only a policy-level fallback: it must not let a
  // request silently overwrite an already recorded completion at the same
  // position, nor replay a recorded completion under a different prefix. Scan
  // surviving guards for the exact bindings and fail on either correlation.
  checkRecovery(trace: HistoryTrace | undefined, bound: Binding, visible: Obj[], p: string): void {
    if (!trace) return;
    const visibleDigest = digest(visible);
    for (const guard of this.guards.values()) {
      if (guard.type !== bound.type || guard.endpoint !== bound.endpoint) continue;
      if (guard.context === trace.context) fail("history_context_conflict", p);
      if (guard.scope === trace.scopeDigest && guard.visible === visibleDigest) fail("history_content_conflict", p);
    }
  }
  commit(trace: HistoryTrace | undefined, bound: Binding, final: Finished, carrier: Obj): void {
    if (!trace || this.disposed || this.disabled) return;
    this.prune();
    if (this.disabled) return;
    const key = trace.key(final.completion.visible);
    if (this.tombstones.has(key)) return;
    const old = this.entries.get(key);
    if (old) {
      if (old.record.carrier !== carrier.data || old.record.stop !== final.stop) this.retire(key, "ambiguous");
      return; // An identical repeated completion is not a new candidate or TTL lease.
    }
    const record: HistoryRecord = { key, carrier: carrier.data, bound: { ...bound }, stop: final.stop, created: Date.now() };
    const bytes = Buffer.byteLength(JSON.stringify(record));
    while (this.entries.size && (this.entries.size >= this.maxEntries || this.bytes + bytes > this.maxBytes)) {
      this.retire(this.entries.keys().next().value!, "evicted");
      if (this.disabled) return;
    }
    if (this.bytes + bytes > this.maxBytes) { this.retire(key, "evicted"); return; }
    this.entries.set(key, { record, bytes }); this.bytes += bytes;
    this.guards.set(key, { scope: trace.scopeDigest, type: bound.type, endpoint: bound.endpoint, context: trace.context, visible: digest(final.completion.visible) });
  }
  dispose(): void { this.disposed = true; this.disable(); }
}
