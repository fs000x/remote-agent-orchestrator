/** The local UI pages (DESIGN-V2 §10.1): one SPA served by the core on 9730. */
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, streamGoal, type SseEntry } from "./api";

export const uuid = (): string => {
  try { return crypto.randomUUID(); } catch { return `ui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`; }
};
export const errText = (e: unknown): string => (e instanceof ApiError ? `${e.code}: ${e.message}` : String((e as Error)?.message ?? e));

export function Panel(props: { title: string; children: ComponentChildren }) {
  return (
    <section class="panel">
      <h2>{props.title}</h2>
      {props.children}
    </section>
  );
}

/* ---------------- 本机 ---------------- */
export function HomePage(props: {
  health: Record<string, unknown> | null;
  node: Record<string, unknown> | null;
  onError: (s: string) => void;
  onOpenConfig?: () => void;
}) {
  const { health, node } = props;
  const server = (node?.server ?? {}) as { url?: string | null; fingerprint?: string | null; link?: Record<string, unknown> | null };
  const link = (health?.link ?? server.link) as Record<string, unknown> | null;
  const [busy, setBusy] = useState(false);
  const ports = (health?.ports ?? {}) as { local?: number; mcp?: number };
  const executor = (health?.executor ?? null) as { running?: number; workspaceAllow?: string[] } | null;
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
          <dt>server</dt><dd>{server.url ?? "未接入（到「接入」页粘贴 join bundle）"}</dd>
          <dt>指纹</dt><dd>{server.fingerprint ?? "-"}</dd>
          <dt>链路</dt><dd>{link ? <span class={`badge ${String(link.state)}`}>{String(link.state)}</span> : "-"}</dd>
          {link?.lastError ? (<><dt>最近错误</dt><dd class="err">{String(link.lastError)}</dd></>) : null}
          {link?.conflict ? (<><dt>身份冲突</dt><dd class="warn">被另一条连接替换（10 分钟内不重连）</dd></>) : null}
          {link?.revoked ? (<><dt>已撤销</dt><dd class="err">节点已被撤销，需新的 bundle 重新接入</dd></>) : null}
          {link ? (<><dt>重连次数</dt><dd>{String(link.connects ?? 0)}</dd></>) : null}
        </dl>
      </Panel>
      <Panel title="Executor">
        {executor ? (
          <dl class="kv">
            <dt>运行中的 goal</dt><dd>{String(executor.running ?? 0)}</dd>
            <dt>workspace 白名单</dt><dd>{JSON.stringify(executor.workspaceAllow ?? [])}</dd>
          </dl>
        ) : <p class="muted">本节点没有 execute 角色</p>}
        <p class="muted">白名单只防误派发，不是沙箱。</p>
        {props.onOpenConfig ? <button onClick={() => props.onOpenConfig?.()}>配置 executor 策略</button> : null}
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
  const [note, setNote] = useState("");
  const mounted = useRef(true);
  const load = async (silent = false) => {
    try {
      const [n, d] = await Promise.all([
        api<{ nodes: Array<Record<string, unknown>>; stale: boolean }>("/api/nodes"),
        api<{ devices: Array<Record<string, unknown>> }>("/api/devices"),
      ]);
      if (!mounted.current) return;
      setNodes(n.nodes); setStale(n.stale); setDevices(d.devices); setNote("");
    } catch (e) {
      if (!mounted.current) return;
      if (e instanceof ApiError && e.code === "ROLE_DENIED") {
        setNote("当前节点没有 initiate 或 admin 角色，不能读取 server 节点目录；角色由 join bundle 授予。");
        return;
      }
      if (!silent) props.onError(errText(e));
    }
  };
  useEffect(() => {
    mounted.current = true;
    void load(false);
    const iv = setInterval(() => { void load(true); }, 5000);
    return () => { mounted.current = false; clearInterval(iv); };
  }, []);
  return (
    <div>
      <button onClick={() => void load(false)}>刷新</button>
      {stale ? <p class="warn">链路未就绪：目录可能是旧数据</p> : null}
      {note ? <p class="warn">{note}</p> : null}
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
export function formatSseEntry(entry: SseEntry): { label: string; text: string; raw: string } {
  const raw = JSON.stringify(entry.data);
  const d = (entry.data ?? {}) as Record<string, unknown>;
  if (entry.event === "state") return { label: "state", text: String(d.state ?? ""), raw };
  if (entry.event === "snapshot") {
    const r = (d.result ?? null) as { status?: string; summary?: string } | null;
    return { label: "snapshot", text: `state=${String(d.state ?? "")}${r ? ` · ${r.status}: ${r.summary ?? ""}` : ""}`, raw };
  }
  if (entry.event === "done") return { label: "done", text: `state=${String(d.state ?? "")}`, raw };
  if (entry.event === "event") {
    const ev = (d.event ?? {}) as Record<string, unknown>;
    const kind = String(ev.kind ?? "event");
    const data = (ev.data ?? {}) as Record<string, unknown>;
    let text = "";
    if (kind === "started") text = `host=${String(data.host ?? "?")} pid=${String(data.pid ?? "?")}`;
    else if (kind === "progress") text = `${String(data.stepId ?? "")} ${String(data.phase ?? "")}${data.variant ? ` (${String(data.variant)})` : ""}`;
    else if (kind === "step_result") {
      const tail = String(data.stdoutTail ?? data.stderrTail ?? "").replace(/\r?\n/g, " ⏎ ").trim();
      text = `${String(data.stepId ?? "")} ${String(data.status ?? "")}${tail ? ` · ${tail.slice(0, 240)}` : ""}`;
    } else if (kind === "result") {
      text = `${String(data.status ?? "")}: ${String(data.summary ?? "")}`;
    } else if (kind === "ask" || kind === "error" || kind === "warning") {
      text = String(data.question ?? data.message ?? JSON.stringify(data)).slice(0, 240);
    } else text = JSON.stringify(data).slice(0, 240);
    return { label: `#${String(d.seq ?? "?")} ${kind}`, text, raw };
  }
  return { label: entry.event, text: raw.slice(0, 240), raw };
}

export function GoalsPage(props: { onError: (s: string) => void }) {
  const [goals, setGoals] = useState<Array<Record<string, unknown>>>([]);
  const [devices, setDevices] = useState<Array<Record<string, unknown>>>([]);
  const [filter, setFilter] = useState("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<Record<string, unknown> | null>(null);
  const [entries, setEntries] = useState<SseEntry[]>([]);
  const [device, setDevice] = useState("");
  const [agent, setAgent] = useState<"builtin" | "claude">("builtin");
  const [objective, setObjective] = useState("");
  const [command, setCommand] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [steer, setSteer] = useState("");
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  const load = async (silent = false) => {
    try {
      const q = filter === "all" ? "" : `?state=${encodeURIComponent(filter)}`;
      const [g, d] = await Promise.all([
        api<{ goals: Array<Record<string, unknown>> }>(`/api/goals${q}`),
        api<{ devices: Array<Record<string, unknown>> }>("/api/devices"),
      ]);
      if (!mounted.current) return;
      setGoals(g.goals);
      setDevices(d.devices);
      setDevice((cur) => cur || (d.devices[0] ? String(d.devices[0].id) : ""));
    } catch (e) {
      if (!mounted.current) return;
      if (!silent) props.onError(errText(e));
    }
  };
  useEffect(() => {
    mounted.current = true;
    void load(false);
    const iv = setInterval(() => { void load(true); }, 3000);
    return () => { mounted.current = false; clearInterval(iv); };
  }, [filter]);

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
        void load(true);
      }
    }, ctrl.signal).catch((e) => {
      if ((e as Error)?.name !== "AbortError") props.onError(errText(e));
    });
    return () => ctrl.abort();
  }, [selected]);

  const dispatch = async (ev: Event) => {
    ev.preventDefault();
    if (!device || !objective.trim() || (agent === "builtin" && !command.trim())) return;
    setBusy(true);
    try {
      const goal = agent === "claude"
        ? {
          objective: objective.trim(), agent: "claude",
          ...(workspace.trim() ? { workspace: workspace.trim() } : {}),
          constraints: { timeoutMs: 120000 },
        }
        : {
          objective: objective.trim(), agent: "builtin",
          ...(workspace.trim() ? { workspace: workspace.trim() } : {}),
          plan: { planner: "main-agent", steps: [{ id: "s1", type: "shell", command: command.trim(), success: { exitCode: 0 } }] },
          constraints: { timeoutMs: 120000 },
        };
      const r = await api<{ goalIds: string[] }>("/api/goals", {
        method: "POST",
        body: { operationId: uuid(), deviceIds: [device], goal },
      });
      setSelected(r.goalIds[0] ?? null);
      setObjective("");
      setCommand("");
      await load(true);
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

  const result = (detail?.result ?? null) as { status?: string; summary?: string; steps?: Array<Record<string, unknown>> } | null;
  const goalInfo = (detail?.goal ?? {}) as Record<string, unknown>;
  const objectiveText = String(detail?.objective ?? goalInfo.objective ?? "-");
  const workspaceText = String(detail?.workspace ?? goalInfo.workspace ?? "-");
  return (
    <div>
      <Panel title="派发 goal">
        <form class="row" onSubmit={dispatch}>
          <label>设备
            <select value={device} onChange={(e) => setDevice((e.target as HTMLSelectElement).value)}>
              {devices.map((d) => <option key={String(d.id)} value={String(d.id)}>{String(d.id)}</option>)}
            </select>
          </label>
          <label>后端
            <select value={agent} onChange={(e) => setAgent((e.target as HTMLSelectElement).value as "builtin" | "claude")}>
              <option value="builtin">builtin shell</option>
              <option value="claude">claude（整目标自主）</option>
            </select>
          </label>
          <label>目标 <input value={objective} onInput={(e) => setObjective((e.target as HTMLInputElement).value)} placeholder="一句话目标" /></label>
          {agent === "builtin" ? (
            <label>shell 命令 <input value={command} onInput={(e) => setCommand((e.target as HTMLInputElement).value)} placeholder="echo hello" /></label>
          ) : null}
          <label>workspace（可选） <input value={workspace} onInput={(e) => setWorkspace((e.target as HTMLInputElement).value)} /></label>
          <button type="submit" disabled={busy || !devices.length || !objective.trim() || (agent === "builtin" && !command.trim())}>派发</button>
        </form>
        {!devices.length ? <p class="muted">还没有可派发的节点（先接入 server 并让持有 execute 角色的节点上线）</p> : null}
      </Panel>
      <div class="split">
        <Panel title="Goals">
          <div class="row">
            <select value={filter} onChange={(e) => setFilter((e.target as HTMLSelectElement).value)}>
              <option value="all">全部</option>
              <option value="active">进行中</option>
              <option value="done">done</option>
              <option value="failed">failed</option>
              <option value="timeout">timeout</option>
              <option value="cancelled">cancelled</option>
            </select>
            <button onClick={() => void load(false)}>刷新</button>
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
                  <dt>state</dt><dd><span class={`badge ${String(detail.state)}`}>{String(detail.state)}</span></dd>
                  <dt>device</dt><dd>{String(detail.deviceId ?? "-")}</dd>
                  <dt>objective</dt><dd>{objectiveText}</dd>
                  <dt>workspace</dt><dd class="mono small">{workspaceText}</dd>
                  <dt>result</dt><dd>{result ? `${result.status}: ${result.summary ?? ""}` : "-"}</dd>
                  {detail.error ? (<><dt>error</dt><dd class="err">{String(detail.error)}</dd></>) : null}
                </dl>
              ) : null}
              {result?.steps?.length ? (
                <p class="small muted">steps: {result.steps.map((s) => `${String(s.id ?? "?")}=${String(s.status ?? "?")}`).join(", ")}</p>
              ) : null}
              <div class="row">
                <button class="danger" onClick={() => void act("cancel")}>取消</button>
                <input value={steer} onInput={(e) => setSteer((e.target as HTMLInputElement).value)} placeholder="steer 消息（skip:<step> / run:<cmd>）" />
                <button onClick={() => void act("steer")}>发送</button>
              </div>
              <div class="events">
                {entries.map((e, i) => {
                  const f = formatSseEntry(e);
                  return (
                    <div key={i} class="ev" title={f.raw}>
                      <span class="mono small acc">{f.label}</span>{" "}
                      <span class="mono small">{f.text}</span>
                    </div>
                  );
                })}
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
  const [fileA, setFileA] = useState("");
  const [fileB, setFileB] = useState("");
  const [diff, setDiff] = useState<Record<string, unknown> | null>(null);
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
  const compare = async () => {
    if (!fileA || !fileB || fileA === fileB) return;
    try {
      setDiff(await api<Record<string, unknown>>(`/api/reports?action=diff&file=${encodeURIComponent(fileA)}&fileB=${encodeURIComponent(fileB)}`));
    } catch (e) { props.onError(errText(e)); }
  };
  const loadDag = async () => {
    if (!dagId.trim()) return;
    try { setDag(await api<Record<string, unknown>>(`/api/dags/${encodeURIComponent(dagId.trim())}`)); }
    catch (e) { props.onError(errText(e)); setDag(null); }
  };
  return (
    <div class="split">
      <div>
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
          {reports.length >= 2 ? (
            <div class="row">
              <select value={fileA} onChange={(e) => setFileA((e.target as HTMLSelectElement).value)}>
                <option value="">基准报告…</option>
                {reports.map((r) => <option key={String(r.file)} value={String(r.file)}>{String(r.file)}</option>)}
              </select>
              <select value={fileB} onChange={(e) => setFileB((e.target as HTMLSelectElement).value)}>
                <option value="">对比报告…</option>
                {reports.map((r) => <option key={String(r.file)} value={String(r.file)}>{String(r.file)}</option>)}
              </select>
              <button disabled={!fileA || !fileB || fileA === fileB} onClick={() => void compare()}>对比</button>
            </div>
          ) : null}
        </Panel>
        {diff ? <Panel title="报告对比"><pre>{JSON.stringify(diff, null, 2)}</pre></Panel> : null}
        {view ? <Panel title="报告内容"><pre>{JSON.stringify(view, null, 2)}</pre></Panel> : null}
      </div>
      <Panel title="DAG 查询">
        <div class="row">
          <input value={dagId} onInput={(e) => setDagId((e.target as HTMLInputElement).value)} placeholder="dagId" />
          <button onClick={() => void loadDag()}>查询</button>
        </div>
        {dag ? <pre>{JSON.stringify(dag, null, 2)}</pre> : null}
      </Panel>
    </div>
  );
}

