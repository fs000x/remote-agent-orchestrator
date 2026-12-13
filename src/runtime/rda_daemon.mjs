/**
 * RDA daemon — persistent goal engine host on a device. Node >= 18, ZERO
 * dependencies (deployed verbatim alongside rda.mjs + protocol.mjs).
 *
 * Subcommands:
 *   serve [--port N] [--master host:port] [--token TOKEN] [--home DIR]
 *                         run the daemon (TCP 127.0.0.1, token auth)
 *   start [--port N] ...  spawn serve detached, wait for daemon.json
 *   ping                  check daemon liveness (exit 0 = alive)
 *   stop                  ask the daemon to shut down
 *   status-one --goal-id  print one goal snapshot
 *   inject-one --goal-id --payload JSON   one-shot control-plane inject
 *   client-bridge         stdio <-> TCP bridge (used over SSH by orchestrator)
 *
 * State dir ($RAO_STATE_DIR or ~/.rao, or --home): daemon.json
 * {pid, port, token, startedMs, heartbeatMs}, daemon.log,
 * goals/<goalId>.json (per-goal buffered events for resume).
 *
 * Wire protocol (JSON lines over TCP; FIRST line must be auth):
 *   -> {"cmd":"auth","token":"..."}          <- {"type":"ready"}
 *   -> {"cmd":"submit","goal":{...}}         <- {"type":"ack","goalId":...}
 *      then live events: {"type":"event","goalId":...,"event":{...},"seq":N}
 *      terminal:            {"type":"goal_status","goalId":...,"status":...,"exit":N}
 *   -> {"cmd":"attach","goalId":"..."}       <- {"type":"attached",...} + buffered
 *                                               events + live tail + goal_status
 *   -> {"cmd":"status","goalId":"..."}       <- {"type":"goal_snapshot",...}
 *   -> {"cmd":"list"}                        <- {"type":"goal_list",...}
 *   -> {"cmd":"inject","goalId","payload":{...}} <- {"type":"injected",...}
 *   -> {"cmd":"ping"}                        <- {"type":"pong","ts":...}
 *   -> {"cmd":"shutdown"}                    <- {"type":"bye"} (daemon exits)
 *
 * Ported from src/rao/runtime/rda_daemon.py (v0.11.1).
 */
