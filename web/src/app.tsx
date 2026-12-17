/** The shell: token gate, header with link badge, tab navigation. */
import { useEffect, useState } from "preact/hooks";
import { api, ApiError, clearToken, getToken, setToken } from "./api";
import { ConfigPage } from "./config";
import { ServerPage } from "./server";
import {
  GoalsPage, HomePage, JoinPage, LogsPage, NodesPage, ReportsPage,
} from "./pages";

function TokenGate(props: { onSet: (t: string) => void; initialError?: string | null }) {
  const [value, setValue] = useState("");
  return (
    <div class="gate">
      <h1>rao</h1>
      <p class="muted">需要本地 API token（在 ~/.rao/core/credentials.json，或直接运行 <span class="mono">rao ui</span> 打开本页）。</p>
      {props.initialError ? <p class="err">{props.initialError}</p> : null}
      <form class="row" onSubmit={(e) => { e.preventDefault(); if (value.trim()) props.onSet(value.trim()); }}>
        <input type="password" value={value} onInput={(e) => setValue((e.target as HTMLInputElement).value)} placeholder="local API token" />
        <button type="submit">进入</button>
      </form>
    </div>
  );
}

const TABS: Array<{ id: string; label: string; admin?: boolean; need?: "directory" | "dispatch" }> = [
  { id: "home", label: "本机" },
  { id: "nodes", label: "节点", need: "directory" },
  { id: "goals", label: "Goal", need: "dispatch" },
  { id: "reports", label: "报告 / DAG" },
  { id: "config", label: "配置" },
  { id: "join", label: "接入" },
  { id: "logs", label: "日志" },
  { id: "server", label: "Server 管理", admin: true },
];

export function App() {
  const [token, setTokenState] = useState<string | null>(getToken());
  const [tab, setTab] = useState("home");
  const [health, setHealth] = useState<Record<string, unknown> | null>(null);
  const [node, setNode] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    if (!token) return;
    let stopped = false;
    const tick = async () => {
      try {
        const h = await api<Record<string, unknown>>("/api/health");
        const n = await api<Record<string, unknown>>("/api/node");
        if (!stopped) { setHealth(h); setNode(n); setError(null); }
      } catch (e) {
        if (e instanceof ApiError && (e.code === "LOCAL_TOKEN_INVALID" || e.code === "AUTH_REQUIRED")) {
          clearToken();
          if (!stopped) { setTokenState(null); setError("token 无效，请重新输入"); }
        } else if (!stopped) {
          setError(String((e as Error)?.message ?? e));
        }
      }
    };
    void tick();
    const iv = setInterval(() => { void tick(); }, 2000);
    return () => { stopped = true; clearInterval(iv); };
  }, [token, refreshTick]);

  if (!token) return <TokenGate initialError={error} onSet={(t) => { setToken(t); setTokenState(t); setError(null); }} />;
  const roles = ((node?.roles ?? health?.roles) as string[] | undefined) ?? [];
  const isAdmin = roles.includes("admin");
  const canDirectory = roles.includes("initiate") || isAdmin;
  const canDispatch = roles.includes("initiate");
  const link = (health?.link ?? null) as { state?: string } | null;
  const onError = (s: string): void => setError(s);
  const visible = TABS.filter((t) => {
    if (t.admin && !isAdmin) return false;
    if (t.need === "directory" && !canDirectory) return false;
    if (t.need === "dispatch" && !canDispatch) return false;
    return true;
  });

  useEffect(() => {
    if (!visible.some((t) => t.id === tab)) setTab("home");
  }, [visible.map((t) => t.id).join(","), tab]);

  return (
    <div class="app">
      <header>
        <div class="brand">rao</div>
        <div class="head-info">
          <span class="mono">{String(node?.nodeId ?? "?")}</span>
          <span class="muted">[{roles.join(",") || "-"}]</span>
          {link ? <span class={`badge ${link.state ?? ""}`}>{link.state ?? "?"}</span> : <span class="badge offline">未接入</span>}
          <span class="muted small">v{String(health?.version ?? "?")}</span>
        </div>
      </header>
      <nav>
        {visible.map((t) => (
          <button key={t.id} class={tab === t.id ? "tab active" : "tab"} onClick={() => setTab(t.id)}>{t.label}</button>
        ))}
      </nav>
      {error ? <div class="error-bar" onClick={() => setError(null)}>{error}（点击关闭）</div> : null}
      <main>
        {tab === "home" && <HomePage health={health} node={node} onError={onError} onOpenConfig={() => setTab("config")} />}
        {tab === "nodes" && canDirectory && <NodesPage onError={onError} />}
        {tab === "goals" && canDispatch && <GoalsPage onError={onError} />}
        {tab === "reports" && <ReportsPage onError={onError} />}
        {tab === "config" && <ConfigPage node={node} onError={onError} />}
        {tab === "join" && (
          <JoinPage
            onError={onError}
            onJoined={() => setRefreshTick((n) => n + 1)}
            onNavigate={(t) => setTab(t)}
          />
        )}
        {tab === "logs" && <LogsPage onError={onError} />}
        {tab === "server" && isAdmin && <ServerPage onError={onError} />}
      </main>
    </div>
  );
}
