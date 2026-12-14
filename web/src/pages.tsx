/** The local UI pages (DESIGN-V2 §10.1): one SPA served by the core on 9730. */
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, streamGoal, type SseEntry } from "./api";

const uuid = (): string => {
  try { return crypto.randomUUID(); } catch { return `ui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`; }
};
const errText = (e: unknown): string => (e instanceof ApiError ? `${e.code}: ${e.message}` : String((e as Error)?.message ?? e));

function Panel(props: { title: string; children: ComponentChildren }) {
  return (
    <section class="panel">
      <h2>{props.title}</h2>
      {props.children}
    </section>
  );
}

/* ---------------- 本机 ---------------- */
export function HomePage(props: { health: Record<string, unknown> | null; node: Record<string, unknown> | null; onError: (s: string) => void }) {
  const { health, node } = props;
  const server = (node?.server ?? {}) as { url?: string | null; fingerprint?: string | null; link?: Record<string, unknown> | null };
  const link = (health?.link ?? server.link) as Record<string, unknown> | null;
  const [busy, setBusy] = useState(false);
  const ports = (health?.ports ?? {}) as { local?: number; mcp?: number };
  const drain = async () => {
    if (!confirm("停止 rao core？运行中的 goal 会得到 drain 时间后取消。")) return;
    setBusy(true);
    try { await api("/api/admin/drain", { method: "POST", body: {} }); } catch (e) { props.onError(errText(e)); }
    setBusy(false);
  };
  return (
    <div class="grid">
      <Panel title="本机">
        <dl class="kv">
          <dt>nodeId</dt><dd>{String(node?.nodeId ?? "?")}</dd>
          <dt>角色</dt><dd>{((node?.roles as string[] | undefined) ?? []).join(", ") || "-"}</dd>
          <dt>版本</dt><dd>{String(health?.version ?? "?")}</dd>
          <dt>pid</dt><dd>{String(health?.pid ?? "?")}</dd>
          <dt>本地 API</dt><dd>127.0.0.1:{String(ports.local ?? "?")}</dd>
          <dt>MCP</dt><dd>http://127.0.0.1:{String(ports.mcp ?? "?")}/mcp</dd>
        </dl>
      </Panel>
      <Panel title="服务端与链路">
        <dl class="kv">
          <dt>server</dt><dd>{server.url ?? "未接入（rao join）"}</dd>
          <dt>指纹</dt><dd>{server.fingerprint ?? "-"}</dd>
          <dt>链路</dt><dd>{link ? <span class={`badge ${String(link.state)}`}>{String(link.state)}</span> : "-"}</dd>
          {link?.lastError ? (<><dt>最近错误</dt><dd class="err">{String(link.lastError)}</dd></>) : null}
          {link?.conflict ? (<><dt>身份冲突</dt><dd class="warn">被另一条连接替换（10 分钟内不重连）</dd></>) : null}
          {link?.revoked ? (<><dt>已撤销</dt><dd class="err">节点已被撤销，需新的 bundle 重新接入</dd></>) : null}
          {link ? (<><dt>重连次数</dt><dd>{String(link.connects ?? 0)}</dd></>) : null}
        </dl>
      </Panel>
      <Panel title="Executor">
        {health?.executor ? (
          <dl class="kv">
            <dt>运行中的 goal</dt><dd>{String((health.executor as { running?: number }).running ?? 0)}</dd>
            <dt>workspace 白名单</dt><dd>{JSON.stringify((health.executor as { workspaceAllow?: unknown }).workspaceAllow ?? [])}</dd>
          </dl>
        ) : <p class="muted">本节点没有 execute 角色</p>}
        <p class="muted">白名单只防误派发，不是沙箱。</p>
      </Panel>
      <Panel title="操作">
        <button class="danger" disabled={busy} onClick={drain}>drain 并停止 core</button>
        {health?.draining ? <p class="warn">core 正在 draining</p> : null}
      </Panel>
    </div>
  );
}