import { createHash, randomBytes } from "node:crypto";
import { connect, createServer } from "node:net";
import {
  chmodSync, closeSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { hostname, platform, homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  KIND_ERROR, makeEvent, newGoalId, nowMs, validateGoal,
} from "./protocol.mjs";
import { GoalEngine } from "./rda.mjs";
import { initiatorHandshake, x25519Generate } from "./noise.mjs";

export const DAEMON_VERSION = "0.3.0";
const HEARTBEAT_MS = 5000;
const EVENT_BUFFER_MAX = 5000;

// Honour RAO_STATE_DIR like the orchestrator does; without this the daemon
// writes daemon.json/goals into the developer's real ~/.rao even when the
// caller asked for an isolated state dir (test isolation depends on it).
let RAO_DIR = process.env.RAO_STATE_DIR || join(homedir(), ".rao");
let DAEMON_JSON = join(RAO_DIR, "daemon.json");
let DAEMON_LOG = join(RAO_DIR, "daemon.log");
let GOALS_DIR = join(RAO_DIR, "goals");

function setHome(home) {
  RAO_DIR = home;
  DAEMON_JSON = join(RAO_DIR, "daemon.json");
  DAEMON_LOG = join(RAO_DIR, "daemon.log");
  GOALS_DIR = join(RAO_DIR, "goals");
}

function log(msg) {
  process.stderr.write(`[rda-daemon] ${msg}\n`);
}

/** 用子进程探测 master 可达性（进程级网络阻断的自愈判定，见 masterLinkLoop） */
async function probeMasterFromChild(host, port) {
  try {
    const { spawn } = await import("node:child_process");
    return await new Promise((resolve) => {
      const src =
        'import net from "node:net";' +
        `const n=net.connect({host:${JSON.stringify(host)},port:${Number(port)},family:4});` +
        'n.on("connect",()=>{try{n.destroy()}catch{};process.exit(0)});' +
        'n.on("error",()=>process.exit(1));' +
        'setTimeout(()=>process.exit(2),3000);';
      const probe = spawn(process.execPath,
        ["--input-type=module", "-e", src], { stdio: "ignore" });
      probe.on("exit", (code) => resolve(code === 0));
      probe.on("error", () => resolve(false));
    });
  } catch {
    return false;
  }
}

function loadDaemonJson() {
  try {
    return JSON.parse(readFileSync(DAEMON_JSON, "utf8"));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * GoalRecord: buffered events + persistence + subscriber fan-out
 * ------------------------------------------------------------------ */
class GoalRecord {
  constructor(goal) {
    this.goal = goal;
    this.goalId = goal.goalId;
    this.events = [];
    this.totalEver = 0;   // seq counter (1-based, survives buffer trim)
    this.trimmed = 0;     // events dropped from the front of the buffer
    this.status = "running";
    this.exitCode = null;
    this.startedMs = nowMs();
    this.finishedMs = null;
    this.subscribers = []; // list of send(msg) sinks
    this.engine = null;
    this.pendingInjections = []; // injections arriving before engine ready
  }

  /** GoalEngine event sink: buffer + fan out */
  sink(ev) {
    this.totalEver++;
    const seq = this.totalEver;
    this.events.push(ev);
    if (this.events.length > EVENT_BUFFER_MAX) {
      const removed = this.events.length - EVENT_BUFFER_MAX;
      this.events.splice(0, removed);
      this.trimmed += removed;
    }
    for (const send of [...this.subscribers]) {
      try {
        send({ type: "event", goalId: this.goalId, event: ev, seq });
      } catch { /* dead subscriber */ }
    }
  }

  finish(exitCode) {
    let res = null;
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (this.events[i].kind === "result") { res = this.events[i]; break; }
    }
    this.status = res ? res.data?.status ?? "failed" : "failed";
    this.exitCode = exitCode;
    this.finishedMs = nowMs();
    this.persist(); // goal_status implies the record is on disk
    const payload = {
      type: "goal_status", goalId: this.goalId,
      status: this.status, exit: exitCode,
    };
    for (const send of [...this.subscribers]) {
      try { send(payload); } catch { /* dead subscriber */ }
    }
  }

  persist() {
    try {
      mkdirSync(GOALS_DIR, { recursive: true });
      const path = join(GOALS_DIR, `${this.goalId}.json`);
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify({
        goal: this.goal, status: this.status, exit: this.exitCode,
        startedMs: this.startedMs, finishedMs: this.finishedMs,
        events: this.events,
      }));
      renameSync(tmp, path);
    } catch (err) {
      log(`persist goal ${this.goalId} failed: ${err}`);
    }
  }
}

/* ------------------------------------------------------------------ *
 * DaemonState
 * ------------------------------------------------------------------ */
class DaemonState {
  constructor(token) {
    this.token = token;
    this.goals = new Map();
    this.shuttingDown = false;
  }

  submit(goal) {
    const [ok, err] = validateGoal(goal);
    if (!ok) throw new Error(`RAO_GOAL_INVALID: ${err}`);
    const gid = goal.goalId;
    const existing = this.goals.get(gid);
    if (existing && existing.status === "running") {
      throw new Error(`goal ${gid} already running`);
    }
    const rec = new GoalRecord(goal);
    this.goals.set(gid, rec);
    (async () => {
      let code = 1;
      try {
        const engine = new GoalEngine(goal, { sink: (ev) => rec.sink(ev) });
        rec.engine = engine;
        for (const payload of rec.pendingInjections) engine.inject(payload);
        rec.pendingInjections = [];
        code = await engine.run();
      } catch (err) {
        log(`engine crash ${gid}: ${err?.stack || err}`);
        try {
          rec.sink(makeEvent(KIND_ERROR, gid, {
            message: `daemon engine crash: ${err}`, fatal: true,
          }));
        } catch { /* sink broken */ }
        code = 1;
      }
      rec.finish(code);
    })();
    return rec;
  }

  startHeartbeat() {
    const iv = setInterval(() => {
      if (this.shuttingDown) return;
      try {
        const data = loadDaemonJson() ?? {};
        data.pid = process.pid;
        data.heartbeatMs = nowMs();
        data.goals = this.goals.size;
        const tmp = `${DAEMON_JSON}.tmp`;
        writeFileSync(tmp, JSON.stringify(data));
        renameSync(tmp, DAEMON_JSON);
      } catch (err) {
        log(`heartbeat failed: ${err}`);
      }
    }, HEARTBEAT_MS);
    iv.unref?.();
    return iv;
  }
}

/* ------------------------------------------------------------------ *
 * TCP server (auth-first JSON lines)
 * ------------------------------------------------------------------ */
function makeSend(sock) {
  return (obj) => {
    if (!sock.destroyed) sock.write(JSON.stringify(obj) + "\n");
  };
}

/** 本地端口单行字节上限：认证前（auth 帧很小）/ 认证后（goal 带整份 plan） */
const LINE_MAX_PREAUTH = 32 * 1024;
const LINE_MAX_AUTHED = 1024 * 1024;

/** 按行读取 + 长度上限。readline 会把一行无上限地缓冲，任何连上来的进程
 *  （不需要 token）都能用它撑爆内存。未结束的部分和已结束的整行都按预算
 *  检查——换行符与整行同段到达时，不存在「未结束的部分」可查。
 *  被 TCP 分段切开的多字节 UTF-8 序列经 StringDecoder 拼回，不会变成 U+FFFD。 */
function attachCappedLines(sock, limitBytes, onLine, onOverflow) {
  const decoder = new StringDecoder("utf8");
  let buf = "";
  let pending = 0;
  let overflowed = false;
  const overflow = () => {
    if (overflowed) return;
    overflowed = true;
    buf = "";
    pending = 0;
    onOverflow();
  };
  const drain = () => {
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const lineBytes = Buffer.byteLength(line, "utf8");
      pending -= lineBytes + 1;
      if (lineBytes > limitBytes()) {
        overflow();
        return;
      }
      onLine(line);
      if (overflowed || sock.destroyed) return;
    }
    if (pending > limitBytes()) overflow();
  };
  sock.on("data", (chunk) => {
    if (overflowed || sock.destroyed) return;
    pending += chunk.length;
    buf += decoder.write(chunk);
    drain();
  });
  sock.on("end", () => {
    if (overflowed) return;
    const rest = buf + decoder.end();
    buf = "";
    pending = 0;
    if (rest.trim() && !sock.destroyed) onLine(rest);
  });
}

