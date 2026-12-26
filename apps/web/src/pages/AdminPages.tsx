import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, KeyRound, Pencil, Plus, Power, RefreshCw, Save, ShieldCheck, SlidersHorizontal, TestTube2, Trash2, Users } from "lucide-react";
import { api, getErrorMessage } from "../lib/api";
import { useAuth } from "../lib/auth";
import type { AdminUser, FeatureSwitch, ModelRoute, Quota, SecretMeta } from "../lib/types";
import { fmtDate, fmtNumber, ROLE_LABELS } from "../lib/format";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  ErrorState,
  Field,
  Input,
  LoadingState,
  Modal,
  PageHeader,
  SectionTitle,
  Select,
  StatusBadge,
  Tabs,
  TextArea,
  Toggle,
  useToast,
} from "../components/ui";

interface RouteFormState {
  name: string;
  provider: string;
  model: string;
  base_url: string;
  status: string;
  fallbacks: string;
  max_tokens: string;
  timeout_ms: string;
  max_concurrency: string;
  context_window: string;
  api_key: string;
  clear_api_key: boolean;
}

function emptyRouteForm(): RouteFormState {
  return {
    name: "",
    provider: "openai-compatible",
    model: "",
    base_url: "",
    status: "ACTIVE",
    fallbacks: "[]",
    max_tokens: "32768",
    timeout_ms: "60000",
    max_concurrency: "20",
    context_window: "",
    api_key: "",
    clear_api_key: false,
  };
}

function numberText(value: unknown, fallback: string): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : fallback;
}

function routeFormFrom(route: ModelRoute): RouteFormState {
  const limits = route.limits ?? {};
  return {
    name: route.name,
    provider: route.provider,
    model: route.model,
    base_url: route.base_url ?? "",
    status: route.status,
    fallbacks: JSON.stringify(route.fallbacks ?? [], null, 2),
    max_tokens: numberText(limits.max_tokens, "32768"),
    timeout_ms: numberText(limits.timeout_ms, "60000"),
    max_concurrency: numberText(limits.max_concurrency, "20"),
    context_window: typeof limits.context_window === "number" ? String(limits.context_window) : "",
    api_key: "",
    clear_api_key: false,
  };
}

function parseRouteLimits(form: RouteFormState): Record<string, number> {
  const limits: Record<string, number> = {};
  for (const key of ["max_tokens", "timeout_ms", "max_concurrency"] as const) {
    const raw = form[key].trim();
    const value = Number(raw);
    if (!raw || !Number.isFinite(value) || !Number.isInteger(value)) throw new Error(`${key} 必须是整数`);
    limits[key] = value;
  }
  const contextWindow = form.context_window.trim();
  if (contextWindow) {
    const value = Number(contextWindow);
    if (!Number.isFinite(value) || !Number.isInteger(value)) throw new Error("context_window 必须是整数");
    limits.context_window = value;
  }
  return limits;
}

function parseRouteFallbacks(raw: string): unknown[] {
  const text = raw.trim();
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Fallback 必须是合法 JSON 数组");
  }
  if (!Array.isArray(parsed)) throw new Error("Fallback 必须是 JSON 数组");
  return parsed;
}

