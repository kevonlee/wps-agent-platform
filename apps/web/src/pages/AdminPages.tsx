import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, KeyRound, Plus, RefreshCw, Save, ShieldCheck, SlidersHorizontal, TestTube2, Users } from "lucide-react";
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

export function ModelsPage() {
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const routes = useQuery({ queryKey: ["model-routes"], queryFn: () => api<{ items: ModelRoute[]; providers: Array<Record<string, unknown>> }>("/api/v1/model-routes"), enabled: auth.can("model:read") });
  const quotas = useQuery({ queryKey: ["quotas"], queryFn: () => api<{ items: Quota[] }>("/api/v1/quotas"), enabled: auth.can("model:read") });
  const [routeOpen, setRouteOpen] = useState(false);
  const [name, setName] = useState("");
  const [provider, setProvider] = useState("faux");
  const [model, setModel] = useState("pi-demo");
  const [baseUrl, setBaseUrl] = useState("");
  const [quotaDraft, setQuotaDraft] = useState<Record<string, number>>({});

  useEffect(() => {
    if (!quotas.data) return;
    const draft: Record<string, number> = {};
    for (const quota of quotas.data.items) draft[quota.id] = quota.limit_value;
    setQuotaDraft(draft);
  }, [quotas.data]);

  const createRoute = useMutation({
    mutationFn: () => api("/api/v1/model-routes", { method: "POST", body: { name, provider, model, base_url: baseUrl, status: "ACTIVE" } }),
    onSuccess: () => { toast.push("模型路由已创建", "success"); setRouteOpen(false); setName(""); void queryClient.invalidateQueries({ queryKey: ["model-routes"] }); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });
  const testRoute = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; latency_ms: number }>(`/api/v1/model-routes/${id}/test`, { method: "POST" }),
    onSuccess: (data) => toast.push(`路由测试通过，延迟 ${data.latency_ms} ms`, "success"),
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
        subtitle="模型路由、fallback、DLP 与配额。模型调用统一经内部 Model Gateway，供应商密钥只保存 KMS 引用。"
        actions={<Button onClick={() => { void routes.refetch(); void quotas.refetch(); }}><RefreshCw size={14} />刷新</Button>}
      />
      <Card className="card-pad">
        <SectionTitle title="模型路由" subtitle="发布版本引用不可变路由；变更路由应创建新版本/新 release。" actions={auth.can("model:write") ? <Button variant="primary" size="sm" onClick={() => setRouteOpen(true)}><Plus size={13} />新增路由</Button> : null} />
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr><th>路由</th><th>Provider / Model</th><th>Fallback</th><th>限额</th><th>引用</th><th>状态</th><th style={{ textAlign: "right" }}>操作</th></tr></thead>
            <tbody>
              {(routes.data?.items ?? []).map((route) => (
                <tr key={route.id}>
                  <td><div className="cell-main">{route.name}</div><div className="cell-sub mono">{route.id} · v{route.version}</div></td>
                  <td><div className="cell-main">{route.provider}</div><div className="cell-sub">{route.model}{route.base_url ? ` · ${route.base_url}` : ""}</div></td>
                  <td>{route.fallbacks.length ? route.fallbacks.map((item) => typeof item === "string" ? item : JSON.stringify(item)).join(", ") : <span className="muted">—</span>}</td>
                  <td><code className="small">{JSON.stringify(route.limits)}</code></td>
                  <td>{route.used_by_releases ? <Badge tone="info">{route.used_by_releases} 个 Active</Badge> : <span className="muted">—</span>}</td>
                  <td><StatusBadge status={route.status} label={route.status === "ACTIVE" ? "可用" : route.status} /></td>
                  <td><div className="cell-actions"><Button size="sm" loading={testRoute.isPending} onClick={() => testRoute.mutate(route.id)}><TestTube2 size={13} />测试</Button></div></td>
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

      <Modal open={routeOpen} title="新增模型路由" subtitle="本地模式支持 faux（Pi Demo Model）或 OpenAI-compatible 网关地址" onClose={() => setRouteOpen(false)} footer={<><Button onClick={() => setRouteOpen(false)}>取消</Button><Button variant="primary" loading={createRoute.isPending} disabled={!name.trim() || !provider.trim() || !model.trim()} onClick={() => createRoute.mutate()}>创建</Button></>}>
        <div className="grid-2">
          <Field label="路由名称" required><Input value={name} onChange={(event) => setName(event.target.value)} placeholder="例如 enterprise-route" /></Field>
          <Field label="Provider" required><Select value={provider} onChange={(event) => { setProvider(event.target.value); if (event.target.value === "faux") { setModel("pi-demo"); setBaseUrl("local://faux"); } }}><option value="faux">faux</option><option value="openai-compatible">openai-compatible</option></Select></Field>
          <Field label="模型" required><Input value={model} onChange={(event) => setModel(event.target.value)} /></Field>
          <Field label="Base URL"><Input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="https://model-gateway.internal/v1" /></Field>
        </div>
      </Modal>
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
          <SectionTitle title="管理台用户" subtitle="本地演示账号；生产环境由 OIDC 组/角色映射替代。" />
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