function serveState(state, port) {
  const server = createServer((sock) => {
    sock.setNoDelay?.(true);
    const send = makeSend(sock);
    const liveGoalIds = new Set();
    let authed = false;
    const onLine = (raw) => {
      const line = raw.trim();
      if (!line) return;
      let msg;
      try { msg = JSON.parse(line); } catch {
        if (authed) send({ type: "error", message: "bad json" });
        return;
      }
      if (!authed) {
        if (msg.cmd !== "auth" || msg.token !== state.token) {
          send({ type: "error", message: "auth required" });
          sock.destroy();
          return;
        }
        authed = true;
        send({ type: "ready", version: DAEMON_VERSION });
        return;
      }
      const cmd = msg.cmd;
      log(`handler: cmd=${cmd} goalId=${msg.goalId ?? msg.goal?.goalId ?? "-"}`);
      try {
        if (cmd === "ping") {
          send({ type: "pong", ts: nowMs() });
        } else if (cmd === "submit") {
          const rec = state.submit(msg.goal);
          send({ type: "ack", goalId: rec.goalId });
          // live stream this goal to THIS connection
          rec.subscribers.push(send);
          liveGoalIds.add(rec.goalId);
        } else if (cmd === "attach") {
          const gid = msg.goalId;
          const rec = state.goals.get(gid);
          if (!rec) {
            send({ type: "error", message: `unknown goalId ${gid}` });
            return;
          }
          send({ type: "attached", goalId: gid, status: rec.status });
          log(`attach ${gid}: status=${rec.status} buffered=${rec.events.length}`);
          const base = rec.trimmed;
          const evs = [...rec.events];
          for (let i = 0; i < evs.length; i++) {
            send({ type: "event", goalId: gid, event: evs[i], seq: base + i + 1 });
          }
          log(`attach ${gid}: replayed ${evs.length} events`);
          if (rec.status !== "running") {
            send({ type: "goal_status", goalId: gid, status: rec.status, exit: rec.exitCode });
          } else {
            rec.subscribers.push(send);
          }
        } else if (cmd === "status") {
          const rec = state.goals.get(msg.goalId);
          if (!rec) {
            send({ type: "error", message: `unknown goalId ${msg.goalId}` });
            return;
          }
          send({
            type: "goal_snapshot", goalId: msg.goalId, status: rec.status,
            exit: rec.exitCode, events: rec.events.slice(-50),
          });
        } else if (cmd === "list") {
          const rows = [...state.goals.values()].map((g) => ({
            goalId: g.goalId, status: g.status, exit: g.exitCode,
          }));
          send({ type: "goal_list", goals: rows });
        } else if (cmd === "inject") {
          const gid = msg.goalId;
          const rec = state.goals.get(gid);
          const ack = msg.ack;
          if (!rec) {
            send({ type: "injected", goalId: gid, queued: "dropped", reason: "unknown goalId", ack });
            return;
          }
          if (rec.status !== "running") {
            send({ type: "injected", goalId: gid, queued: "dropped", reason: "goal already finished", ack });
            return;
          }
          if (!rec.engine) {
            // engine not started yet: hold and flush on start
            rec.pendingInjections.push(msg.payload ?? {});
            send({ type: "injected", goalId: gid, queued: "pending", ack });
            return;
          }
          rec.engine.inject(msg.payload ?? {});
          send({ type: "injected", goalId: gid, queued: "delivered", ack });
        } else if (cmd === "shutdown") {
          send({ type: "bye" });
          state.shuttingDown = true;
          setTimeout(() => {
            try { rmSync(DAEMON_JSON, { force: true }); } catch { /* ignore */ }
            process.exit(0);
          }, 100);
        } else {
          send({ type: "error", message: `unknown cmd ${JSON.stringify(cmd)}` });
        }
      } catch (err) {
        try { send({ type: "error", message: String(err?.message ?? err) }); } catch { return; }
      }
    };
    attachCappedLines(
      sock,
      () => (authed ? LINE_MAX_AUTHED : LINE_MAX_PREAUTH),
      onLine,
      () => {
        log(`local client sent a line over the limit; closing`);
        // end() flushes the error frame where destroy() may drop it; the
        // backstop covers a client that never hangs up
        try {
          send({ type: "error", code: "FRAME_TOO_LARGE", message: "line too large" });
          sock.end();
        } catch { /* already gone */ }
        setTimeout(() => {
          try { sock.destroy(); } catch { /* already gone */ }
        }, 1000).unref?.();
      },
    );
    sock.on("close", () => {
      // unsubscribe this connection's sends from any live goals
      for (const gid of liveGoalIds) {
        const rec = state.goals.get(gid);
        if (rec) {
          const idx = rec.subscribers.indexOf(send);
          if (idx >= 0) rec.subscribers.splice(idx, 1);
        }
      }
    });
    sock.on("error", () => { /* client vanished */ });
  });
  return server;
}

/* ------------------------------------------------------------------ *
 * v0.10 node mode: outbound link to the rao master
 * ------------------------------------------------------------------ */
