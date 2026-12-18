/** Config page: structured executor editor + environment snapshot.
 *  Executor changes are applied live by PUT /api/config (no core restart). */
import { useEffect, useState } from "preact/hooks";
import { api } from "./api";
import { errText, Panel } from "./pages";

export interface ExecutorForm {
  allow: string;
  def: string;
  initiators: string;
  agents: string[];
  claudeAutoApprove: boolean;
  ensureWorkspace: boolean;
  max: string;
  env: string;
}

interface ExecutorConfig {
  workspace?: { allow?: string[]; default?: string };
  initiators?: "*" | string[];
  agents?: string[];
  claudeAutoApprove?: boolean;
  ensureWorkspace?: boolean;
  maxConcurrentGoals?: number;
  env?: Record<string, string>;
}

export interface ConfigShape {
  node?: { name?: string; roles?: string[] };
  server?: { url?: string | null };
  executor?: ExecutorConfig;
  core?: Record<string, unknown>;
}

export function formFromConfig(cfg: ConfigShape): ExecutorForm {
  const ex = cfg.executor ?? {};
  const allow = (ex.workspace?.allow ?? []).join("\n");
  const def = ex.workspace?.default ?? "";
  const initiators = ex.initiators === "*" || ex.initiators === undefined
    ? "*"
    : ex.initiators.length === 0
      ? "none" // [] means "nobody": show it explicitly instead of an empty box
      : ex.initiators.join(", ");
  const env = ex.env && Object.keys(ex.env).length ? JSON.stringify(ex.env, null, 2) : "";
  return {
    allow,
    def,
    initiators,
    agents: ex.agents ?? ["builtin"],
    claudeAutoApprove: ex.claudeAutoApprove === true,
    ensureWorkspace: ex.ensureWorkspace === true,
    max: String(ex.maxConcurrentGoals ?? 2),
    env,
  };
}

export function parseExecutorForm(form: ExecutorForm): {
  executor?: {
    workspace: { allow: string[]; default: string };
    initiators: "*" | string[];
    agents: string[];
    claudeAutoApprove: boolean;
    ensureWorkspace: boolean;
    maxConcurrentGoals: number;
    env: Record<string, string>;
  };
  error?: string;
} {
  const allow = form.allow.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const def = form.def.trim();
  const raw = form.initiators.trim();
  let initiators: "*" | string[];
  // blank is the safe default ("allow all"), not "nobody"; denying everyone
  // must be typed explicitly as `none` (shown as such when config has [])
  if (raw === "" || raw === "*") initiators = "*";
  else if (raw.toLowerCase() === "none") initiators = [];
  else initiators = raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  const max = Number(form.max);
  if (!Number.isInteger(max) || max < 0) return { error: "maxConcurrentGoals 必须是非负整数" };
  let env: Record<string, string> = {};
  if (form.env.trim()) {
    let parsed: unknown;
    try { parsed = JSON.parse(form.env); } catch (e) {
      return { error: `executor.env JSON 解析失败: ${String((e as Error)?.message ?? e)}` };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "executor.env 必须是 JSON 对象（键和值都是字符串）" };
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== "string") return { error: `executor.env.${k} 必须是字符串` };
      env[k] = v;
    }
  }
  return {
    executor: {
      workspace: { allow, default: def },
      initiators,
      agents: form.agents,
      claudeAutoApprove: form.claudeAutoApprove,
      ensureWorkspace: form.ensureWorkspace,
      maxConcurrentGoals: max,
      env,
    },
  };
}

/** RFC 7386 merge patch needs explicit nulls to delete removed env keys */
export function envPatch(oldEnv: Record<string, string>, nextEnv: Record<string, string>): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const k of Object.keys(oldEnv)) if (!(k in nextEnv)) out[k] = null;
  for (const [k, v] of Object.entries(nextEnv)) out[k] = v;
  return out;
}

