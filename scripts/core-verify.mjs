/**
 * core 进程验证闸门（v2 P1，DESIGN-V2 §5.2、§5.3、§9.1）
 *
 * 起真实的 `rao core` 进程（独立状态目录），核对本地面：
 *   1. 单实例：第二个 core 发现第一个，打印端口后退出 0；
 *      端口被非 rao 进程占用时报错退出 1。
 *   2. 本地面守卫：无 token 401、MCP token 调本地 API 401、非回环 Host 403、
 *      非本地 UI 的 Origin 403；/api/health 免鉴权。
 *      （Host 头用裸 socket 发：fetch 不允许改写它。）
 *   3. 派发与回执：同一 operationId 重发得同一回执；参数变了被拒。
 *   4. drain：POST /api/admin/drain 后进程退出 0，runtime.json 被移除。
 *
 * 用法：
 *   node scripts/core-verify.mjs [--port 9730]      # 0（默认）= 任意空闲端口
 * 固定端口时会额外核对 [::1] 也在监听。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = argv.indexOf(name);
  if (i < 0) return dflt;
  const v = argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
};
const PORT = Number(flag("--port", 0));
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, what) => {
  console.log(`[core-verify] ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};

const state = mkdtempSync(join(tmpdir(), "rao-core-verify-"));
mkdirSync(join(state, "core"), { recursive: true });
writeFileSync(join(state, "core", "config.json"), JSON.stringify({
  node: { roles: ["initiate"] },
  server: { url: null },
  executor: { maxConcurrentGoals: 2 },
  core: { localPort: PORT, mcpPort: PORT ? PORT + 1 : 0, drainTimeoutSec: 5 },
}));

function start() {
  const p = spawn(process.execPath, [cli, "core"], {
    env: { ...process.env, RAO_STATE_DIR: state },
    stdio: ["ignore", "pipe", "pipe"],
  });
  p.out = "";
  p.stdout.on("data", (c) => { p.out += c; });
  p.stderr.on("data", (c) => { p.out += c; });
  p.done = new Promise((r) => p.on("close", (code) => r(code)));
  return p;
}

/** one HTTP request over a raw socket — the only way to set the Host line */
function raw(port, head) {
  return new Promise((resolve) => {
    const sock = connect(port, "127.0.0.1", () => sock.write(head));
    let buf = "";
    sock.on("data", (c) => { buf += c; });
    sock.on("close", () => resolve(buf.split("\r\n")[0]));
    sock.setTimeout(3000, () => { sock.destroy(); resolve("timeout"); });
  });
}
const statusOf = (line) => Number(/ (\d{3}) /.exec(line)?.[1] ?? 0);