async function masterLinkLoop(state, host, mport, enrollToken, nodeId, noiseKey = null) {
  // 节点自身角色位：配对登记授予（node-key.json），服务端权威校验
  let myRoles = Array.isArray(noiseKey?.roles) && noiseKey.roles.length
    ? noiseKey.roles : ["execute"];
  let backoff = 500;
  let consecutiveConnectFails = 0;
  for (;;) {
    try {
      await new Promise((resolveLink) => {
        // NOTE: no connect({timeout}) — that installs an IDLE timeout and
        // would drop the link during quiet goal phases; connect guarding
        // is done via the one-shot timer below instead.
        // 目标是 IPv4 字面量时显式 family:4：部分 macOS 网络栈在双栈
        // 回退下会对 IPv6 尝试直接报 EHOSTUNREACH 而不回退 IPv4。
        // 主机名保持默认（可能解析到 IPv6）。
        const isIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
        const sock = connect(
          isIpv4 ? { host, port: mport, family: 4 } : { host, port: mport },
          () => {
            clearTimeout(connectGuard);
            consecutiveConnectFails = 0;
            sock.setNoDelay?.(true);
          // 内核保活：NAT/防火墙静默回收空闲连接后，首次写入才暴露
          // （EPIPE）。keepalive 让内核主动探测，避免"静默死链"。
            sock.setKeepAlive?.(true, 10000);
          },
        );
        const connectGuard = setTimeout(() => fail("connect timeout"), 10000);
        const rawSend = makeSend(sock);
        // session-aware send: wraps when the Noise_IK session is up
        let session = null;
        let pendingHandshake = null;
        const send = (obj) => {
          rawSend(session ? session.send(obj) : obj);
        };
        let authed = false;
        const rl = createInterface({ input: sock, terminal: false });
        rl.on("error", () => { /* socket error already handled on sock */ });
        let closed = false;
        const fail = (why) => {
          if (closed) return;
          closed = true;
          clearTimeout(connectGuard);
          stopHeartbeat();
          session = null;
          pendingHandshake = null;
          log(`master link lost: ${why}`);
          // drop our subscriptions on this dead link
          for (const rec of state.goals.values()) {
            const i = rec.subscribers.indexOf(send);
            if (i >= 0) rec.subscribers.splice(i, 1);
          }
          // 先摘除监听再销毁：避免旧 socket 的 close/error 事件在下一轮
          // 连接建立后仍被投递，污染新链路的会话状态。
          try { rl.removeAllListeners(); } catch { /* noop */ }
          try { sock.removeAllListeners("error"); } catch { /* noop */ }
          try { sock.removeAllListeners("close"); } catch { /* noop */ }
          try { sock.destroy(); } catch { /* already gone */ }
          resolveLink();
        };

        // 应用层心跳：不只是防呆——空闲链路被中间设备静默丢弃时，
        // 心跳会在 1~2 个周期内发现并触发重连（自愈），而不是等到
        // 第一次业务写入才 EPIPE 且无法恢复。
        let heartbeat = null;
        let lastPongMs = Date.now();
        const stopHeartbeat = () => {
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = null;
          }
        };
        const startHeartbeat = () => {
          stopHeartbeat();
          const every = Number(process.env.RAO_LINK_HEARTBEAT_MS ?? 15000) || 15000;
          const pongTimeout = Number(process.env.RAO_LINK_PONG_TIMEOUT_MS ?? 45000) || 45000;
          lastPongMs = Date.now();
          heartbeat = setInterval(() => {
            if (Date.now() - lastPongMs > pongTimeout) {
              fail(`heartbeat timeout (no pong in ${pongTimeout}ms)`);
              return;
            }
            try {
              send({ cmd: "ping" });
            } catch { /* socket error path handles the failure */ }
          }, every);
          heartbeat.unref?.();
          // 注册后立刻 ping：v1.1.9 的 registry 把「已注册但没发过数据帧」的
          // 连接视为待确认——不路由、也不替换该节点的旧链路。首帧就是它，
          // 所以节点注册完即在线，而不是等一个心跳周期。
          try {
            send({ cmd: "ping" });
          } catch { /* socket error path handles the failure */ }
        };
        sock.on("error", (err) => fail(
          `socket ${err.code ? err.code + " " : ""}${err.message}` +
          (err.address ? ` (${err.address}:${err.port})` : ""),
        ));
        sock.on("close", () => fail("EOF"));
        rl.on("line", (raw) => {
          const line = raw.trim();
          if (!line) return;
          if (pendingHandshake) {
            // ik2 from the master completes the Noise_IK handshake
            let reply;
            try { reply = JSON.parse(line); } catch { return; }
            if (reply.type === "error") {
              // 服务端拒绝原因要原样透出，不能被 finish() 包装成
              // "malformed ik2 frame"（会把 roles/身份问题藏起来）
              log(`register rejected by master: ${reply.message}`);
              fail("register rejected");
              return;
            }
            try {
              const res = pendingHandshake.finish(reply);
              session = res.session;
              pendingHandshake = null;
              if (Array.isArray(reply.roles) && reply.roles.length) {
                myRoles = reply.roles; // 服务端权威
              }
              startHeartbeat();
              log(`registered with master ${host}:${mport} (noise-ik-v1, roles=${JSON.stringify(myRoles)})`);
            } catch (err) {
              log(`noise handshake failed: ${err.message}`);
              fail("noise handshake failed");
              return;
            }
            backoff = 500;
            for (const rec of state.goals.values()) {
              if (rec.status === "running") rec.subscribers.push(send);
            }
            return;
          }
          let msg;
          try { msg = JSON.parse(line); } catch { return; }
          if (session) {
            // encrypted data frame → unwrap
            try {
              msg = JSON.parse(session.recv(msg).toString("utf8"));
            } catch {
              // replay/tamper: fail-closed
              fail("noise frame rejected");
              return;
            }
          } else if (!authed) {
            if (msg.type !== "registered") {
              log(`register rejected: ${JSON.stringify(msg)}`);
              fail("register rejected");
              return;
            }
            authed = true;
            if (Array.isArray(msg.roles) && msg.roles.length) {
              myRoles = msg.roles; // 服务端权威
            }
            startHeartbeat();
            log(`registered with master ${host}:${mport} (roles=${JSON.stringify(myRoles)})`);
            backoff = 500;
            // resubscribe running goals to this connection
            for (const rec of state.goals.values()) {
              if (rec.status === "running") rec.subscribers.push(send);
            }
            return;
          }
          if (msg.type === "pong") {
            lastPongMs = Date.now();
            return;
          }
          const cmd = msg.cmd;
          try {
            if (cmd === "goal") {
              const gid = msg.goal?.goalId || newGoalId();
              const g = { ...msg.goal, goalId: gid };
              const rec = state.submit(g);
              rec.subscribers.push(send); // events stream to master
              send({ type: "goal_accepted", goalId: gid });
            } else if (cmd === "attach") {
              const gid = msg.goalId;
              const rec = state.goals.get(gid);
              if (!rec) {
                send({ type: "error", goalId: gid, message: "unknown goalId" });
                return;
              }
              const base = rec.trimmed;
              const evs = [...rec.events];
              for (let i = 0; i < evs.length; i++) {
                send({ type: "event", goalId: gid, event: evs[i], seq: base + i + 1 });
              }
              if (rec.status !== "running") {
                send({ type: "goal_status", goalId: gid, status: rec.status, exit: rec.exitCode });
              } else {
                rec.subscribers.push(send);
              }
            } else if (cmd === "inject") {
              const rec = state.goals.get(msg.goalId);
              const payload = msg.payload ?? {};
              if (!rec || !rec.engine) {
                send({ type: "receipt", goalId: msg.goalId, ack: msg.ack, queued: "dropped", reason: "engine not ready" });
              } else {
                rec.engine.inject(payload);
                send({ type: "receipt", goalId: msg.goalId, ack: msg.ack, queued: "delivered" });
              }
            } else if (cmd === "status") {
              const rec = state.goals.get(msg.goalId);
              if (!rec) {
                send({ type: "error", goalId: msg.goalId, message: "unknown goalId" });
              } else {
                send({
                  type: "goal_snapshot", goalId: msg.goalId,
                  status: rec.status, exit: rec.exitCode,
                  events: rec.events.slice(-50),
                });
              }
            } else if (cmd === "ping") {
              send({ type: "pong", ts: nowMs() });
            }
          } catch (err) {
            try { send({ type: "error", message: String(err?.message ?? err) }); } catch { /* link dead */ }
          }
        });
        // outbound: register first thing (Noise_IK when a node key exists)
        const caps = {
          os: platform(),
          node: process.version,
          user: process.env.USER || process.env.USERNAME ||
            (() => { try { return userInfo().username; } catch { return "?"; } })(),
        };
        if (noiseKey) {
          const init = initiatorHandshake(
            { priv: Buffer.from(noiseKey.priv, "base64"), pub: Buffer.from(noiseKey.pub, "base64") },
            Buffer.from(noiseKey.masterPub, "base64"),
            `rao-node-link|v1|${nodeId}`,
            Buffer.from(JSON.stringify(caps), "utf8"),
          );
          pendingHandshake = init;
          rawSend({
            cmd: "register", nodeId, token: enrollToken, roles: myRoles,
            sec: "noise-ik-v1",
            e: init.frame.e, s: init.frame.s, pl: init.frame.pl,
          });
        } else {
          rawSend({
            cmd: "register", nodeId, token: enrollToken, roles: myRoles,
            capabilities: caps,
          });
        }
      });
    } catch (err) {
      // connect 阶段失败（EHOSTUNREACH/ECONNREFUSED 等）走这里
      consecutiveConnectFails += 1;
      log(`master link lost: ${err?.message ?? err}`);
      if (consecutiveConnectFails >= 3) {
        backoff = Math.max(backoff, 1000); // 连续失败下限 1s
      }
      // 进程级网络失效的可选自愈：连续多次 connect 失败后，用**子进程**
      // 探测 master。子进程是独立的授权上下文——若它通、本进程不通，
      // 说明只有本进程的网络被阻断（进程级策略）。此时以 exit(75) 交给
      // supervisor 重启新进程。
      // 必须用子进程：同进程新 socket 与坏 socket 共享进程级状态，
      // 探测必然一起失败，无法区分"网络真断"与"仅本进程被阻断"。
      // 注意：macOS 后台节点连不上同网段 Registry 的真实根因是「本地网络
      // 隐私」（NECP），它对子进程同样生效，这里不会触发——处置见
      // docs/DEPLOYMENT.md §7.6。（此前注释写作"企业零信任/EDR"，不正确。）
      const selfhealFails = Number(process.env.RAO_LINK_SELFHEAL_FAILS ?? 8) || 8;
      if (process.env.RAO_LINK_SELFHEAL === "1" &&
          consecutiveConnectFails >= selfhealFails) {
        consecutiveConnectFails = 0; // 避免每轮都 spawn 探测
        const reachable = await probeMasterFromChild(host, mport);
        if (reachable) {
          log("self-heal: child process CAN reach master but this process cannot — " +
              "process-level network blocked; exiting(75) for supervisor restart");
          process.exit(75); // EX_TEMPFAIL：supervisor 应重启
        }
      }
    }
    // 0.5x..1.0x 抖动：避免多节点同步重连打爆 registry
    const jittered = Math.round(backoff * (0.5 + Math.random() * 0.5));
    await new Promise((r) => setTimeout(r, jittered));
    backoff = Math.min(Math.round(backoff * 2), 30000);
  }
}

