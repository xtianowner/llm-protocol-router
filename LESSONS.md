# Design Lessons / Rejected Alternatives

Every time we discard a design, we leave a note here: what we tried, why it didn't work, what we picked instead. Goal: prevent re-litigating the same decisions.

---

## 1. Adapters split by **protocol**, not by vendor

**Tried**: one adapter per provider (`OpenAIAdapter` / `AnthropicAdapter` / `DeepSeekAdapter` / `BedrockAdapter` / `ZhipuAdapter` / …).

**Why not**:
- N providers means N adapters with ~90% duplicated logic.
- A single vendor often ships **both** protocols (Moonshot, Zhipu, OpenRouter, custom gateways) — by-vendor naming collides.
- Adding "run Claude on Bedrock" or "self-hosted vLLM" forces a new adapter for no real reason.

**Adopted**: split by **wire protocol shape** — `OpenAICompatAdapter` / `AnthropicCompatAdapter`. Any provider that speaks one of the two drops in via `base_url` + `api_key`. No code, no PR.

---

## 2. Don't put LiteLLM underneath

**Tried**: use LiteLLM as the bottom transport and write only a thin wrapper.

**Why not**:
- Heavy extra dependency; we'd inherit every provider-adapter bug in their 100+ adapter zoo.
- LiteLLM's unified schema leans OpenAI-style — Anthropic content blocks / `tool_use` structure get flattened, exactly the detail we want to preserve.
- Long-term we're locked to LiteLLM's release cadence.

**Adopted**: use `openai` SDK and `anthropic` SDK directly as the transport for their respective protocols. ~500 lines of hand-written adaptation, fully under our control.

---

## 3. Don't hardcode model IDs in code

**Tried**: constructor takes `model="claude-opus-4-8"` directly.

**Why not**:
- Swapping models means touching business code — every PR carries unrelated diffs.
- Different environments (dev vs prod, cheap model vs strong model) need conditional branches everywhere.
- Violates the core promise of being able to swap models freely.

**Adopted**: code only writes `ChatClient(role="reasoning")`; model IDs live in `models.yaml` under `roles.<role>.model`. Swap = one YAML line.

---

## 4. Don't store API keys in YAML

**Tried**: write `api_key: sk-xxx` directly in `models.yaml`.

**Why not**:
- YAML goes into git → keys leak.
- Multi-environment (dev / prod) requires maintaining parallel YAMLs.

**Adopted**: YAML may only specify `api_key_env: SOME_VAR`; the library reads from the environment at runtime. Non-secret fields support `${VAR}` substitution.

---

## 5. dict-form messages must carry `tool_calls`

**Tried**: when coercing `dict → Message`, only read `role` / `content` / `tool_call_id`.

**Why not**:
- The cheat-sheet style recommends dict-form messages, and a tool-use loop's second turn looks like `{"role":"assistant","tool_calls":[...]}`.
- Silently dropping `tool_calls` makes downstream adapters see an assistant message with no tool calls — the model appears to "forget" it just requested a tool. No error, just behavioral drift. Hard to debug.

**Adopted**: `_coerce_messages` explicitly reads `tool_calls`, converts each entry to `ToolCall` (accepts either `ToolCall` instances or `dict` shape). Non-conforming entries raise `TypeError` rather than failing silently.

---

## 6. Dual agent delivery: a Claude Code skill *and* a Codex `AGENTS.md`

**Tried**: ship integration guidance for one agent only (the Claude Code skill).

**Why not**:
- The two dominant coding agents read different files — Claude Code loads a packaged skill/plugin, Codex reads a repo-root `AGENTS.md`. Supporting one strands users of the other.
- A single canonical doc in one agent's format isn't discoverable by the other.

**Adopted**: maintain both — `skills/llm-protocol-router/SKILL.md` (Claude Code) and `AGENTS.md` (Codex) — carrying the *same* playbook (protocol model, role/`models.yaml` convention, escape hatch, `init`-then-fill-`.env` flow). They must be kept in sync; treat one drifting from the other as a bug.

---

## 7. Installable plugins need a `marketplace.json`

**Tried**: ship only `.claude-plugin/plugin.json` and tell users to point Claude Code at the repo.

