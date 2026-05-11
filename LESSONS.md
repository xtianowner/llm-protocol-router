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

**Tried**: constructor takes `model="claude-opus-4-7"` directly.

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