/* ---------------- 节点 ---------------- */
export function NodesPage(props: { onError: (s: string) => void }) {
  const [nodes, setNodes] = useState<Array<Record<string, unknown>>>([]);
  const [devices, setDevices] = useState<Array<Record<string, unknown>>>([]);
  const [stale, setStale] = useState(false);
  const load = async () => {
    try {
      const n = await api<{ nodes: Array<Record<string, unknown>>; stale: boolean }>("/api/nodes");
      setNodes(n.nodes); setStale(n.stale);
      const d = await api<{ devices: Array<Record<string, unknown>> }>("/api/devices");
      setDevices(d.devices);
    } catch (e) { props.onError(errText(e)); }
  };
  useEffect(() => { void load(); }, []);
  return (
    <div>
      <button onClick={() => void load()}>刷新</button>
      {stale ? <p class="warn">链路未就绪：目录可能是旧数据</p> : null}
      <Panel title={`Server 节点目录（${nodes.length}）`}>
        <table>
          <thead><tr><th>nodeId</th><th>roles</th><th>在线</th><th>peer</th><th>capabilities</th></tr></thead>
          <tbody>
            {nodes.map((n) => (
              <tr key={String(n.nodeId)}>
                <td>{String(n.nodeId)}</td>
                <td>{((n.roles as string[]) ?? []).join(", ")}</td>
                <td>{n.online ? <span class="ok">● 在线</span> : <span class="off">○ 离线</span>}</td>
                <td>{String(n.peer ?? "-")}</td>
                <td class="mono small">{JSON.stringify(n.capabilities ?? {})}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
      <Panel title={`可派发设备（${devices.length}）`}>
        <table>
          <thead><tr><th>id</th><th>workspace</th><th>在线</th><th>execution</th></tr></thead>
          <tbody>
            {devices.map((d) => (
              <tr key={String(d.id)}>
                <td>{String(d.id)}</td>
                <td>{String(d.workspace ?? "-")}</td>
                <td>{d.online ? "yes" : "no"}</td>
                <td class="mono small">{JSON.stringify(d.execution ?? {})}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
    </div>
  );
}

/* ---------------- Goals ---------------- */
export function GoalsPage(props: { onError: (s: string) => void }) {
  const [goals, setGoals] = useState<Array<Record<string, unknown>>>([]);
  const [devices, setDevices] = useState<Array<Record<string, unknown>>>([]);
  const [filter, setFilter] = useState("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<Record<string, unknown> | null>(null);
  const [entries, setEntries] = useState<SseEntry[]>([]);
  const [device, setDevice] = useState("");
  const [objective, setObjective] = useState("");
  const [command, setCommand] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [steer, setSteer] = useState("");
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const load = async () => {
    try {
      const q = filter === "all" ? "" : `?state=${encodeURIComponent(filter)}`;
      const g = await api<{ goals: Array<Record<string, unknown>> }>(`/api/goals${q}`);
      setGoals(g.goals);
      const d = await api<{ devices: Array<Record<string, unknown>> }>("/api/devices");
      setDevices(d.devices);
      if (!device && d.devices[0]) setDevice(String(d.devices[0].id));
    } catch (e) { props.onError(errText(e)); }
  };
  useEffect(() => { void load(); }, [filter]);

  useEffect(() => {
    abortRef.current?.abort();
    setEntries([]);
    setDetail(null);
    if (!selected) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    void api<Record<string, unknown>>(`/api/goals/${encodeURIComponent(selected)}`).then(setDetail).catch((e) => props.onError(errText(e)));
    void streamGoal(selected, (entry) => {
      setEntries((prev) => [...prev.slice(-500), entry]);
      if (entry.event === "done") {
        void api<Record<string, unknown>>(`/api/goals/${encodeURIComponent(selected)}`).then(setDetail).catch(() => {});
        void load();
      }
    }, ctrl.signal).catch((e) => {
      if ((e as Error)?.name !== "AbortError") props.onError(errText(e));
    });
    return () => ctrl.abort();
  }, [selected]);

  const dispatch = async (ev: Event) => {
    ev.preventDefault();
    if (!device || !objective.trim() || !command.trim()) return;
    setBusy(true);
    try {
      const r = await api<{ goalIds: string[] }>("/api/goals", {
        method: "POST",
        body: {
          operationId: uuid(),
          deviceIds: [device],
          goal: {
            objective: objective.trim(),
            agent: "builtin",
            ...(workspace.trim() ? { workspace: workspace.trim() } : {}),
            plan: { planner: "main-agent", steps: [{ id: "s1", type: "shell", command: command.trim(), success: { exitCode: 0 } }] },
            constraints: { timeoutMs: 120000 },
          },
        },
      });
      setSelected(r.goalIds[0] ?? null);
      setObjective("");
      await load();
    } catch (e) { props.onError(errText(e)); }
    setBusy(false);
  };

  const act = async (action: "cancel" | "steer") => {
    if (!selected) return;
    try {
      if (action === "cancel") {
        await api(`/api/goals/${encodeURIComponent(selected)}/cancel`, { method: "POST", body: { operationId: uuid(), reason: "ui cancel" } });
      } else {
        if (!steer.trim()) return;
        await api(`/api/goals/${encodeURIComponent(selected)}/steer`, { method: "POST", body: { operationId: uuid(), message: steer.trim() } });
        setSteer("");
      }
      const d = await api<Record<string, unknown>>(`/api/goals/${encodeURIComponent(selected)}`);
      setDetail(d);
    } catch (e) { props.onError(errText(e)); }
  };

  const result = (detail?.result ?? null) as { status?: string; summary?: string } | null;
  return (
    <div>
      <Panel title="派发 goal">
        <form class="row" onSubmit={dispatch}>
          <label>设备
            <select value={device} onChange={(e) => setDevice((e.target as HTMLSelectElement).value)}>
              {devices.map((d) => <option key={String(d.id)} value={String(d.id)}>{String(d.id)}</option>)}
            </select>
          </label>
          <label>目标 <input value={objective} onInput={(e) => setObjective((e.target as HTMLInputElement).value)} placeholder="一句话目标" /></label>
          <label>shell 命令 <input value={command} onInput={(e) => setCommand((e.target as HTMLInputElement).value)} placeholder="echo hello" /></label>
          <label>workspace（可选） <input value={workspace} onInput={(e) => setWorkspace((e.target as HTMLInputElement).value)} /></label>
          <button type="submit" disabled={busy || !devices.length}>派发</button>
        </form>
        {!devices.length ? <p class="muted">还没有可派发的节点（先接入 server 并让节点上线）</p> : null}
      </Panel>
      <div class="split">
        <Panel title="Goals">
          <div class="row">
            <select value={filter} onChange={(e) => setFilter((e.target as HTMLSelectElement).value)}>
              <option value="all">全部</option>
              <option value="active">进行中</option>
              <option value="done">done</option>
              <option value="failed">failed</option>
              <option value="cancelled">cancelled</option>
            </select>
            <button onClick={() => void load()}>刷新</button>
          </div>
          <table>
            <thead><tr><th>goalId</th><th>device</th><th>state</th><th>origin</th></tr></thead>
            <tbody>
              {goals.map((g) => (
                <tr key={String(g.goalId)} class={selected === g.goalId ? "sel" : ""} onClick={() => setSelected(String(g.goalId))}>
                  <td class="mono small">{String(g.goalId).slice(0, 8)}…</td>
                  <td>{String(g.deviceId ?? "-")}</td>
                  <td><span class={`badge ${String(g.state)}`}>{String(g.state)}</span></td>
                  <td class="small">{g.origin ? `${String((g.origin as { client?: string }).client ?? "?")}` : "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
        <Panel title="Goal 详情">
          {!selected ? <p class="muted">选择一个 goal 查看事件流</p> : (
            <div>
              <p class="mono small">{selected}</p>
              {detail ? (
                <dl class="kv">
                  <dt>state</dt><dd>{String(detail.state)}</dd>
                  <dt>result</dt><dd>{result ? `${result.status}: ${result.summary ?? ""}` : "-"}</dd>
                  {detail.error ? (<><dt>error</dt><dd class="err">{String(detail.error)}</dd></>) : null}
                </dl>
              ) : null}
              <div class="row">
                <button class="danger" onClick={() => void act("cancel")}>取消</button>
                <input value={steer} onInput={(e) => setSteer((e.target as HTMLInputElement).value)} placeholder="steer 消息（skip:<step> / run:<cmd>）" />
                <button onClick={() => void act("steer")}>发送</button>
              </div>
              <div class="events">
                {entries.map((e, i) => (
                  <div key={i} class="ev">
                    <span class="mono small">{e.event}</span>{" "}
                    <span class="mono small">{JSON.stringify(e.data).slice(0, 300)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}

/* ---------------- 报告 / DAG ---------------- */
export function ReportsPage(props: { onError: (s: string) => void }) {
  const [reports, setReports] = useState<Array<Record<string, unknown>>>([]);
  const [view, setView] = useState<Record<string, unknown> | null>(null);
  const [dagId, setDagId] = useState("");
  const [dag, setDag] = useState<Record<string, unknown> | null>(null);
  const load = async () => {
    try {
      const r = await api<{ reports: Array<Record<string, unknown>> }>("/api/reports?action=list");
      setReports(r.reports);
    } catch (e) { props.onError(errText(e)); }
  };
  useEffect(() => { void load(); }, []);
  const open = async (file: string) => {
    try { setView(await api<Record<string, unknown>>(`/api/reports?action=get&file=${encodeURIComponent(file)}`)); }
    catch (e) { props.onError(errText(e)); }
  };
  const loadDag = async () => {
    if (!dagId.trim()) return;
    try { setDag(await api<Record<string, unknown>>(`/api/dags/${encodeURIComponent(dagId.trim())}`)); }
    catch (e) { props.onError(errText(e)); setDag(null); }
  };
  return (
    <div class="split">
      <Panel title="报告">
        <button onClick={() => void load()}>刷新</button>
        <table>
          <thead><tr><th>file</th><th>success</th><th>fail</th><th>goals</th></tr></thead>
          <tbody>
            {reports.map((r) => (
              <tr key={String(r.file)} onClick={() => void open(String(r.file))}>
                <td class="mono small">{String(r.file)}</td><td>{String(r.successCount)}</td><td>{String(r.failCount)}</td><td>{String(r.goals)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
      <div>
        <Panel title="DAG 查询">
          <div class="row">
            <input value={dagId} onInput={(e) => setDagId((e.target as HTMLInputElement).value)} placeholder="dagId" />
            <button onClick={() => void loadDag()}>查询</button>
          </div>
          {dag ? <pre>{JSON.stringify(dag, null, 2)}</pre> : null}
        </Panel>
        {view ? <Panel title="报告内容"><pre>{JSON.stringify(view, null, 2)}</pre></Panel> : null}
      </div>
    </div>
  );
}

/* ---------------- 配置 ---------------- */
export function ConfigPage(props: { onError: (s: string) => void }) {
  const [text, setText] = useState("");
  const [msg, setMsg] = useState("");
  const [env, setEnv] = useState<Record<string, unknown> | null>(null);
  useEffect(() => {
    void (async () => {
      try {
        const cfg = await api("/api/config");
        setText(JSON.stringify(cfg, null, 2));
        const e = await api<{ env: Record<string, unknown> | null }>("/api/env");
        setEnv(e.env);
      } catch (e) { props.onError(errText(e)); }
    })();
  }, []);
  const save = async () => {
    setMsg("");
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch (e) { setMsg(`JSON 解析失败: ${String((e as Error).message)}`); return; }
    try {
      const r = await api<{ config: unknown; restartRequired: string[] }>("/api/config", { method: "PUT", body: parsed });
      setText(JSON.stringify(r.config, null, 2));
      setMsg(r.restartRequired.length ? `已保存；需要 rao restart 生效: ${r.restartRequired.join(", ")}` : "已保存");
    } catch (e) { setMsg(errText(e)); }
  };
  return (
    <div>
      <Panel title="core/config.json">
        <textarea class="code" rows={20} value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} spellcheck={false} />
        <div class="row"><button onClick={() => void save()}>保存</button>{msg ? <span class="msg">{msg}</span> : null}</div>
      </Panel>
      <Panel title="工具环境快照（core/env.json）">
        {env ? <pre>{JSON.stringify(env, null, 2)}</pre> : <p class="muted">尚无快照；在 shell 里执行 rao env refresh</p>}
      </Panel>
    </div>
  );
}

/* ---------------- 接入 ---------------- */
export function JoinPage(props: { onError: (s: string) => void }) {
  const [bundle, setBundle] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const join = async () => {
    setMsg(""); setBusy(true);
    try {
      const r = await api<Record<string, unknown>>("/api/join", { method: "POST", body: { bundle: bundle.trim() } });
      setMsg(`已接入 ${String(r.server)}：nodeId=${String(r.nodeId)} roles=${JSON.stringify(r.roles)} 指纹=${String(r.fingerprint)}`);
      setBundle("");
    } catch (e) { setMsg(errText(e)); }
    setBusy(false);
  };
  return (
    <Panel title="用 join bundle 接入 server">
      <p class="muted">bundle 由管理员在 server 上用 <span class="mono">rao server bundle --node &lt;id&gt; --roles …</span> 签发，只显示一次（rao-join://…）。</p>
      <textarea class="code" rows={4} value={bundle} onInput={(e) => setBundle((e.target as HTMLTextAreaElement).value)} placeholder="rao-join://…" spellcheck={false} />
      <div class="row"><button disabled={busy || !bundle.trim()} onClick={() => void join()}>接入</button>{msg ? <span class="msg">{msg}</span> : null}</div>
    </Panel>
  );
}

/* ---------------- 日志 ---------------- */
export function LogsPage(props: { onError: (s: string) => void }) {
  const [lines, setLines] = useState<string[]>([]);
  const load = async () => {
    try { const r = await api<{ lines: string[] }>("/api/logs?tail=300"); setLines(r.lines); }
    catch (e) { props.onError(errText(e)); }
  };
  useEffect(() => { void load(); }, []);
  return (
    <Panel title="core.log（脱敏尾）">
      <button onClick={() => void load()}>刷新</button>
      <pre class="log">{lines.join("\n")}</pre>
    </Panel>
  );
}

/* ---------------- Server 管理（经链路管理帧） ---------------- */
export function ServerPage(props: { onError: (s: string) => void }) {
  const [overview, setOverview] = useState<Record<string, unknown> | null>(null);
  const [nodes, setNodes] = useState<Array<Record<string, unknown>>>([]);
  const [bundles, setBundles] = useState<Array<Record<string, unknown>>>([]);
  const [audit, setAudit] = useState<Array<Record<string, unknown>>>([]);
  const [bundle, setBundle] = useState<string>("");
  const [nodeId, setNodeId] = useState("");
  const [roles, setRoles] = useState<string[]>(["execute"]);
  const [msg, setMsg] = useState("");
  const remote = <T,>(op: string, params: Record<string, unknown> = {}) =>
    api<T>(`/api/remote/${op}`, { method: "POST", body: params });
  const load = async () => {
    try {
      setOverview(await remote<Record<string, unknown>>("overview"));
      const n = await remote<{ nodes: Array<Record<string, unknown>> }>("nodes.list");
      setNodes(n.nodes);
      const b = await remote<{ bundles: Array<Record<string, unknown>> }>("bundles.list");
      setBundles(b.bundles);
      const a = await remote<{ lines: Array<Record<string, unknown>> }>("audit.tail", { n: 50 });
      setAudit(a.lines);
    } catch (e) { props.onError(errText(e)); }
  };
  useEffect(() => { void load(); }, []);
  const create = async () => {
    setMsg("");
    try {
      const r = await remote<{ bundle: string; nodeId: string; roles: string[] }>("bundles.create", { nodeId: nodeId.trim(), roles });
      setBundle(r.bundle);
      setMsg(`已签发（只显示这一次）: nodeId=${r.nodeId} roles=${JSON.stringify(r.roles)}`);
      await load();
    } catch (e) { setMsg(errText(e)); }
  };
  const revokeNode = async (id: string) => {
    if (!confirm(`撤销节点 ${id}？其链路立即断开且不能再注册。`)) return;
    try { await remote("nodes.revoke", { nodeId: id }); await load(); } catch (e) { props.onError(errText(e)); }
  };
  const revokeBundle = async (id: string) => {
    try { await remote("bundles.revoke", { bundleId: id }); await load(); } catch (e) { props.onError(errText(e)); }
  };
  const toggleRole = (r: string) => setRoles((cur) => (cur.includes(r) ? cur.filter((x) => x !== r) : [...cur, r]));
  return (
    <div>
      <Panel title="概览">
        <button onClick={() => void load()}>刷新</button>
        {overview ? (
          <dl class="kv">
            <dt>版本</dt><dd>{String(overview.version)}</dd>
            <dt>指纹</dt><dd>{String(overview.fingerprint)}</dd>
            <dt>节点</dt><dd>{String(overview.nodes)}（在线 {String(overview.online)}）</dd>
            <dt>运行时长</dt><dd>{String(overview.uptimeSec)} s</dd>
          </dl>
        ) : <p class="muted">需要本机节点持有 admin 角色；否则显示 ROLE_DENIED</p>}
      </Panel>
      <Panel title="签发 bundle">
        <div class="row">
          <label>nodeId <input value={nodeId} onInput={(e) => setNodeId((e.target as HTMLInputElement).value)} /></label>
          <span>角色:</span>
          {["execute", "initiate", "admin"].map((r) => (
            <label key={r} class="check"><input type="checkbox" checked={roles.includes(r)} onChange={() => toggleRole(r)} />{r}</label>
          ))}
          <button disabled={!nodeId.trim() || !roles.length} onClick={() => void create()}>签发</button>
        </div>
        {msg ? <p class="msg">{msg}</p> : null}
        {bundle ? <textarea class="code" rows={3} readOnly value={bundle} onFocus={(e) => (e.target as HTMLTextAreaElement).select()} /> : null}
      </Panel>
      <Panel title={`节点（${nodes.length}）`}>
        <table>
          <thead><tr><th>nodeId</th><th>roles</th><th>在线</th><th>版本</th><th>撤销</th><th></th></tr></thead>
          <tbody>
            {nodes.map((n) => (
              <tr key={String(n.nodeId)}>
                <td>{String(n.nodeId)}</td>
                <td>{((n.roles as string[]) ?? []).join(", ")}</td>
                <td>{n.online ? "yes" : "no"}</td>
                <td>{String(n.remoteVersion ?? "-")}</td>
                <td>{n.revoked ? <span class="err">已撤销</span> : "no"}</td>
                <td>{!n.revoked ? <button class="danger" onClick={() => void revokeNode(String(n.nodeId))}>撤销</button> : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
      <Panel title={`Bundles（${bundles.length}）`}>
        <table>
          <thead><tr><th>bundleId</th><th>nodeId</th><th>roles</th><th>已使用</th><th>过期</th><th></th></tr></thead>
          <tbody>
            {bundles.map((b) => (
              <tr key={String(b.bundleId)}>
                <td class="mono small">{String(b.bundleId).slice(0, 8)}…</td>
                <td>{String(b.nodeId)}</td>
                <td>{((b.roles as string[]) ?? []).join(", ")}</td>
                <td>{b.used ? "yes" : "no"}</td>
                <td>{new Date(Number(b.exp) * 1000).toLocaleString()}</td>
                <td>{!b.used ? <button onClick={() => void revokeBundle(String(b.bundleId))}>撤销</button> : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
      <Panel title="审计（最近 50 条）">
        <pre class="log">{audit.map((l) => JSON.stringify(l)).join("\n")}</pre>
      </Panel>
    </div>
  );
}