**Why not**:
- Claude Code's `/plugin install` resolves plugins through a marketplace manifest; a bare `plugin.json` isn't directly installable.
- Without it the documented `/plugin install llm-protocol-router` command simply fails.

**Adopted**: add a repo-root `marketplace.json` listing this plugin, so the real two-step works: `/plugin marketplace add xtianowner/llm-protocol-router` then `/plugin install llm-protocol-router`.

---

## 8. Templates ship as package data + an `init` CLI, not curl

**Tried**: keep `.env.example` / `models.yaml` in a repo-root `templates/` dir and have users `curl` them from GitHub.

**Why not**:
- `pip install` users never get the repo, so the templates aren't on disk after install — curl couples scaffolding to network + a hardcoded `raw.githubusercontent.com` path.
- The templates and the installed code can drift to different versions.

**Adopted**: move templates *inside* the package (`src/llm_protocol_router/templates/`), ship them via package-data, and add a `llm-protocol-router init` console entry point that copies them into the cwd (via `importlib.resources`) and appends `.env` to `.gitignore`. curl-from-GitHub stays only as a documented fallback, now pointing at the in-package path.

---

## 9. No retry / no async / no logging — don't double-wrap the SDK

**Tried**: bake retry/backoff, an async API, and structured logging into the router.

**Why not**:
- The `openai` and `anthropic` SDKs already implement retries, timeouts, and async clients. Wrapping them means two competing retry policies, duplicated backoff, and surprising interactions.
- Logging policy is the caller's concern; emitting our own clutters their telemetry and risks leaking prompt content.
- Every such feature widens the surface area we promised to keep tiny.

**Adopted**: stay synchronous and side-effect-free. Callers who need retry/async reach the underlying client through the escape hatch (`client.adapter.client`) and use the SDK's own facilities. Consistent with this, **streaming has no retry** (a half-consumed stream can't be safely replayed) and token `usage` is surfaced on the final chunk rather than reconstructed by us.

---

## 10. Normalize `finish_reason` to a unified vocabulary

**Tried**: pass each protocol's raw stop reason straight through (`end_turn`, `max_tokens`, `tool_calls`, `length`, …).

**Why not**:
- Callers writing protocol-agnostic code would have to branch on vendor-specific strings — re-introducing the vendor coupling the library exists to remove.

**Adopted**: map both protocols onto one vocabulary — `stop | tool_use | length | content_filter | other`. OpenAI's `tool_calls`/`function_call` and Anthropic's `tool_use` both become `tool_use`; `max_tokens`/`length` → `length`; unknown/novel reasons fall through to `other` so new values never break callers.

---

## 11. Bilingual error messages for a globally-marketed package

**Tried**: English-only exception messages.

**Why not**:
- The project is documented in both English and Chinese and targets both audiences; an English-only `ConfigError`/`ProviderError` is opaque to half the intended users.

**Adopted**: user-facing exception messages are `中文 / English` in one string (e.g. `f"找不到配置文件 {p} / Config file not found: {p}"`). Each keeps a stable English fragment so docs and tests can match on it. Source docstrings stay as-is.

---

## 12. Validate environment gaps lazily, per role actually used — never eagerly across all providers

**Tried**: `load_config` eagerly required every provider's API key env var (and `${VAR}` in `base_url`) to be set — first for all providers, later relaxed to "providers referenced by any role".

**Why not**:
- Multi-provider configs are the library's flagship use case (dual OpenAI + Anthropic columns). With eager validation, one unconfigured column bricks **every** role: jingdu (精读平台) had a fully configured OpenAI relay for `fast`, yet `ChatClient(role="fast")` died with `ANTHROPIC_API_KEY 未设置` because `reasoning` referenced the other, not-yet-configured column. Partial configuration is a normal, expected state during setup — it must degrade per-role, not globally.

**Adopted** (0.2.0): environment-state gaps (missing key env var, unset `${VAR}` in `base_url`/`extra_headers`) are recorded on `ProviderSpec.config_error` at load and raised as `MissingEnvVarError` only when a role bound to that provider is actually constructed. Structural YAML errors (missing sections/fields, invalid protocol, malformed placeholders) still raise eagerly — authoring mistakes must fail fast; environment state must fail lazily.