/* ------------------------------------------------------------------ *
 * serve / start
 * ------------------------------------------------------------------ */
function pickFreePort() {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function computeCodeHash() {
  const base = dirname(fileURLToPath(import.meta.url));
  const h = createHash("sha256");
  // hash the WHOLE runtime (an rda.mjs change alone must trigger daemon
  // restart, else the in-memory GoalEngine stays stale)
  for (const name of ["rda_daemon.mjs", "rda.mjs", "protocol.mjs", "noise.mjs"].sort()) {
    const fp = join(base, name);
    try {
      h.update(name);
      h.update(readFileSync(fp));
    } catch { /* file missing (partial deploy) */ }
  }
  return h.digest("hex");
}

export async function cmdServe(port, { master, nodeToken } = {}) {
  if (master && !nodeToken) {
    // paired mode: the enrollment token persists in node-key.json
    try {
      const nk = JSON.parse(readFileSync(join(RAO_DIR, "node-key.json"), "utf8"));
      if (nk.enrollmentToken) nodeToken = nk.enrollmentToken;
    } catch { /* plain enrollment via --token */ }
  }
  mkdirSync(RAO_DIR, { recursive: true });
  const token = randomBytes(16).toString("hex");
  if (!port) port = await pickFreePort();
  const state = new DaemonState(token);
  const server = serveState(state, port);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  writeFileSync(DAEMON_JSON, JSON.stringify({
    pid: process.pid, port, token,
    version: DAEMON_VERSION,
    codeHash: computeCodeHash(),
    startedMs: nowMs(),
  }));
  if (platform() !== "win32") {
    try { chmodSync(DAEMON_JSON, 0o600); } catch { /* ignore */ }
  }
  state.startHeartbeat();
  if (master) {
    const idx = master.lastIndexOf(":");
    const host = idx > 0 ? master.slice(0, idx) : "127.0.0.1";
    const mport = Number(master.slice(idx + 1)) || 9700;
    // optional E2EE: <state-dir>/node-key.json {priv,pub,masterPub} (base64)
    let noiseKey = null;
    let linkedNodeId = hostname();
    try {
      noiseKey = JSON.parse(readFileSync(join(RAO_DIR, "node-key.json"), "utf8"));
      if (noiseKey.nodeId) linkedNodeId = String(noiseKey.nodeId);
      log(`noise-ik enabled (node-key.json found, nodeId=${linkedNodeId})`);
    } catch { /* plain link */ }
    masterLinkLoop(state, host, mport, nodeToken, linkedNodeId, noiseKey).catch(() => {});
  }
  log(`serving on 127.0.0.1:${port}`);
  const cleanup = () => {
    try { rmSync(DAEMON_JSON, { force: true }); } catch { /* ignore */ }
  };
  process.on("SIGTERM", () => { cleanup(); process.exit(0); });
  process.on("SIGINT", () => { cleanup(); process.exit(0); });
  return 0;
}

/* one-shot local TCP client: auth + messages, collect reply lines.
 * Early-exits when the expected reply type for the last command arrives;
 * otherwise reads until quiet timeout. Never rejects on timeouts. */
function localClient(port, token, messages, readTimeoutMs = 5000) {
  return new Promise((resolve) => {
    const lines = [];
    const sock = connect({ host: "127.0.0.1", port, timeout: 5000 });
    let buf = "";
    const finish = () => {
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(lines);
    };
    sock.on("error", () => resolve(lines));
    sock.on("timeout", () => finish());
    sock.on("close", () => resolve(lines));
    sock.on("connect", () => {
      const payload = [JSON.stringify({ cmd: "auth", token })]
        .concat(messages.map((m) => JSON.stringify(m)))
        .join("\n") + "\n";
      sock.write(payload);
    });
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const ln = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!ln) continue;
        let msg;
        try { msg = JSON.parse(ln); } catch { continue; }
        lines.push(msg);
        const expected = EXPECTED_REPLY[messages[messages.length - 1]?.cmd];
        if (expected && msg.type === expected) { finish(); return; }
        if (messages.some((m) => m.cmd === "submit") &&
            msg.type === "goal_status") { finish(); return; }
      }
    });
  });
}

