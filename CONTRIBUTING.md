# Contributing

Thanks for considering a contribution!

## Scope

This project is intentionally small. It does **one** thing: route a unified Python API to one of two LLM wire protocols (OpenAI-compatible chat completions, Anthropic-compatible messages). Before opening a PR, please check that your change fits this scope:

- ✅ Bug fixes in either adapter's request/response translation
- ✅ New test cases for edge behaviors
- ✅ Docs / type hints / refactors that don't expand the public surface
- ✅ New adapters for distinct **wire protocols** (e.g. Gemini's native protocol — *not* Gemini's OpenAI-compatible mode, which is already covered)
- ❌ Retry / fallback / multi-provider routing layers (build those on top)
- ❌ Vendor-specific helpers (e.g. "use the Bedrock SDK directly") — vendor is `base_url`
- ❌ Pulling in heavy dependencies (LiteLLM, Langchain, etc.)
- ❌ Anthropic-exclusive features in the unified abstraction (prompt caching, extended thinking, batch, citations) — use the SDK escape hatch instead

See `LESSONS.md` for designs we've already considered and rejected, along with reasons.

## Dev setup

```bash
git clone https://github.com/xtianowner/llm-protocol-router
cd llm-protocol-router
python -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"
pytest -xvs
```

The whole suite should pass with no API keys (everything is mocked); the live
count is whatever the [Tests badge](README.md) reports.

## PR checklist

- [ ] Tests added/updated and `pytest` is green
- [ ] `ruff check .` is clean
- [ ] If you changed public surface: update `README.md` + `CHANGELOG.md`
- [ ] If you rejected an alternative design: append to `LESSONS.md`
- [ ] No new dependencies (or justified in the PR description)

## Reporting bugs

Please include:

- Python version
- OS
- The `models.yaml` provider section that reproduces the issue (redact keys)
- Minimal code snippet
- Full traceback
