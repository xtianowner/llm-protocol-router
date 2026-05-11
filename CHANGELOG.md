# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-05-11

### Added
- Unified `ChatClient` Python interface with role-based model selection.
- `OpenAICompatAdapter` for any endpoint speaking the `/v1/chat/completions` protocol
  (OpenAI, Azure, DeepSeek, Qwen, Moonshot, OpenRouter, vLLM, Ollama, custom gateways).
- `AnthropicCompatAdapter` for any endpoint speaking the `/v1/messages` protocol
  (Anthropic, AWS Bedrock, GCP Vertex, OpenRouter, vendor-provided Anthropic-compatible endpoints).
- Capabilities: chat, streaming, tool use, structured output (OpenAI-side `response_format`).
- Configuration via `.env` (secrets) + `models.yaml` (role → provider+model mapping).
- Project scaffolding templates (`.env.example`, `models.yaml`, `examples/hello_ai.py`).
- Claude Code plugin entry (`.claude-plugin/plugin.json`) with bundled skill
  for one-shot integration into new projects.
- Test suite (52 cases) covering config edge cases, both adapter conversions,
  client dispatch, repo layout integrity.

[Unreleased]: https://github.com/xtianowner/llm-protocol-router/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/xtianowner/llm-protocol-router/releases/tag/v0.1.0
