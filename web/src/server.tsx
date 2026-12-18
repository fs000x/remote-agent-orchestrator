/** Server 管理页: admin frames over the node link (DESIGN-V2 §6.5, §10.1).
 *  Shows overview, nodes, bundles, goal ledger and audit; mints/revokes
 *  bundles and revokes nodes. */
import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "./api";
import { errText, Panel } from "./pages";

const fmtTime = (v: unknown): string => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "-";
  return new Date(n).toLocaleString();
};

/** audit entries carry an ISO-8601 UTC timestamp (`new Date().toISOString()`);
 *  show it in the viewer's local timezone like every other time on the page */
const fmtAuditTime = (ts: unknown): string => {
  if (typeof ts === "string") {
    const t = Date.parse(ts);
    if (Number.isFinite(t)) return new Date(t).toLocaleString();
    return ts;
  }
  return fmtTime(ts);
};

export function ServerPage(props: { onError: (s: string) => void }) {
  const [overview, setOverview] = useState<Record<string, unknown> | null>(null);
  const [nodes, setNodes] = useState<Array<Record<string, unknown>>>([]);
  const [bundles, setBundles] = useState<Array<Record<string, unknown>>>([]);
  const [goals, setGoals] = useState<Array<Record<string, unknown>>>([]);
  const [audit, setAudit] = useState<Array<Record<string, unknown>>>([]);
  const [bundle, setBundle] = useState<string>("");
  const [nodeId, setNodeId] = useState("");
  const [roles, setRoles] = useState<string[]>(["execute"]);
  const [ttl, setTtl] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  const remote = <T,>(op: string, params: Record<string, unknown> = {}) =>
    api<T>(`/api/remote/${op}`, { method: "POST", body: params });

  const load = async (silent = false) => {
    try {
      // one read-only dashboard call per refresh (not five separate admin
      // ops); polling is 15 s and successful read-only ops are not audited
      const d = await remote<{
        overview: Record<string, unknown>;
        nodes: Array<Record<string, unknown>>;
        bundles: Array<Record<string, unknown>>;
        goals: Array<Record<string, unknown>>;
        audit: Array<Record<string, unknown>>;
      }>("dashboard", { n: 100 });
      if (!mounted.current) return;
      setOverview(d.overview);
      setNodes(d.nodes ?? []);
      setBundles(d.bundles ?? []);
      setGoals(d.goals ?? []);
      setAudit(d.audit ?? []);
    } catch (e) {
      if (!silent && mounted.current) props.onError(errText(e));
    }
  };

  useEffect(() => {
    mounted.current = true;
    void load(false);
    const iv = setInterval(() => { void load(true); }, 15000);
    return () => { mounted.current = false; clearInterval(iv); };
  }, []);

  const create = async () => {
    setMsg("");
    const ttlSec = ttl.trim() ? Number(ttl.trim()) : undefined;
    if (ttlSec !== undefined && (!Number.isFinite(ttlSec) || ttlSec <= 0 || !Number.isInteger(ttlSec))) {
      setMsg("TTL 必须是正整数秒数（留空用 server 默认值）");
      return;
    }
    setBusy(true);
    try {
      const r = await remote<{ bundle: string; nodeId: string; roles: string[] }>("bundles.create", {
        nodeId: nodeId.trim(), roles, ...(ttlSec !== undefined ? { ttlSec } : {}),
      });
      setBundle(r.bundle);
      setMsg(`已签发（只显示这一次）: nodeId=${r.nodeId} roles=${JSON.stringify(r.roles)}`);
      await load(true);
    } catch (e) { setMsg(errText(e)); }
    setBusy(false);
  };
  const copyBundle = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(bundle);
      setMsg("bundle 已复制到剪贴板");
    } catch {
      setMsg("复制失败：请点击文本框后手动复制");
    }
  };
  const revokeNode = async (id: string) => {
    if (!confirm(`撤销节点 ${id}？其链路立即断开且不能再注册。`)) return;
    try {
      await remote("nodes.revoke", { nodeId: id });
      setMsg(`节点 ${id} 已撤销`);
      await load(true);
    } catch (e) { setMsg(errText(e)); }
  };
  const revokeBundle = async (id: string) => {
    try {
      await remote("bundles.revoke", { bundleId: id });
      setMsg("未使用的 bundle 已撤销");
      await load(true);
    } catch (e) { setMsg(errText(e)); }
  };
  const toggleRole = (r: string) => setRoles((cur) => (cur.includes(r) ? cur.filter((x) => x !== r) : [...cur, r]));
  const auditRows = audit.map((l) => {
    const { ts, event, ...rest } = l;
    return { ts, event, detail: JSON.stringify(rest) };
  });

  return (
    <div>
      <Panel title="概览">
        <div class="row">
          <button onClick={() => void load(false)}>刷新</button>
          {msg ? <span class="msg">{msg}</span> : null}
        </div>
        {overview ? (
          <dl class="kv">
            <dt>版本</dt><dd>{String(overview.version)}（rao-link/{String(overview.linkVersion)}）</dd>
            <dt>指纹</dt><dd class="mono small">{String(overview.fingerprint)}</dd>
            <dt>对外地址</dt><dd class="mono">{String(overview.publicAddress ?? "-")}</dd>
            <dt>监听</dt><dd class="mono">{String(overview.bind ?? "-")}</dd>
            <dt>节点</dt><dd>{String(overview.nodes)}（在线 {String(overview.online)}）</dd>
            <dt>运行时长</dt><dd>{String(overview.uptimeSec)} s</dd>
            <dt>数据目录</dt><dd class="mono small">{String(overview.dataDir ?? "-")}</dd>
          </dl>
        ) : <p class="muted">需要本机节点持有 admin 角色；否则显示 ROLE_DENIED。也可用机上 CLI <span class="mono">rao server …</span>。</p>}
      </Panel>

      <Panel title="签发 join bundle">
        <div class="row">
          <label>nodeId <input value={nodeId} onInput={(e) => setNodeId((e.target as HTMLInputElement).value)} placeholder="exec-box" /></label>
          <span class="muted">角色:</span>
          {["execute", "initiate", "admin"].map((r) => (
            <label key={r} class="check"><input type="checkbox" checked={roles.includes(r)} onChange={() => toggleRole(r)} />{r}</label>
          ))}
          <label>TTL 秒（可选）<input type="number" min="1" value={ttl} onInput={(e) => setTtl((e.target as HTMLInputElement).value)} placeholder="86400" /></label>
          <button disabled={busy || !nodeId.trim() || !roles.length} onClick={() => void create()}>签发</button>
        </div>
        {bundle ? (
          <div>
            <textarea class="code" rows={3} readOnly value={bundle} onFocus={(e) => (e.target as HTMLTextAreaElement).select()} />
            <div class="row"><button onClick={() => void copyBundle()}>复制 bundle</button><span class="muted">在目标机器执行 rao join '&lt;bundle&gt;'；bundle 只显示这一次。</span></div>
          </div>
        ) : null}
      </Panel>

      <Panel title={`节点（${nodes.length}）`}>
        <table>
          <thead><tr><th>nodeId</th><th>roles</th><th>在线</th><th>peer</th><th>版本</th><th>能力（host / user / workspace）</th><th>最近在线</th><th>状态</th><th></th></tr></thead>
          <tbody>
            {nodes.map((n) => {
              const caps = (n.capabilities ?? {}) as { host?: string; user?: string; workspace?: string; maxConcurrentGoals?: number };
              return (
                <tr key={String(n.nodeId)}>
                  <td>{String(n.nodeId)}</td>
                  <td>{((n.roles as string[]) ?? []).join(", ")}</td>
                  <td>{n.online ? <span class="ok">yes</span> : "no"}</td>
                  <td class="mono small">{String(n.peer || "-")}</td>
                  <td>{String(n.remoteVersion ?? "-")}</td>
                  <td class="mono small">{caps.host || caps.user || caps.workspace
                    ? `${caps.host ?? "-"} / ${caps.user ?? "-"} / ${caps.workspace || "-"}`
                    : "-"}</td>
                  <td class="small">{fmtTime(n.lastSeen)}</td>
                  <td>{n.revoked ? <span class="err">已撤销</span> : "active"}</td>
                  <td>{!n.revoked ? <button class="danger" onClick={() => void revokeNode(String(n.nodeId))}>撤销</button> : null}</td>
                </tr>
              );
            })}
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

      <Panel title={`Server 台账（${goals.length}）`}>
        <table>
          <thead><tr><th>goalId</th><th>发起方 → 执行方</th><th>state</th><th>派发时间</th><th>最近更新</th></tr></thead>
          <tbody>
            {goals.map((g) => (
              <tr key={String(g.goalId)}>
                <td class="mono small">{String(g.goalId)}</td>
                <td>{String(g.initiatorId)} → {String(g.targetId)}</td>
                <td><span class={`badge ${String(g.state)}`}>{String(g.state)}</span></td>
                <td class="small">{fmtTime(g.dispatchedMs)}</td>
                <td class="small">{fmtTime(g.lastUpdateMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>

      <Panel title={`审计（最近 ${audit.length} 条）`}>
        <table>
          <thead><tr><th>时间</th><th>事件</th><th>详情</th></tr></thead>
          <tbody>
            {auditRows.map((r, i) => (
              <tr key={i}>
                <td class="small mono">{fmtAuditTime(r.ts)}</td>
                <td class="mono small">{String(r.event ?? "")}</td>
                <td class="mono small">{String(r.detail)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
    </div>
  );
}
