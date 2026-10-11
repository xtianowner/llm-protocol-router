# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-10-11

### Added
- **Cherry Studio-style provider config.** Provider fields `type` (one field: `chat_completions | responses | anthropic`),
  `name` (display name, defaults to the id) and `models` (optional model-ID list). The legacy `protocol` + `api` form keeps loading
  and resolves to the identical request URL; a `type` that contradicts `protocol`/`api` raises `ConfigError`.
  `ProviderSpec` gains `display_name`, `models`, `api_type` and `endpoint()`.
- `resolve_endpoint(type, base_url, kind="chat"|"models")`: the single implementation of the final request URL
  (no automatic `/v1`; Anthropic appends `v1/`). `requires_key_reentry(old_url, new_url)`: true when protocol, host or port changed.
- `probe(provider, model)` (one minimal request) and `list_models(provider)` with stable, human-readable error codes
  (`ConnectionCheckError.code`); key-bearing requests never follow redirects and keys never appear in errors.
- `conformance/endpoints.json` (53 endpoint vectors + models-URL and key-reentry vectors) and `conformance/probe-errors.json`,
  shared by the Python and Node test suites; Python additionally replays the vectors against the real OpenAI/Anthropic SDKs.
- **Node/TypeScript port** in `js/` (ESM, Node >= 20, one dependency `yaml`): same `models.yaml`, three adapters, chat / stream /
  tools / JSON output, `resolveEndpoint` / `probe` / `listModels` / `requiresKeyReentry`.
- `docs/settings-page-spec.md`: standard spec for the "Model services / Default models" settings pages.

### Changed
- Template `models.yaml` uses `type:`; the `deepseek` provider now uses `chat_completions` (it was set to `responses` in 0.3.0).
- SKILL.md and AGENTS.md cover both Python and Node.

## [0.3.0] - 2026-09-03

- Add OpenAI Responses API adapter (`api: responses`) alongside explicit Chat Completions compatibility.
- Validate provider protocol and API shape independently; Anthropic providers remain on Messages.

## [0.2.0] - 2026-07-11

### Changed
- **Per-role lazy validation of environment gaps.** `load_config` no longer raises when a
  provider's API key env var or `${VAR}` in `base_url`/`extra_headers` is unset; the gap is
  recorded on `ProviderSpec.config_error` and raised only when a role bound to that provider
  is actually used (`ChatClient` construction). Previously a single unconfigured provider
  column bricked every role in a multi-provider config (e.g. dual OpenAI+Anthropic columns
  with only one key filled). Structural YAML errors (missing sections/fields, invalid
  protocol, malformed placeholders) still raise eagerly at load time.

### Added
- `MissingEnvVarError` (subclass of `ConfigError`) distinguishing environment-state gaps
  from structural config errors; exported from the package root.

## [0.1.0] - 2026-05-11

### Added
- Unified `ChatClient` Python interface with role-based model selection.
- `OpenAICompatAdapter` for any endpoint speaking the `/v1/chat/completions` protocol
  (OpenAI, Azure, DeepSeek, Qwen, Moonshot, OpenRouter, vLLM, Ollama, custom gateways).
- `AnthropicCompatAdapter` for any endpoint speaking the `/v1/messages` protocol
  (Anthropic, AWS Bedrock, GCP Vertex, OpenRouter, vendor-provided Anthropic-compatible endpoints).
- Capabilities: chat, streaming, tool use, structured output (OpenAI-side `response_format`).
- Configuration via `.env` (secrets) + `models.yaml` (role → provider+model mapping).
- Project scaffolding via the `llm-protocol-router init` CLI, which copies the
  packaged templates (`.env.example`, `models.yaml`) into the current directory
  and appends `.env` to `.gitignore`. Templates ship inside the package at
  `src/llm_protocol_router/templates/` (the repo-root `templates/` directory is
  removed); curl-from-GitHub remains a documented fallback.
- `examples/hello_ai.py` runnable example.
- Dual agent delivery for one-shot integration into new projects: a Claude Code
  plugin (`.claude-plugin/plugin.json` + bundled skill, listed in
  `marketplace.json`) and a Codex `AGENTS.md` playbook, kept in sync.
- `finish_reason` normalized to a unified vocabulary
  (`stop` / `tool_use` / `length` / `content_filter` / `other`) across both
  protocols.
- Streaming now reports token `usage` on the final chunk.
- Bilingual (中文 / English) user-facing error messages.
- Test suite covering config edge cases, both adapter conversions,
  client dispatch, repo layout integrity (count tracked via the CI badge).

> 0.1.0 has not been published to PyPI yet. The items above reflect the package
> as it ships from `main`; install with
> `pip install git+https://github.com/xtianowner/llm-protocol-router.git`.

[Unreleased]: https://github.com/xtianowner/llm-protocol-router/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/xtianowner/llm-protocol-router/releases/tag/v0.1.0