const EXPECTED_REPLY = { ping: "pong", stop: "bye", shutdown: "bye", start: null };

export async function isAlive(dj) {
  if (!dj) return false;
  const lines = await localClient(dj.port, dj.token, [{ cmd: "ping" }], 3000);
  return lines.some((m) => m.type === "pong");
}

export async function cmdStart(port, { master, nodeToken } = {}) {
  mkdirSync(RAO_DIR, { recursive: true });
  const dj = loadDaemonJson();
  if (dj && (await isAlive(dj))) {
    process.stdout.write(`already running on port ${dj.port}\n`);
    return 0;
  }
  const { spawn } = await import("node:child_process");
  const self = fileURLToPath(import.meta.url);
  const args = [self, "serve", "--port", String(port || 0)];
  if (master) args.push("--master", master);
  if (nodeToken) args.push("--token", nodeToken);
  // ALWAYS propagate the resolved state dir: RAO_STATE_DIR is inherited via
  // env, but an explicit --home (or a resolved default) must reach the child
  // or parent/child disagree on where daemon.json lives
  args.push("--home", RAO_DIR);
  const logFd = openSync(DAEMON_LOG, "a");
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  child.unref();
  closeSync(logFd);
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const d = loadDaemonJson();
    if (d && (await isAlive(d))) {
      process.stdout.write(`started on port ${d.port}\n`);
      return 0;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  process.stdout.write(`start timed out; see ${DAEMON_LOG}\n`);
  return 1;
}

export async function cmdPing() {
  const dj = loadDaemonJson();
  if (dj && (await isAlive(dj))) {
    process.stdout.write(`alive port=${dj.port}\n`);
    return 0;
  }
  process.stdout.write("not running\n");
  return 1;
}

/* provision probe: one JSON line describing the live daemon, so the
 * orchestrator can decide whether a restart is needed at all. codeHash is
 * the in-memory code of the RUNNING daemon (written at serve time);
 * diskCodeHash is what a restart would load now. Always exits 0. */
export async function cmdProbe() {
  const dj = loadDaemonJson();
  const alive = dj ? await isAlive(dj) : false;
  process.stdout.write(JSON.stringify({
    type: "probe",
    alive,
    pid: alive ? (dj.pid ?? null) : null,
    codeHash: alive ? (dj.codeHash ?? null) : null,
    diskCodeHash: computeCodeHash(),
  }) + "\n");
  return 0;
}

export async function cmdInjectOne(goalId, payloadJson) {
  // control-plane: one-shot inject over a fresh local connection.
  // Prints the receipt JSON line; exit 0 only when queued == delivered.
  const dj = loadDaemonJson();
  if (!dj) {
    process.stdout.write("not running\n");
    return 1;
  }
  let lines;
  try {
    const payload = JSON.parse(payloadJson);
    lines = await localClient(dj.port, dj.token, [
      { cmd: "inject", goalId, payload },
    ], 5000);
  } catch (err) {
    process.stdout.write(JSON.stringify({ type: "error", message: String(err) }) + "\n");
    return 1;
  }
  const receipt = lines.find((m) => m.type === "injected");
  if (!receipt) {
    const err = lines.find((m) => m.type === "error");
    process.stdout.write(JSON.stringify({
      type: "injected", goalId, queued: "dropped",
      reason: err?.message ?? "no receipt",
    }) + "\n");
    return 1;
  }
  process.stdout.write(JSON.stringify(receipt) + "\n");
  return receipt.queued === "delivered" ? 0 : 1;
}

export async function cmdStop() {
  const dj = loadDaemonJson();
  if (!dj) {
    process.stdout.write("not running\n");
    return 0;
  }
  try {
    await localClient(dj.port, dj.token, [{ cmd: "shutdown" }], 5000);
  } catch { /* ignore */ }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!(await isAlive(dj))) {
      process.stdout.write("stopped\n");
      return 0;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  process.stdout.write("stop timed out\n");
  return 1;
}

export async function cmdStatusOne(goalId) {
  const dj = loadDaemonJson();
  if (!dj) {
    process.stdout.write(JSON.stringify({ type: "error", message: "daemon not running" }) + "\n");
    return 1;
  }
  let lines;
  try {
    lines = await localClient(dj.port, dj.token, [
      { cmd: "status", goalId },
    ], 5000);
  } catch (err) {
    process.stdout.write(JSON.stringify({ type: "error", message: String(err) }) + "\n");
    return 1;
  }
  const snap = lines.find((m) => m.type === "goal_snapshot");
  process.stdout.write(JSON.stringify(snap ?? { type: "error", message: "no snapshot" }) + "\n");
  return snap ? 0 : 1;
}

/* ------------------------------------------------------------------ *
 * stdio <-> daemon TCP bridge (remote side of the SSH channel)
 * ------------------------------------------------------------------ */
export async function cmdBridge() {
  const dj = loadDaemonJson();
  const alive = dj ? await isAlive(dj) : false;
  if (!(dj && alive)) {
    process.stderr.write(`[bridge] startup check failed: dj=${Boolean(dj)} alive=${alive}\n`);
    process.stdout.write(JSON.stringify({ type: "error", message: "daemon not running" }) + "\n");
    return 3;
  }
  await new Promise((resolveBridge) => {
    // NOTE: no connect({timeout}) here — that option installs an IDLE
    // timeout which kills the bridge during quiet goal phases (wait_file
    // etc.). Python parity: pump reads block indefinitely (settimeout(None)).
    const sock = connect({ host: "127.0.0.1", port: dj.port });
    let readySeen = false;
    let stdinEnded = false;
    const connectGuard = setTimeout(() => die("connect timeout", 3), 5000);
    const die = (why, code) => {
      clearTimeout(connectGuard);
      process.stderr.write(`[bridge] pump exit (${why})\n`);
      try { sock.destroy(); } catch { /* ignore */ }
      resolveBridge(code);
    };
    sock.on("error", (err) => die(`socket error: ${err}`, 3));
    sock.on("close", () => {
      // reader lost the daemon stream: kill the bridge so the SSH
      // channel EOFs and the orchestrator reconnects with attach
      if (!stdinEnded) die("EOF from daemon or error", 3);
    });
    sock.on("connect", () => {
      clearTimeout(connectGuard);
      sock.setNoDelay?.(true);
      sock.write(JSON.stringify({ cmd: "auth", token: dj.token }) + "\n");
    });
    sock.on("data", (chunk) => {
      // first line is the ready reply — relay everything as-is
      if (!readySeen) readySeen = true;
      process.stdout.write(chunk);
    });
    // raw byte pump; node streams have no read-ahead buffering issue
    process.stdin.on("data", (chunk) => {
      if (!sock.destroyed) sock.write(chunk);
    });
    process.stdin.on("end", () => {
      stdinEnded = true;
      process.stdout.write("");
      try { sock.destroy(); } catch { /* ignore */ }
      resolveBridge(0);
    });
    process.stdin.on("error", () => { /* ignore */ });
  });
  return 0;
}

/* ------------------------------------------------------------------ *
 * device pairing v1: one-shot client — prove possession of the one-time
 * code; the locally-generated noise public key gets enrolled on the master
 * ------------------------------------------------------------------ */
export async function cmdPair(masterEndpoint, nodeId, code) {
  const idx = masterEndpoint.lastIndexOf(":");
  const host = idx > 0 ? masterEndpoint.slice(0, idx) : "127.0.0.1";
  const mport = Number(masterEndpoint.slice(idx + 1)) || 9700;
  // reuse an existing identity if present (stability across re-pairings)
  let keyPair;
  let keyPath = join(RAO_DIR, "node-key.json");
  try {
    keyPair = JSON.parse(readFileSync(keyPath, "utf8"));
    if (!keyPair.priv || !keyPair.pub) throw new Error("corrupt");
    log("reusing existing node key identity");
  } catch {
    const kp = x25519Generate();
    keyPair = {
      priv: kp.priv.toString("base64"),
      pub: kp.pub.toString("base64"),
    };
  }
  const reply = await new Promise((resolve) => {
    const sock = connect({ host, port: mport });
    const connectGuard = setTimeout(() => resolve({ type: "error", message: "connect timeout" }), 8000);
    const rl = createInterface({ input: sock, terminal: false });
    rl.on("error", () => { /* handled via timeout */ });
    rl.on("line", (raw) => {
      const t = raw.trim();
      if (!t) return;
      try { resolve(JSON.parse(t)); } catch { /* skip */ }
    });
    sock.on("connect", () => {
      clearTimeout(connectGuard);
      sock.write(JSON.stringify({
        cmd: "pair", code, nodeId, noisePub: keyPair.pub,
      }) + "\n");
    });
  });
  if (!reply || reply.type !== "paired") {
    process.stdout.write(JSON.stringify(reply ?? { type: "error", message: "no reply" }) + "\n");
    return 1;
  }
  if (!reply.masterNoisePub) {
    // registry 未配置 Noise 静态密钥时配对毫无意义——明确失败，
    // 而不是写一份 masterPub 为空的 node-key.json 让后续握手莫名失败
    process.stdout.write(JSON.stringify({
      type: "error",
      message: "registry returned no masterNoisePub (registry has no noise key configured)",
    }) + "\n");
    return 1;
  }
  keyPair.masterPub = reply.masterNoisePub;
  keyPair.enrollmentToken = reply.enrollmentToken;
  // 配对授予的角色必须落盘：daemon 用它在注册时自报，客户端用它派发
  keyPair.roles = Array.isArray(reply.roles) && reply.roles.length
    ? reply.roles
    : ["execute"];
  keyPair.master = masterEndpoint;
  keyPair.nodeId = nodeId;
  keyPair.pairedAtMs = nowMs();
  mkdirSync(RAO_DIR, { recursive: true });
  writeFileSync(keyPath, JSON.stringify(keyPair, null, 2));
  process.stdout.write(JSON.stringify({
    type: "paired", nodeId, keyPath,
    masterVersion: reply.masterVersion,
  }) + "\n");
  return 0;
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */
export async function main(argv = process.argv.slice(2)) {
  let home = null;
  const hi = argv.indexOf("--home");
  if (hi >= 0) {
    home = argv[hi + 1] ?? null;
    argv = argv.slice(0, hi).concat(argv.slice(hi + 2));
  }
  if (home) setHome(home);
  const [cmd, ...rest] = argv;
  const flag = (name) => {
    const i = rest.indexOf(name);
    if (i < 0) return undefined;
    const v = rest[i + 1];
    rest.splice(i, 2);
    return v;
  };
  if (cmd === "serve") {
    const port = Number(flag("--port") ?? 0);
    const master = flag("--master");
    const nodeToken = flag("--token");
    return cmdServe(port, { master, nodeToken });
  }
  if (cmd === "start") {
    const port = Number(flag("--port") ?? 0);
    const master = flag("--master");
    const nodeToken = flag("--token");
    return cmdStart(port, { master, nodeToken });
  }
  if (cmd === "ping") return cmdPing();
  if (cmd === "probe") return cmdProbe();
  if (cmd === "stop") return cmdStop();
  if (cmd === "inject-one") {
    const goalId = flag("--goal-id");
    let payloadJson = flag("--payload");
    const b64 = flag("--payload-b64");
    if (b64) payloadJson = Buffer.from(b64, "base64").toString("utf8");
    if (!goalId) {
      process.stderr.write("inject-one requires --goal-id\n");
      return 2;
    }
    return cmdInjectOne(goalId, payloadJson ?? "{}");
  }
  if (cmd === "status-one") {
    const goalId = flag("--goal-id");
    if (!goalId) {
      process.stderr.write("status-one requires --goal-id\n");
      return 2;
    }
    return cmdStatusOne(goalId);
  }
  if (cmd === "client-bridge") return cmdBridge();
  if (cmd === "pair") {
    const masterEndpoint = flag("--master");
    const pairNodeId = flag("--node-id");
    const pairCode = flag("--code");
    if (!masterEndpoint || !pairNodeId || !pairCode) {
      process.stderr.write(
        "pair requires --master host:port --node-id ID --code NNNNNN\n");
      return 2;
    }
    return cmdPair(masterEndpoint, pairNodeId, pairCode);
  }
  process.stderr.write(
    "usage: node rda_daemon.mjs [--home DIR] <serve|start|ping|probe|stop|status-one|inject-one|client-bridge>\n");
  return 2;
}

/** 入口守卫：比较 REAL 路径（npm bin/符号链接下 argv[1] 是链接路径） */
function isDirectRun() {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return realpathSync(arg) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().then((code) => { process.exitCode = code; });
}