export function ModelsPage() {
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const routes = useQuery({ queryKey: ["model-routes"], queryFn: () => api<{ items: ModelRoute[]; providers: Array<Record<string, unknown>> }>("/api/v1/model-routes"), enabled: auth.can("model:read") });
  const quotas = useQuery({ queryKey: ["quotas"], queryFn: () => api<{ items: Quota[] }>("/api/v1/quotas"), enabled: auth.can("model:read") });
  const [routeOpen, setRouteOpen] = useState(false);
  const [editingRoute, setEditingRoute] = useState<ModelRoute | null>(null);
  const [routeForm, setRouteForm] = useState<RouteFormState>(emptyRouteForm());
  const [deleteTarget, setDeleteTarget] = useState<ModelRoute | null>(null);
  const [quotaDraft, setQuotaDraft] = useState<Record<string, number>>({});

  useEffect(() => {
    if (!quotas.data) return;
    const draft: Record<string, number> = {};
    for (const quota of quotas.data.items) draft[quota.id] = quota.limit_value;
    setQuotaDraft(draft);
  }, [quotas.data]);

  function updateRouteForm<K extends keyof RouteFormState>(key: K, value: RouteFormState[K]): void {
    setRouteForm((current) => ({ ...current, [key]: value }));
  }

  function openCreateRoute(): void {
    setEditingRoute(null);
    setRouteForm(emptyRouteForm());
    setRouteOpen(true);
  }

  function openEditRoute(route: ModelRoute): void {
    setEditingRoute(route);
    setRouteForm(routeFormFrom(route));
    setRouteOpen(true);
  }

  function routePayload(): Record<string, unknown> {
    if (!routeForm.name.trim() || !routeForm.provider.trim() || !routeForm.model.trim()) {
      throw new Error("路由名称、Provider 和模型必填");
    }
    const payload: Record<string, unknown> = {
      name: routeForm.name.trim(),
      provider: routeForm.provider.trim(),
      model: routeForm.model.trim(),
      base_url: routeForm.base_url.trim(),
      status: routeForm.status,
      fallbacks: parseRouteFallbacks(routeForm.fallbacks),
      limits: parseRouteLimits(routeForm),
    };
    if (routeForm.api_key.trim()) payload.api_key = routeForm.api_key.trim();
    if (routeForm.clear_api_key) payload.clear_api_key = true;
    return payload;
  }

  const saveRoute = useMutation({
    mutationFn: () => api(editingRoute ? `/api/v1/model-routes/${editingRoute.id}` : "/api/v1/model-routes", {
      method: editingRoute ? "PATCH" : "POST",
      body: routePayload(),
    }),
    onSuccess: () => {
      toast.push(editingRoute ? "模型路由已更新" : "模型路由已创建", "success");
      setRouteOpen(false);
      setEditingRoute(null);
      void queryClient.invalidateQueries({ queryKey: ["model-routes"] });
      void queryClient.invalidateQueries({ queryKey: ["agents"] });
    },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });
  const testRoute = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; latency_ms: number }>(`/api/v1/model-routes/${id}/test`, { method: "POST" }),
    onSuccess: (data) => toast.push(`路由测试通过，延迟 ${data.latency_ms} ms`, "success"),
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });
  const toggleRoute = useMutation({
    mutationFn: (route: ModelRoute) => api(`/api/v1/model-routes/${route.id}`, {
      method: "PATCH",
      body: { status: route.status === "ACTIVE" ? "DISABLED" : "ACTIVE" },
    }),
    onSuccess: () => { toast.push("模型路由状态已更新", "success"); void queryClient.invalidateQueries({ queryKey: ["model-routes"] }); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });
  const deleteRoute = useMutation({
    mutationFn: (id: string) => api(`/api/v1/model-routes/${id}`, { method: "DELETE" }),
    onSuccess: () => { toast.push("模型路由已删除", "success"); setDeleteTarget(null); void queryClient.invalidateQueries({ queryKey: ["model-routes"] }); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });
  const saveQuotas = useMutation({
    mutationFn: () => api<{ items: Quota[] }>("/api/v1/quotas", {
      method: "PUT",
      body: { items: (quotas.data?.items ?? []).map((quota) => ({ ...quota, limit_value: quotaDraft[quota.id] ?? quota.limit_value })) },
    }),
    onSuccess: (data) => { queryClient.setQueryData(["quotas"], data); toast.push("配额已保存", "success"); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  if (routes.isLoading || quotas.isLoading) return <LoadingState rows={5} />;
  if (routes.isError) return <ErrorState message={getErrorMessage(routes.error)} onRetry={() => void routes.refetch()} />;

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Model gateway & quotas"
        title="模型与配额"
        subtitle="维护模型路由、模型限额与全局/应用/用户配额。模型调用统一经内部 Model Gateway，供应商密钥只保存 KMS 引用。"
        actions={<Button onClick={() => { void routes.refetch(); void quotas.refetch(); }}><RefreshCw size={14} />刷新</Button>}
      />
      <Card className="card-pad">
        <SectionTitle title="模型路由" subtitle="模型、Base URL 与限额（max_tokens / timeout_ms / max_concurrency）修改后立即生效；被 Release 引用的路由不能停用或删除。" actions={auth.can("model:write") ? <Button variant="primary" size="sm" onClick={openCreateRoute}><Plus size={13} />新增路由</Button> : null} />
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr><th>路由</th><th>Provider / Model</th><th>Fallback</th><th>限额</th><th>引用</th><th>状态</th><th style={{ textAlign: "right" }}>操作</th></tr></thead>
            <tbody>
              {(routes.data?.items ?? []).map((route) => (
                <tr key={route.id}>
                  <td><div className="cell-main">{route.name}</div><div className="cell-sub mono">{route.id} · v{route.version}</div></td>
                  <td><div className="cell-main">{route.provider}</div><div className="cell-sub">{route.model}{route.base_url ? ` · ${route.base_url}` : ""}</div><div className="cell-sub">{route.has_api_key ? `独立 API Key ${route.api_key_fingerprint ?? ""}` : "使用全局 API Key"}</div></td>
                  <td>{route.fallbacks.length ? route.fallbacks.map((item) => typeof item === "string" ? item : JSON.stringify(item)).join(", ") : <span className="muted">—</span>}</td>
                  <td>
                    <div className="cell-main small">max_tokens {String(route.limits.max_tokens ?? "—")}</div>
                    <div className="cell-sub">timeout {String(route.limits.timeout_ms ?? "—")} ms · 并发 {String(route.limits.max_concurrency ?? "—")}{route.limits.context_window ? ` · 上下文 ${String(route.limits.context_window)}` : ""}</div>
                  </td>
                  <td>{route.used_by_releases ? <Badge tone="info">{route.used_by_releases} 个 Active</Badge> : <span className="muted">—</span>}</td>
                  <td><StatusBadge status={route.status} label={route.status === "ACTIVE" ? "启用" : route.status === "DISABLED" ? "停用" : route.status} /></td>
                  <td>
                    <div className="cell-actions">
                      <Button size="sm" loading={testRoute.isPending && testRoute.variables === route.id} onClick={() => testRoute.mutate(route.id)}><TestTube2 size={13} />测试</Button>
                      {auth.can("model:write") ? (
                        <>
                          <Button size="sm" onClick={() => openEditRoute(route)}><Pencil size={13} />编辑</Button>
                          <Button size="sm" loading={toggleRoute.isPending && toggleRoute.variables?.id === route.id} onClick={() => toggleRoute.mutate(route)}>
                            <Power size={13} />{route.status === "ACTIVE" ? "停用" : "启用"}
                          </Button>
                          <Button size="sm" variant="danger" onClick={() => setDeleteTarget(route)}><Trash2 size={13} />删除</Button>
                        </>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card className="card-pad">
        <SectionTitle title="应用 / 用户 / Agent 配额" subtitle="配额在工具授权与模型网关执行；修改写入审计。" actions={auth.can("quota:write") ? <Button variant="primary" size="sm" loading={saveQuotas.isPending} onClick={() => saveQuotas.mutate()}><Save size={13} />保存配额</Button> : null} />
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr><th>Scope</th><th>维度</th><th>窗口</th><th>限额</th><th>更新时间</th></tr></thead>
            <tbody>
              {(quotas.data?.items ?? []).map((quota) => (
                <tr key={quota.id}>
                  <td><div className="cell-main">{quota.scope_type}</div><div className="cell-sub mono">{quota.scope_id}</div></td>
                  <td><Badge tone="muted">{quota.dimension}</Badge></td>
                  <td>{quota.window_seconds >= 86400 ? `${quota.window_seconds / 86400} 天` : `${quota.window_seconds / 3600} 小时`}</td>
                  <td>
                    <Input
                      type="number"
                      className="input-sm"
                      style={{ width: 140 }}
                      value={quotaDraft[quota.id] ?? quota.limit_value}
                      disabled={!auth.can("quota:write")}
                      onChange={(event) => setQuotaDraft((current) => ({ ...current, [quota.id]: Number(event.target.value) }))}
                    />
                    <span className="muted small" style={{ marginLeft: 6 }}>（当前 {fmtNumber(quota.limit_value)}）</span>
                  </td>
                  <td>{fmtDate(quota.updated_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Modal
        open={routeOpen}
        title={editingRoute ? "编辑模型路由" : "新增模型路由"}
        subtitle="配置 OpenAI-compatible 模型网关、模型名与模型限额；保存后新的模型调用立即使用新配置"
        width={760}
        onClose={() => { setRouteOpen(false); setEditingRoute(null); }}
        footer={(
          <>
            <Button onClick={() => { setRouteOpen(false); setEditingRoute(null); }}>取消</Button>
            <Button variant="primary" loading={saveRoute.isPending} onClick={() => saveRoute.mutate()}>
              <Save size={13} />{editingRoute ? "保存修改" : "创建"}
            </Button>
          </>
        )}
      >
        <div className="grid-2">
          <Field label="路由名称" required><Input value={routeForm.name} onChange={(event) => updateRouteForm("name", event.target.value)} placeholder="例如 enterprise-route" /></Field>
          <Field label="状态"><Select value={routeForm.status} onChange={(event) => updateRouteForm("status", event.target.value)}><option value="ACTIVE">启用</option><option value="DISABLED">停用</option></Select></Field>
          <Field label="Provider" required><Select value={routeForm.provider} onChange={(event) => updateRouteForm("provider", event.target.value)}><option value="openai-compatible">openai-compatible</option></Select></Field>
          <Field label="模型" required><Input value={routeForm.model} onChange={(event) => updateRouteForm("model", event.target.value)} placeholder="例如 deepseek-chat" /></Field>
          <div style={{ gridColumn: "1 / -1" }}>
            <Field label="Base URL" hint="留空则使用环境变量 MODEL_BASE_URL"><Input value={routeForm.base_url} onChange={(event) => updateRouteForm("base_url", event.target.value)} placeholder="https://model-gateway.internal/v1" /></Field>
          </div>
          <div style={{ gridColumn: "1 / -1" }}>
            <Field
              label="API Key"
              hint={editingRoute?.has_api_key
                ? `当前已保存 ${editingRoute.api_key_fingerprint ?? ""}；留空保持不变，输入新值则轮换`
                : "留空则使用全局模型密钥（Vault: model_api_key / MODEL_API_KEY）；填写后仅保存到 Vault，并只展示指纹"}
            >
              <Input
                type="password"
                value={routeForm.api_key}
                disabled={routeForm.clear_api_key}
                onChange={(event) => updateRouteForm("api_key", event.target.value)}
                placeholder={editingRoute?.has_api_key ? "输入新 API Key 进行轮换" : "sk-..."}
                autoComplete="new-password"
              />
              {editingRoute?.has_api_key ? (
                <label className="row small" style={{ gap: 6, marginTop: 6, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={routeForm.clear_api_key}
                    onChange={(event) => {
                      updateRouteForm("clear_api_key", event.target.checked);
                      if (event.target.checked) updateRouteForm("api_key", "");
                    }}
                  />
                  清除已保存的独立 API Key，回退全局密钥
                </label>
              ) : null}
            </Field>
          </div>
        </div>

        <div className="eyebrow" style={{ marginTop: 6 }}>模型限额</div>
        <div className="grid-3">
          <Field label="max_tokens" required hint="单次最大输出 token，范围 256-524288">
            <Input type="number" min={256} max={524288} value={routeForm.max_tokens} onChange={(event) => updateRouteForm("max_tokens", event.target.value)} />
          </Field>
          <Field label="timeout_ms" required hint="单次模型请求超时毫秒，1000-600000">
            <Input type="number" min={1000} max={600000} value={routeForm.timeout_ms} onChange={(event) => updateRouteForm("timeout_ms", event.target.value)} />
          </Field>
          <Field label="max_concurrency" required hint="该路由允许的并发模型请求数，1-1000">
            <Input type="number" min={1} max={1000} value={routeForm.max_concurrency} onChange={(event) => updateRouteForm("max_concurrency", event.target.value)} />
          </Field>
        </div>
        <div className="grid-2">
          <Field label="context_window" hint="可选，留空使用 MODEL_CONTEXT_WINDOW">
            <Input type="number" min={1024} value={routeForm.context_window} onChange={(event) => updateRouteForm("context_window", event.target.value)} placeholder="例如 128000" />
          </Field>
          <Field label="Fallback" hint="JSON 数组，例如 [&quot;route_backup&quot;]">
            <TextArea rows={3} value={routeForm.fallbacks} onChange={(event) => updateRouteForm("fallbacks", event.target.value)} />
          </Field>
        </div>
        <p className="muted small" style={{ marginTop: 4 }}>
          限额会用于真实模型请求：max_tokens 作为输出上限，timeout_ms 作为模型请求超时，max_concurrency 通过 Redis 做跨实例并发控制。被 Release 引用的路由不能停用或删除，但修改模型或限额会立即影响引用它的 Release。
        </p>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="删除模型路由"
        description={`确定删除模型路由「${deleteTarget?.name ?? ""}」？被 Release 引用的路由不能删除，只能停用。`}
        confirmLabel="删除"
        danger
        loading={deleteRoute.isPending}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => { if (deleteTarget) deleteRoute.mutate(deleteTarget.id); }}
      />
    </div>
  );
}

export function SecurityPage() {
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState("users");
  const users = useQuery({ queryKey: ["admin-users"], queryFn: () => api<{ items: AdminUser[] }>("/api/v1/admin-users"), enabled: auth.can("security:manage") });
  const roles = useQuery({ queryKey: ["roles"], queryFn: () => api<{ items: Array<{ role: string; label: string; permissions: string[] }> }>("/api/v1/roles"), enabled: auth.can("security:manage") });
  const secrets = useQuery({ queryKey: ["secrets"], queryFn: () => api<{ items: SecretMeta[] }>("/api/v1/secrets"), enabled: auth.can("security:manage") });
  const switches = useQuery({ queryKey: ["switches"], queryFn: () => api<{ items: FeatureSwitch[] }>("/api/v1/ops/switches"), enabled: auth.can("ops:read") });
  const [rotateSecret, setRotateSecret] = useState<SecretMeta | null>(null);
  const [secretValue, setSecretValue] = useState("");
  const [switchTarget, setSwitchTarget] = useState<{ item: FeatureSwitch; next: boolean } | null>(null);

  const updateRole = useMutation({
    mutationFn: (input: { id: string; role: string }) => api(`/api/v1/admin-users/${input.id}/role`, { method: "PATCH", body: { role: input.role } }),
    onSuccess: () => { toast.push("角色已更新", "success"); void queryClient.invalidateQueries({ queryKey: ["admin-users"] }); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });
  const rotate = useMutation({
    mutationFn: () => api(`/api/v1/secrets/${rotateSecret?.name}`, { method: "POST", body: { value: secretValue } }),
    onSuccess: () => { toast.push("密钥引用已轮换（仅保存指纹，不返回原值）", "success"); setRotateSecret(null); setSecretValue(""); void queryClient.invalidateQueries({ queryKey: ["secrets"] }); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });
  const toggleSwitch = useMutation({
    mutationFn: (input: { key: string; enabled: boolean; reason: string }) => api("/api/v1/ops/switches", { method: "POST", body: input }),
    onSuccess: () => { toast.push("Kill switch 已更新", "success"); setSwitchTarget(null); void queryClient.invalidateQueries({ queryKey: ["switches"] }); void queryClient.invalidateQueries({ queryKey: ["runtime-overview"] }); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  if (users.isLoading) return <LoadingState rows={5} />;
  if (users.isError) return <ErrorState message={getErrorMessage(users.error)} onRetry={() => void users.refetch()} />;

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Security & governance"
        title="安全与权限"
        subtitle="本地管理员角色、密钥引用、Kill Switch 与审计相关设置。生产环境应接入企业 OIDC/SSO、KMS、IP 白名单和密钥轮换流程。"
      />
      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          { key: "users", label: "用户与角色", count: users.data?.items.length },
          { key: "roles", label: "权限矩阵" },
          { key: "secrets", label: "密钥引用", count: secrets.data?.items.length },
          { key: "switches", label: "Kill Switch", count: switches.data?.items.length },
        ]}
      />
      {tab === "users" ? (
        <Card className="card-pad">
          <SectionTitle title="管理台用户" subtitle="本地账号；生产环境由 OIDC 组/角色映射替代。" />
          <div className="table-wrap">
            <table className="data-table">
              <thead><tr><th>用户</th><th>WPS 用户 ID</th><th>角色</th><th>最近登录</th><th>状态</th></tr></thead>
              <tbody>
                {(users.data?.items ?? []).map((user) => (
                  <tr key={user.id}>
                    <td><div className="cell-main">{user.name}</div><div className="cell-sub">{user.email}</div></td>
                    <td className="mono small">{user.wps_user_id ?? "—"}</td>
                    <td>
                      <Select value={user.role} onChange={(event) => updateRole.mutate({ id: user.id, role: event.target.value })} style={{ width: 160 }}>
                        {Object.entries(ROLE_LABELS).map(([role, label]) => <option key={role} value={role}>{label}</option>)}
                      </Select>
                    </td>
                    <td>{fmtDate(user.last_login_at)}</td>
                    <td><StatusBadge status={user.status} label={user.status === "ACTIVE" ? "正常" : user.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ) : null}
      {tab === "roles" ? (
        <Card className="card-pad">
          <SectionTitle title="内置角色与权限" subtitle="后端强制校验；前端只做展示控制。" />
          <div className="grid-2">
            {(roles.data?.items ?? []).map((role) => (
              <Card key={role.role} className="card-pad" style={{ boxShadow: "none" }}>
                <div className="row-between"><h3 style={{ margin: 0 }}>{role.label}</h3><Badge tone="muted">{role.role}</Badge></div>
                <div className="row" style={{ marginTop: 10, gap: 5 }}>
                  {role.permissions.map((permission) => <Badge tone="info" key={permission}>{permission}</Badge>)}
                </div>
              </Card>
            ))}
          </div>
        </Card>
      ) : null}
      {tab === "secrets" ? (
        <Card className="card-pad">
          <SectionTitle title="密钥引用" subtitle="数据库只存引用与指纹；本页写入只提交到 KMS 抽象层，不返回明文。" />
          <div className="table-wrap">
            <table className="data-table">
              <thead><tr><th>引用</th><th>用途</th><th>指纹</th><th>状态</th><th>更新时间</th><th style={{ textAlign: "right" }}>操作</th></tr></thead>
              <tbody>
                {(secrets.data?.items ?? []).map((secret) => (
                  <tr key={secret.name}>
                    <td><div className="cell-main mono">{secret.name}</div></td>
                    <td className="small">{secret.purpose}</td>
                    <td className="mono">{secret.fingerprint}</td>
                    <td><Badge tone="success" dot>{secret.status}</Badge></td>
                    <td>{fmtDate(secret.updated_at)}</td>
                    <td><div className="cell-actions"><Button size="sm" onClick={() => { setRotateSecret(secret); setSecretValue(""); }}><KeyRound size={13} />轮换</Button></div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ) : null}
      {tab === "switches" ? (
        <Card className="card-pad">
          <SectionTitle title="部署级 Kill Switch" subtitle="紧急停用写工具、插件或后台任务；立即影响新执行路径，需记录原因。" />
          <div className="stack" style={{ gap: 10 }}>
            {(switches.data?.items ?? []).map((item) => (
              <div className="health-item" key={item.key} style={{ alignItems: "center" }}>
                <SlidersHorizontal size={16} style={{ color: "var(--muted)" }} />
                <div className="health-meta">
                  <div className="health-name">{item.key}</div>
                  <div className="health-sub">{item.reason || "无说明"} · 最近更新 {fmtDate(item.updated_at)} by {item.updated_by ?? "system"}</div>
                </div>
                <Toggle checked={item.enabled} disabled={!auth.can("ops:switch")} label={item.key} onChange={(next) => setSwitchTarget({ item, next })} />
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      <Modal open={Boolean(rotateSecret)} title={`轮换密钥：${rotateSecret?.name ?? ""}`} subtitle="写入值仅提交一次，不保存在浏览器、不返回明文；后端只更新指纹。" onClose={() => setRotateSecret(null)} footer={<><Button onClick={() => setRotateSecret(null)} disabled={rotate.isPending}>取消</Button><Button variant="primary" loading={rotate.isPending} disabled={secretValue.length < 6} onClick={() => rotate.mutate()}><ShieldCheck size={14} />确认轮换</Button></>}>
        <Field label="新密钥值" required hint="至少 6 位；生产环境由密钥管理器实际存储与轮换。">
          <Input type="password" value={secretValue} onChange={(event) => setSecretValue(event.target.value)} autoComplete="new-password" />
        </Field>
        <div className="alert alert-info"><KeyRound size={15} /><span>轮换后旧版本在过渡窗口内仍可用于验签/解密；平台会审计本次操作。</span></div>
      </Modal>

      <ConfirmDialog
        open={Boolean(switchTarget)}
        title={switchTarget ? `${switchTarget.next ? "启用" : "停用"} ${switchTarget.item.key}` : ""}
        description={switchTarget?.next ? "恢复该能力后，后续 run 可按策略使用。" : "停用会立即影响后续 run 的工具/插件/后台任务执行。"}
        danger={!switchTarget?.next}
        requireReason
        confirmLabel={switchTarget?.next ? "确认启用" : "确认停用"}
        loading={toggleSwitch.isPending}
        onClose={() => setSwitchTarget(null)}
        onConfirm={(reason) => { if (switchTarget) toggleSwitch.mutate({ key: switchTarget.item.key, enabled: switchTarget.next, reason }); }}
      >
        {switchTarget ? <div className={`alert ${switchTarget.next ? "alert-info" : "alert-danger"}`}><ShieldCheck size={15} /><span>当前状态：{switchTarget.item.enabled ? "启用" : "停用"} → 变更后：{switchTarget.next ? "启用" : "停用"}。操作会写入审计。</span></div> : null}
      </ConfirmDialog>
    </div>
  );
}