/* ---------------- 接入 ---------------- */
export function JoinPage(props: {
  onError: (s: string) => void;
  onJoined?: (roles: string[]) => void;
  onNavigate?: (tab: string) => void;
}) {
  const [bundle, setBundle] = useState("");
  const [msg, setMsg] = useState("");
  const [joinedRoles, setJoinedRoles] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const join = async () => {
    setMsg(""); setBusy(true);
    try {
      const r = await api<Record<string, unknown>>("/api/join", { method: "POST", body: { bundle: bundle.trim() } });
      const rl = (r.roles as string[] | undefined) ?? [];
      setJoinedRoles(rl);
      setMsg(`已接入 ${String(r.server)}：nodeId=${String(r.nodeId)} roles=${JSON.stringify(r.roles)} 指纹=${String(r.fingerprint)}`);
      setBundle("");
      props.onJoined?.(rl);
    } catch (e) { setMsg(errText(e)); }
    setBusy(false);
  };
  return (
    <div>
      <Panel title="用 join bundle 接入 server">
        <p class="muted">bundle 由管理员在「Server 管理」页或 <span class="mono">rao server bundle --node &lt;id&gt; --roles …</span> 签发，只显示一次（rao-join://…）。接入立即生效，不需要重启 core。</p>
        <textarea class="code" rows={4} value={bundle} onInput={(e) => setBundle((e.target as HTMLTextAreaElement).value)} placeholder="rao-join://…" spellcheck={false} />
        <div class="row"><button disabled={busy || !bundle.trim()} onClick={() => void join()}>接入 server</button>{msg ? <span class="msg">{msg}</span> : null}</div>
        {joinedRoles.includes("execute") ? (
          <div class="row">
            <span class="warn">本节点获得 execute 角色：先配置 workspace 白名单，否则所有 goal 都会被拒绝。</span>
            {props.onNavigate ? <button onClick={() => props.onNavigate?.("config")}>去配置 execute 策略</button> : null}
          </div>
        ) : null}
        {joinedRoles.length && !joinedRoles.includes("initiate") && !joinedRoles.includes("admin") ? (
          <p class="muted">当前只有 execute 角色：可在「配置」页管理 executor；派发与 Server 管理需要 initiate / admin 角色。</p>
        ) : null}
      </Panel>
      <Panel title="在另一台机器接入">
        <p class="muted">若目标机器没有浏览器或本地 UI 只在回环监听，可在其 shell 中执行 <span class="mono">rao join '&lt;bundle&gt;'</span>；或用 SSH 端口转发访问它的本地 UI：<span class="mono small">ssh -L 9730:127.0.0.1:9730 user@host</span>，然后打开 <span class="mono small">http://127.0.0.1:9730</span>（token 在目标机器的 <span class="mono small">~/.rao/core/credentials.json</span>，或先在其上执行 <span class="mono">rao ui --no-open</span> 查看地址）。</p>
      </Panel>
    </div>
  );
}

/* ---------------- 日志 ---------------- */
export function LogsPage(props: { onError: (s: string) => void }) {
  const [lines, setLines] = useState<string[]>([]);
  const mounted = useRef(true);
  const load = async (silent = false) => {
    try {
      const r = await api<{ lines: string[] }>("/api/logs?tail=300");
      if (mounted.current) setLines(r.lines);
    } catch (e) { if (!silent && mounted.current) props.onError(errText(e)); }
  };
  useEffect(() => {
    mounted.current = true;
    void load(false);
    const iv = setInterval(() => { void load(true); }, 5000);
    return () => { mounted.current = false; clearInterval(iv); };
  }, []);
  return (
    <Panel title="core.log（脱敏尾）">
      <button onClick={() => void load(false)}>刷新</button>
      <pre class="log">{lines.join("\n")}</pre>
    </Panel>
  );
}