export function ConfigPage(props: { node: Record<string, unknown> | null; onError: (s: string) => void }) {
  const [cfg, setCfg] = useState<ConfigShape | null>(null);
  const [form, setForm] = useState<ExecutorForm>({
    allow: "", def: "", initiators: "*", agents: ["builtin"],
    claudeAutoApprove: false, ensureWorkspace: false, max: "2", env: "",
  });
  const [envSnap, setEnvSnap] = useState<Record<string, unknown> | null>(null);
  const [msg, setMsg] = useState("");
  const [loading, setLoading] = useState(false);
  const load = async () => {
    setLoading(true);
    try {
      const c = await api<ConfigShape>("/api/config");
      setCfg(c);
      setForm(formFromConfig(c));
      const e = await api<{ env: Record<string, unknown> | null }>("/api/env");
      setEnvSnap(e.env);
      setMsg("");
    } catch (e) { props.onError(errText(e)); }
    setLoading(false);
  };
  useEffect(() => { void load(); }, []);

  const save = async (ev: Event) => {
    ev.preventDefault();
    setMsg("");
    if (!cfg) return;
    const parsed = parseExecutorForm(form);
    if (!parsed.executor) { setMsg(parsed.error ?? "配置无效"); return; }
    const oldEnv = (cfg.executor?.env ?? {}) as Record<string, string>;
    const body = {
      executor: {
        ...parsed.executor,
        env: envPatch(oldEnv, parsed.executor.env),
      },
    };
    try {
      const r = await api<{ config: ConfigShape; restartRequired: string[] }>("/api/config", { method: "PUT", body });
      setCfg(r.config);
      setForm(formFromConfig(r.config));
      setMsg(r.restartRequired.length
        ? `已保存；需要 rao restart 生效: ${r.restartRequired.join(", ")}`
        : "已保存并立即生效（executor 策略已更新）");
    } catch (e) { setMsg(errText(e)); }
  };

  const set = <K extends keyof ExecutorForm>(k: K, v: ExecutorForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const toggleAgent = (a: string) => setForm((f) => ({
    ...f,
    agents: f.agents.includes(a) ? f.agents.filter((x) => x !== a) : [...f.agents, a],
  }));
  const server = (props.node?.server ?? {}) as { url?: string | null; fingerprint?: string | null };
  const roles = ((props.node?.roles as string[] | undefined) ?? []);
  const allowCount = form.allow.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).length;
  const core = cfg?.core ?? {};

  return (
    <div>
      <Panel title="节点与接入（只读）">
        <dl class="kv">
          <dt>nodeId</dt><dd>{String(props.node?.nodeId ?? "?")}</dd>
          <dt>角色</dt><dd>{roles.join(", ") || "-"}</dd>
          <dt>server</dt><dd>{server.url ?? "未接入（到「接入」页粘贴 join bundle）"}</dd>
          <dt>server 指纹</dt><dd class="mono small">{server.fingerprint ?? "-"}</dd>
        </dl>
        <p class="muted">角色与 server pin 由 join bundle 决定；接入或更换 server 请到「接入」页粘贴 bundle。</p>
      </Panel>

      <Panel title="Executor 策略（保存后立即生效，无需重启）">
        {!cfg ? <p class="muted">{loading ? "加载中…" : "尚未加载配置"}</p> : (
          <form class="form-col" onSubmit={save}>
            <label>workspace 白名单（每行一个路径，可为 ~/...）
              <textarea rows={4} class="code" spellcheck={false} value={form.allow}
                onInput={(e) => set("allow", (e.target as HTMLTextAreaElement).value)}
                placeholder="/home/me/work" />
            </label>
            {roles.includes("execute") && allowCount === 0 ? (
              <p class="warn">白名单为空：所有派发到本节点的 goal 都会被拒绝（WORKSPACE_DENIED）。</p>
            ) : null}
            <div class="row">
              <label>默认 workspace
                <input value={form.def} onInput={(e) => set("def", (e.target as HTMLInputElement).value)}
                  placeholder="goal 未指定 workspace 时使用" />
              </label>
              <label>允许的发起方（*=全部，none=全部拒绝，或逗号分隔 nodeId；留空按 *）
                <input value={form.initiators} onInput={(e) => set("initiators", (e.target as HTMLInputElement).value)}
                  placeholder="*" />
              </label>
              <label>并发上限
                <input type="number" min="0" step="1" value={form.max}
                  onInput={(e) => set("max", (e.target as HTMLInputElement).value)} />
              </label>
            </div>
            <div class="row">
              <label class="check"><input type="checkbox" checked={form.agents.includes("builtin")}
                onChange={() => toggleAgent("builtin")} />builtin 后端</label>
              <label class="check"><input type="checkbox" checked={form.agents.includes("claude")}
                onChange={() => toggleAgent("claude")} />claude 后端</label>
              <label class="check"><input type="checkbox" checked={form.claudeAutoApprove}
                onChange={(e) => set("claudeAutoApprove", (e.target as HTMLInputElement).checked)} />claudeAutoApprove</label>
              <label class="check"><input type="checkbox" checked={form.ensureWorkspace}
                onChange={(e) => set("ensureWorkspace", (e.target as HTMLInputElement).checked)} />允许 ensureWorkspace（clone）</label>
            </div>
            <label>executor.env 覆盖（JSON 对象，值为字符串；留空表示不覆盖）
              <textarea rows={3} class="code" spellcheck={false} value={form.env}
                onInput={(e) => set("env", (e.target as HTMLTextAreaElement).value)}
                placeholder='{ "HTTP_PROXY": "http://proxy:8080" }' />
            </label>
            <div class="row">
              <button type="submit" disabled={loading}>保存并应用</button>
              <button type="button" onClick={() => void load()}>重新加载</button>
              {msg ? <span class="msg">{msg}</span> : null}
            </div>
            <p class="muted">workspace 白名单只是防误派发的守卫，不是沙箱或隔离；shell 步骤仍以当前用户执行任意命令。发起方填 none 保存为 []（拒绝所有发起方）；留空按 * 处理。</p>
          </form>
        )}
      </Panel>

      <Panel title="工具环境快照（core/env.json）">
        {envSnap ? (
          <dl class="kv">
            <dt>采集时间</dt><dd>{envSnap.capturedMs ? new Date(Number(envSnap.capturedMs)).toLocaleString() : "-"}</dd>
            <dt>PATH</dt><dd class="mono small">{String(envSnap.PATH ?? "")}</dd>
            {envSnap.PATHEXT ? (<><dt>PATHEXT</dt><dd class="mono small">{String(envSnap.PATHEXT)}</dd></>) : null}
          </dl>
        ) : <p class="muted">尚无快照。在节点的 shell 里执行 <span class="mono">rao env refresh</span> 写入 PATH（Windows 加 PATHEXT）；保存后运行中的 executor 立即采用。</p>}
      </Panel>

      <Panel title="core 配置（只读）">
        <dl class="kv">
          <dt>本地 API 端口</dt><dd>{String(core.localPort ?? "-")}</dd>
          <dt>MCP 端口</dt><dd>{String(core.mcpPort ?? "-")}</dd>
          <dt>autoStart</dt><dd>{String(core.autoStart ?? "-")}</dd>
          <dt>managedBy</dt><dd>{String(core.managedBy ?? "-")}</dd>
          <dt>drain 超时</dt><dd>{String(core.drainTimeoutSec ?? "-")} s</dd>
        </dl>
        {cfg ? <details><summary class="muted">只读配置 JSON</summary><pre>{JSON.stringify(cfg, null, 2)}</pre></details> : null}
      </Panel>
    </div>
  );
}
