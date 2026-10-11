import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Start a fake provider. handler(req, body, res) → void. Returns {url, close, hits}. */
export async function fakeServer(handler) {
  const hits = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* ignore */ }
      hits.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, body, res);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

export const json = (res, obj, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
export const sseStream = (res, events) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const e of events) res.write((e.event ? `event: ${e.event}\n` : "") + `data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`);
  res.end();
};

export function project(yaml, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lpr-"));
  writeFileSync(join(dir, "models.yaml"), yaml);
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  return dir;
}

export const yamlFor = (type, base, extra = "") => `providers:
  p:
    type: ${type}
    base_url: ${base}
    api_key_env: LPR_TEST_KEY
${extra}
roles:
  reasoning:
    provider: p
    model: m1
    max_tokens: 64
`;
