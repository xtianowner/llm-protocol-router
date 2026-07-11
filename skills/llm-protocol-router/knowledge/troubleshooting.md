# Troubleshooting catalog

Expanded failure→fix list (superset of the table in `SKILL.md`). Error messages are bilingual `中文 / English`; match on the **stable English fragment** — that is what the code emits and what these rows key on.

## Config errors (`ConfigError`)

| English fragment | Cause | Fix |
|---|---|---|
| `Config file not found: models.yaml` | Step 2 not run; wrong cwd | `llm-protocol-router init`, or copy `models.yaml` to the project root and run from there |
| `Environment variable XXX is not set (referenced by config)` | `.env` missing the var, commented out, or never loaded | Ensure `.env` has `XXX=value` uncommented; confirm `.env` is loaded (the library reads it) |
| `Role 'reasoning' is not defined in models.yaml roles` | Called `ChatClient(role=...)` for a role with no `roles.<name>` block | Add the `roles.<name>` block, or use an existing role |
| (role points at) provider not defined | Role's `provider:` has no matching provider block | Define/uncomment the provider block the role references |

## Invalid protocol (`ConfigError`)

| English fragment | Cause | Fix |
|---|---|---|
| `provider ... has invalid protocol=...` | Provider's `protocol` is not `openai` or `anthropic` | Set `protocol: openai` or `protocol: anthropic` |

## Provider / network errors (`ProviderError`, carries `status_code`)

| English fragment | Cause | Fix |
|---|---|---|
| `endpoint call failed: ... 401` | Bad/missing API key | Check the `.env` key value for that provider |
| `endpoint call failed: ... 403` | Key lacks access to the model/region | Enable the model, or fix region (Bedrock/Vertex) |
| `endpoint call failed: ... 404` | Wrong `base_url` or model id | OpenAI-compatible endpoints usually end in `/v1`; verify the model id exists |
| `endpoint call failed: ... 429` | Rate limited / quota | Back off and retry (the library does not retry; build it on top) |
| `endpoint call failed: ... 400` (Anthropic, missing max_tokens) | Anthropic requires `max_tokens` | Pass an explicit `max_tokens` |
| `endpoint call failed: ... connection` | Local server (vLLM/Ollama/LM Studio) not running, or wrong port | Start the server; fix `base_url` host/port |

## Behavioral surprises (not exceptions)

| Symptom | Cause | Fix |
|---|---|---|
| `response_format` / JSON mode has no effect | Provider is on the Anthropic protocol (no JSON mode) | Constrain via prompt or a tool schema, or route the role to an OpenAI-protocol provider |
| Output truncated, `finish_reason == "length"` | Hit `max_tokens` | Raise `max_tokens` |
| Streaming: `finish_reason` / `usage` look empty mid-stream | They arrive only on the final chunk | Read them when `chunk.finish_reason` is non-`None` |
| Tool args are a string, not a dict | (Only if bypassing the adapter) OpenAI returns `arguments` as a JSON string | Use `ToolCall.arguments` (already parsed to a dict by the adapter) |
| `branch on resp.finish_reason` misses cases | Branching on raw provider strings | Branch on the unified vocabulary `stop \| tool_use \| length \| content_filter \| other` |
| Need caching / extended thinking / vision | Out of the unified surface by design | Use the escape hatch `client.adapter.client` (raw SDK) |

---

## New fixes (append below)

<!-- Append dated entries: <symptom> → <root cause> → <fix>. -->