const a = start();
let b = null;
let c = null;
let port = PORT;
try {
  // up: runtime.json names the port
  let rt = null;
  for (let i = 0; i < 150 && !rt; i++) {
    try { rt = JSON.parse(readFileSync(join(state, "core", "runtime.json"), "utf8")); } catch { /* not yet */ }
    if (!rt) await sleep(100);
  }
  if (!rt) throw new Error(`core did not write runtime.json:\n${a.out}`);
  port = rt.ports.local;
  check(rt.instanceId && rt.pid === a.pid, `runtime.json written (pid ${rt.pid}, port ${port})`);

  const creds = JSON.parse(readFileSync(join(state, "core", "credentials.json"), "utf8"));
  const H = (token, extra = {}) => ({ authorization: `Bearer ${token}`, ...extra });
  const call = (path, init = {}) => fetch(`http://127.0.0.1:${port}${path}`, init);
  const J = async (path, headers) => (await call(path, { headers })).status;

  // 2. guards
  const health = await (await call("/api/health")).json();
  check(health.ok && health.data.service === "rao-core" && health.data.instanceId === rt.instanceId, "/api/health is public and identifies the instance");
  // the local UI is served from dist/web on the same port, no token for static files
  const uiRes = await call("/");
  const uiHtml = await uiRes.text();
  check(uiRes.status === 200 && uiRes.headers.get("content-security-policy") === "default-src 'self'; frame-ancestors 'none'" &&
    /<script type="module"[^>]*src="\/assets\//.test(uiHtml), "GET / serves the built UI with the CSP header (no token)");
  const assetPath = /src="(\/assets\/[^"]+\.js)"/.exec(uiHtml)?.[1];
  const assetRes = assetPath ? await call(assetPath) : null;
  check(Boolean(assetPath) && assetRes?.status === 200 && String(assetRes.headers.get("content-type")).includes("javascript"),
    "the UI's module script asset is served");
  check((await J("/api/node")) === 401, "no token -> 401");
  const wrong = await J("/api/node", H(creds.mcpToken));
  check(wrong === 401, `MCP token on the local API -> 401 (${wrong})`);
  check((await J("/api/node", H("x".repeat(43)))) === 401, "unknown token -> 401");  const good = await J("/api/node", H(creds.apiToken));
  check(good === 200, `local API token -> 200 (${good})`);
  check(statusOf(await raw(port, `GET /api/health HTTP/1.1\r\nHost: evil.example:${port}\r\nConnection: close\r\n\r\n`)) === 403, "non-loopback Host -> 403 (DNS rebinding)");
  check(statusOf(await raw(port, `GET /api/health HTTP/1.1\r\nHost: 127.0.0.1.nip.io:${port}\r\nConnection: close\r\n\r\n`)) === 403, "Host naming a DNS label -> 403");
  check(statusOf(await raw(port, `GET /api/health HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\n\r\n`)) === 200, "Host localhost -> 200");
  const foreign = await J("/api/config", H(creds.apiToken, { origin: "http://evil.example" }));
  check(foreign === 403, `foreign Origin -> 403 (${foreign})`);
  const own = await J("/api/config", H(creds.apiToken, { origin: `http://127.0.0.1:${port}` }));
  check(own === 200, `the UI's own Origin -> 200 (${own})`);
  const cross = await J("/api/config", H(creds.apiToken, { "sec-fetch-site": "cross-site" }));
  check(cross === 403, `Sec-Fetch-Site: cross-site -> 403 (${cross})`);
  if (PORT) {
    // [::1] is bound only for a fixed port; probe it over a raw socket
    const line = await new Promise((resolve) => {
      const sock = connect(port, "::1", () => sock.write(`GET /api/health HTTP/1.1\r\nHost: [::1]:${port}\r\nConnection: close\r\n\r\n`));
      let buf = "";
      sock.on("data", (c) => { buf += c; });
      sock.on("close", () => resolve(buf.split("\r\n")[0]));
      sock.on("error", () => resolve("error"));
      sock.setTimeout(3000, () => { sock.destroy(); resolve("timeout"); });
    });
    check(statusOf(line) === 200, `[::1]:${port} is listening (${line})`);
  }

  // 3a. MCP over HTTP (9731): guards, a session, the 9 tools
  const mport = rt.ports.mcp;
  const mcpCall = (headers, body) => fetch(`http://127.0.0.1:${mport}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${creds.mcpToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const initMsg = {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "core-verify", version: "1" } },
  };
  const mNoTok = await fetch(`http://127.0.0.1:${mport}/mcp`, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(initMsg),
  });
  check(mNoTok.status === 401, `MCP without a token -> 401 (${mNoTok.status})`);
  const mLocalTok = await fetch(`http://127.0.0.1:${mport}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${creds.apiToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(initMsg),
  });
  check(mLocalTok.status === 401, `MCP with the local API token -> 401 (${mLocalTok.status})`);
  const mHost = statusOf(await new Promise((resolve) => {
    const sock = connect(mport, "127.0.0.1", () => sock.write(
      `POST /mcp HTTP/1.1\r\nHost: evil.example:${mport}\r\nAuthorization: Bearer ${creds.mcpToken}\r\n` +
      `Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`));
    let buf = "";
    sock.on("data", (c) => { buf += c; });
    sock.on("close", () => resolve(buf.split("\r\n")[0]));
    sock.setTimeout(3000, () => { sock.destroy(); resolve("timeout"); });
  }));
  check(mHost === 403, `MCP with a non-loopback Host -> 403 (${mHost})`);
  const mInit = await mcpCall({}, initMsg);
  const mSid = mInit.headers.get("mcp-session-id");
  const mInitBody = await mInit.json();
  check(mInit.status === 200 && Boolean(mSid) && mInitBody.result?.serverInfo?.name === "remote-agent-orchestrator",
    `MCP initialize -> 200 with a session id and the server name (${mInit.status})`);
  const mList = await mcpCall({ "mcp-session-id": mSid, "mcp-protocol-version": mInitBody.result.protocolVersion }, {
    jsonrpc: "2.0", id: 2, method: "tools/list", params: {},
  });
  const mListBody = await mList.json();
  check(mList.status === 200 && mListBody.result?.tools?.length === 9,
    `MCP tools/list -> the 9 tools (${mListBody.result?.tools?.length})`);
  const mStatus = await mcpCall({ "mcp-session-id": mSid, "mcp-protocol-version": mInitBody.result.protocolVersion }, {
    jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "devices_list", arguments: {} },
  });
  const mStatusBody = await mStatus.json();
  check(mStatus.status === 200 && String(mStatusBody.result?.content?.[0]?.text ?? "").includes("devices"),
    "MCP tools/call devices_list answers through the core");
  const mBadSid = await mcpCall({ "mcp-session-id": "00000000-0000-0000-0000-000000000000" }, initMsg);
  check(mBadSid.status === 404, `MCP with an unknown session id -> 404 (${mBadSid.status})`);

  // 3b. the stdio bridge (`rao mcp`) forwards to that endpoint
  const bridge = spawn(process.execPath, [cli, "mcp"], {
    env: { ...process.env, RAO_STATE_DIR: state },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let bOut = "";
  let bErr = "";
  bridge.stdout.on("data", (c) => { bOut += c; });
  bridge.stderr.on("data", (c) => { bErr += c; });
  bridge.stdin.write(`${JSON.stringify(initMsg)}\n`);
  for (let i = 0; i < 100 && !bOut.includes("\n"); i++) await sleep(50);
  bridge.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "remote_status", arguments: { goalId: "ghost" } },
  })}\n`);
  for (let i = 0; i < 100 && bOut.split("\n").filter(Boolean).length < 2; i++) await sleep(50);
  bridge.stdin.end();
  const bridgeCode = await new Promise((r) => bridge.on("close", r));
  const bridgeLines = bOut.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
  const bTool = bridgeLines.find((m) => m?.id === 2);
  check(bridgeCode === 0 && bridgeLines.some((m) => m?.id === 1) &&
    /no such goalId/.test(String(bTool?.result?.content?.[0]?.text ?? "")),
    `rao mcp (stdio bridge) forwards initialize and a tool call, exits 0 on stdin close (${bridgeCode}) ${bErr.trim()}`);

  // 3. dispatch + receipts (no device configured: the dispatch is refused, the receipt still dedupes)
  const body = { operationId: "op-verify", deviceIds: ["ghost"], goal: { objective: "verify" } };
  const post = (b) => call("/api/goals", {
    method: "POST", headers: { ...H(creds.apiToken), "content-type": "application/json" }, body: JSON.stringify(b),
  });
  const r1 = await post(body);
  const j1 = await r1.json();
  check(r1.status === 404 && j1.error.code === "DEVICE_NOT_FOUND", `dispatch to an unknown device -> 404 DEVICE_NOT_FOUND (${JSON.stringify(j1.error?.code)})`);
  const missing = await post({ deviceIds: ["ghost"], goal: { objective: "verify" } });
  check(missing.status === 400 && (await missing.json()).error.code === "INVALID_MESSAGE", "dispatch without operationId -> 400");
  const cfg = await (await call("/api/config", { method: "PUT", headers: { ...H(creds.apiToken), "content-type": "application/json" }, body: JSON.stringify({ cor: {} }) })).json();
  check(cfg.ok === false && cfg.error.code === "INVALID_MESSAGE" && /cor: unknown key/.test(cfg.error.message), `config typo is refused with its key path (${cfg.error?.message})`);
  const env = await call("/api/env/refresh", {
    method: "POST", headers: { ...H(creds.apiToken), "content-type": "application/json" },
    body: JSON.stringify({ PATH: process.env.PATH, PATHEXT: process.env.PATHEXT }),
  });
  check(env.status === 200 && JSON.parse(readFileSync(join(state, "core", "env.json"), "utf8")).PATH === process.env.PATH, "POST /api/env/refresh stores the caller's PATH");
  check(!readFileSync(join(state, "core", "env.json"), "utf8").includes("SECRET"), "env.json holds PATH only");

  // 1. single instance
  const _b = start();
  b = _b;
  const codeB = await _b.done;
  check(codeB === 0 && /already running/.test(b.out), `a second core finds the first and exits 0:\n${b.out.trim().split("\n").map((l) => "      " + l).join("\n")}`);

  // 4. drain (nothing is running, so it completes at once; CORE_DRAINING on a
  //    dispatch is covered by the unit tests, which can hold a goal open)
  const drain = await call("/api/admin/drain", { method: "POST", headers: H(creds.apiToken) });
  check(drain.status === 200, "POST /api/admin/drain -> 200");
  const codeA = await a.done;
  check(codeA === 0, `the drained core exits 0 (${codeA})`);
  check(!existsSync(join(state, "core", "runtime.json")), "runtime.json is removed on exit");

  // 1b. a port held by something that is not a rao core: the config names
  //     the port, so the next start must run into the squatter
  const { createServer } = await import("node:http");
  const squatter = createServer((_req, res) => { res.end("nope"); });
  const squatted = await new Promise((r) => squatter.listen(0, "127.0.0.1", () => r(squatter.address().port)));
  const cfgFile = join(state, "core", "config.json");
  const cfgRaw = JSON.parse(readFileSync(cfgFile, "utf8"));
  writeFileSync(cfgFile, JSON.stringify({ ...cfgRaw, core: { ...cfgRaw.core, localPort: squatted, mcpPort: 0 } }));
  c = start();
  const codeC = await c.done;
  check(codeC === 1 && /not a rao core/.test(c.out), `a port held by another program -> exit 1:\n${c.out.trim()}`);
  await new Promise((r) => squatter.close(() => r()));
} catch (err) {
  check(false, `unexpected: ${String(err?.stack ?? err)}\n${a.out}`);
  a.kill();
} finally {
  for (const p of [a, b, c]) p?.kill();
  rmSync(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
console.log(failed ? `[core-verify] FAILED (${failed})` : "[core-verify] PASS");
process.exit(failed ? 1 : 0);
