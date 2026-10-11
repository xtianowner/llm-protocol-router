import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatClient, ConfigError, loadConfig } from "../dist/index.js";
import { project, yamlFor } from "./helpers.mjs";

const tail = "    base_url: https://api.example.com/v1\n    api_key_env: LPR_TEST_KEY";

test("legacy protocol+api and new type resolve identically", () => {
  process.env.LPR_TEST_KEY = "k";
  const pairs = [
    ["    protocol: openai\n    api: chat_completions", "    type: chat_completions", "chat_completions"],
    ["    protocol: openai", "    type: chat_completions", "chat_completions"],
    ["    protocol: openai\n    api: responses", "    type: responses", "responses"],
    ["    protocol: anthropic\n    api: messages", "    type: anthropic", "anthropic"],
    ["    protocol: anthropic", "    type: anthropic", "anthropic"],
  ];
  for (const [legacy, nu, t] of pairs) {
    const load = (y) => loadConfig(project(`providers:\n  p:\n${y}\n${tail}\nroles:\n  reasoning:\n    provider: p\n    model: m\n`)).providers.p;
    const a = load(legacy), b = load(nu);
    assert.equal(a.protocol, b.protocol); assert.equal(a.api, b.api); assert.equal(a.type, t); assert.equal(b.type, t);
  }
});

test("name defaults to id; models list; ${VAR} expansion", () => {
  process.env.LPR_TEST_KEY = "k"; process.env.LPR_BASE = "https://gw.example.com/v1";
  const cfg = loadConfig(project(`providers:\n  p:\n    name: My GW\n    type: responses\n    base_url: \${LPR_BASE}\n    api_key_env: LPR_TEST_KEY\n    models: [a, b]\n  q:\n    type: anthropic\n    api_key_env: LPR_TEST_KEY\nroles:\n  reasoning:\n    provider: p\n    model: a\n`));
  assert.equal(cfg.providers.p.name, "My GW");
  assert.equal(cfg.providers.q.name, "q");
  assert.deepEqual(cfg.providers.p.models, ["a", "b"]);
  assert.equal(cfg.providers.p.baseUrl, "https://gw.example.com/v1");
});

test("invalid / conflicting type is a ConfigError", () => {
  process.env.LPR_TEST_KEY = "k";
  for (const body of ["    type: bogus", "    type: responses\n    protocol: anthropic", "    type: anthropic\n    api: responses", "    type: responses\n    api: chat_completions"]) {
    assert.throws(() => loadConfig(project(`providers:\n  p:\n${body}\n    api_key_env: LPR_TEST_KEY\nroles:\n  reasoning:\n    provider: p\n    model: m\n`)), ConfigError, body);
  }
});

test("lazy validation: a broken provider only fails the role that uses it", () => {
  process.env.LPR_TEST_KEY = "k"; delete process.env.LPR_MISSING_KEY; delete process.env.LPR_MISSING_BASE;
  const dir = project(`providers:
  ok:
    type: chat_completions
    base_url: https://api.example.com/v1
    api_key_env: LPR_TEST_KEY
  nokey:
    type: chat_completions
    base_url: https://api.example.com/v1
    api_key_env: LPR_MISSING_KEY
  nobase:
    type: chat_completions
    base_url: \${LPR_MISSING_BASE}
    api_key_env: LPR_TEST_KEY
roles:
  good: { provider: ok, model: m }
  bad1: { provider: nokey, model: m }
  bad2: { provider: nobase, model: m }
`);
  const config = loadConfig(dir);
  assert.ok(new ChatClient("good", { config }));
  assert.throws(() => new ChatClient("bad1", { config }), /LPR_MISSING_KEY/);
  assert.throws(() => new ChatClient("bad2", { config }), /LPR_MISSING_BASE/);
  assert.throws(() => config.role("nope"), ConfigError);
});

test("structure errors throw at load", () => {
  assert.throws(() => loadConfig(project(`providers:\n  p:\n    base_url: https://x.example.com\n    api_key_env: K\nroles:\n  r: { provider: p, model: m }\n`)), /protocol/);
  assert.throws(() => loadConfig(project(`providers:\n  p:\n    type: responses\nroles:\n  r: { provider: p, model: m }\n`)), /api_key_env/);
  assert.throws(() => loadConfig(project(yamlFor("responses", "https://x.example.com").replace("provider: p", "provider: zz"))), /undefined provider/);
});

test(".env is loaded without overriding existing env", async () => {
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const dir = project(yamlFor("responses", "https://x.example.com/v1"));
  delete process.env.LPR_TEST_KEY; process.env.LPR_OTHER = "keep";
  writeFileSync(join(dir, ".env"), 'LPR_TEST_KEY="from-dotenv"\nLPR_OTHER=overridden\n');
  const cfg = loadConfig(dir);
  assert.equal(cfg.providers.p.apiKey, "from-dotenv");
  assert.equal(process.env.LPR_OTHER, "keep");
});
