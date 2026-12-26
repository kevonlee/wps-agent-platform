import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  CheckCircle2,
  Copy,
  KeyRound,
  Link2,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Save,
  ShieldCheck,
  TestTube2,
  Trash2,
} from "lucide-react";
import { api, getErrorMessage } from "../lib/api";
import { useAuth } from "../lib/auth";
import type { AgentSummary, AppConfig, DeploymentSummary } from "../lib/types";
import { fmtDate } from "../lib/format";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  ErrorState,
  Field,
  Input,
  KpiCard,
  LoadingState,
  Modal,
  PageHeader,
  SectionTitle,
  Select,
  StatusBadge,
  TextArea,
  useToast,
} from "../components/ui";

interface TestResult {
  appId: string;
  appName: string;
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; message: string }>;
  note?: string;
  profile: { name: string; description: string; company_id: string } | null;
  name_synced: boolean;
  synced_name: string | null;
}

interface AppFormState {
  app_id: string;
  name: string;
  callback_url: string;
  scopes: string;
  status: string;
  app_secret: string;
  encrypt_key: string;
  default_agent_id: string;
  reply_style: string;
  card_template: string;
  welcome: string;
}

function emptyAppForm(agentId = ""): AppFormState {
  return {
    app_id: "",
    name: "",
    callback_url: "",
    scopes: "kso.calendar_events.readwrite, kso.file.search, kso.file.read, kso.mailbox.read, kso.mail.read, kso.chat_message.readwrite",
    status: "ACTIVE",
    app_secret: "",
    encrypt_key: "",
    default_agent_id: agentId,
    reply_style: "concise",
    card_template: "default",
    welcome: "你好，我是应用机器人。",
  };
}

function appToForm(app: AppConfig): AppFormState {
  const config = app.bot?.config ?? {};
  return {
    app_id: app.app_id,
    name: app.name,
    callback_url: app.callback_url,
    scopes: app.scopes.join(", "),
    status: app.status,
    app_secret: "",
    encrypt_key: "",
    default_agent_id: app.bot?.default_agent_id ?? "",
    reply_style: typeof config.reply_style === "string" ? config.reply_style : "concise",
    card_template: typeof config.card_template === "string" ? config.card_template : "default",
    welcome: typeof config.welcome === "string" ? config.welcome : "",
  };
}

export function AppBotPage() {
  const auth = useAuth();
  const queryClient = useQueryClient();
  const toast = useToast();
  const browserOrigin = typeof window !== "undefined" ? window.location.origin : "";
  const appsQuery = useQuery({ queryKey: ["apps"], queryFn: () => api<{ items: AppConfig[] }>("/api/v1/apps"), enabled: auth.can("app:read") });
  const agentsQuery = useQuery({ queryKey: ["agents"], queryFn: () => api<{ items: AgentSummary[] }>("/api/v1/agents"), enabled: auth.can("agent:read") });
  const deploymentQuery = useQuery({ queryKey: ["deployment"], queryFn: () => api<DeploymentSummary>("/api/v1/deployment"), enabled: auth.can("deployment:read") });

  const apps = appsQuery.data?.items ?? [];
  const agents = agentsQuery.data?.items ?? [];
  const publicBaseUrl = useMemo(() => {
    const configured = deploymentQuery.data?.public_base_url?.trim();
    if (configured) return configured.replace(/\/+$/, "");
    for (const app of apps) {
      try {
        if (app.callback_url.trim()) return new URL(app.callback_url).origin;
      } catch {
        // Try the next app; malformed recorded callback URLs are ignored.
      }
    }
    return browserOrigin;
  }, [apps, browserOrigin, deploymentQuery.data?.public_base_url]);
  const canWriteApp = auth.can("app:write");

  const [appModal, setAppModal] = useState<{ open: boolean; editing: AppConfig | null }>({ open: false, editing: null });
  const [appForm, setAppForm] = useState<AppFormState>(emptyAppForm);
  const [deleteTarget, setDeleteTarget] = useState<AppConfig | null>(null);
  const [testResult, setTestResult] = useState<TestResult | null>(null);

  const invalidateAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["apps"] }),
      queryClient.invalidateQueries({ queryKey: ["deployment"] }),
      queryClient.invalidateQueries({ queryKey: ["releases"] }),
    ]);
  };

  const openCreateApp = () => {
    setAppForm(emptyAppForm(agents[0]?.id ?? ""));
    setAppModal({ open: true, editing: null });
  };

  const openEditApp = (app: AppConfig) => {
    setAppForm(appToForm(app));
    setAppModal({ open: true, editing: app });
  };

  const saveApp = useMutation({
    mutationFn: () => {
      const editing = appModal.editing;
      const body: Record<string, unknown> = {
        name: appForm.name,
        callback_url: appForm.callback_url,
        scopes: appForm.scopes.split(",").map((item) => item.trim()).filter(Boolean),
        status: appForm.status,
        default_agent_id: appForm.default_agent_id,
        bot_config: {
          reply_style: appForm.reply_style,
          card_template: appForm.card_template,
          welcome: appForm.welcome,
        },
      };
      if (appForm.app_secret.trim()) body.app_secret = appForm.app_secret.trim();
      if (appForm.encrypt_key.trim()) body.encrypt_key = appForm.encrypt_key.trim();
      if (!editing) {
        body.app_id = appForm.app_id.trim();
        if (!body.app_secret) body.app_secret = appForm.app_secret.trim();
      }
      return editing
        ? api<AppConfig>(`/api/v1/apps/${encodeURIComponent(editing.id)}`, {
            method: "PUT",
            headers: { "If-Match": `"${editing.etag}"` },
            body,
          })
        : api<AppConfig>("/api/v1/apps", { method: "POST", body });
    },
    onSuccess: async (data) => {
      await invalidateAll();
      setAppModal({ open: false, editing: null });
      setAppForm(emptyAppForm());
      toast.push(`应用与机器人 ${data.name} 已保存`, "success");
    },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  const toggleAppStatus = useMutation({
    mutationFn: (app: AppConfig) => api<AppConfig>(`/api/v1/apps/${encodeURIComponent(app.id)}`, {
      method: "PUT",
      headers: { "If-Match": `"${app.etag}"` },
      body: { status: app.status === "ACTIVE" ? "DISABLED" : "ACTIVE" },
    }),
    onSuccess: async (data) => {
      await invalidateAll();
      toast.push(`应用 ${data.name} 已${data.status === "ACTIVE" ? "启用" : "停用"}`, "success");
    },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  const deleteMutation = useMutation({
    mutationFn: (app: AppConfig) => api(`/api/v1/apps/${encodeURIComponent(app.id)}`, { method: "DELETE" }),
    onSuccess: async () => {
      await invalidateAll();
      setDeleteTarget(null);
      toast.push("应用与机器人已删除", "success");
    },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  const testConnection = useMutation({
    mutationFn: async (app: AppConfig) => {
      const result = await api<{
        ok: boolean;
        checks: Array<{ name: string; ok: boolean; message: string }>;
        note?: string;
        profile?: { name: string; description: string; company_id: string } | null;
        name_synced?: boolean;
        synced_name?: string | null;
      }>(
        `/api/v1/apps/${encodeURIComponent(app.id)}/test-connection`,
        { method: "POST" },
      );
      return { app, result };
    },
    onSuccess: ({ app, result }) => {
      const syncedName = result.name_synced && result.profile?.name ? result.profile.name : null;
      setTestResult({
        appId: app.id,
        appName: syncedName ?? app.name,
        ok: result.ok,
        checks: result.checks,
        note: result.note,
        profile: result.profile ?? null,
        name_synced: Boolean(result.name_synced),
        synced_name: result.synced_name ?? syncedName,
      });
      if (result.name_synced) void invalidateAll();
      toast.push(
        result.ok
          ? syncedName ? `连接检查通过，已同步 WPS 应用名称：${syncedName}` : "连接检查通过"
          : "连接检查存在失败项",
        result.ok ? "success" : "error",
      );
    },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  const copy = (text: string) => {
    if (!text) return;
    void navigator.clipboard.writeText(text).then(
      () => toast.push("已复制到剪贴板", "success"),
      () => toast.push("复制失败，请手动复制", "error"),
    );
  };

  const stats = useMemo(() => ({
    apps: deploymentQuery.data?.apps_count ?? apps.length,
    activeApps: deploymentQuery.data?.active_apps_count ?? apps.filter((app) => app.status === "ACTIVE").length,
  }), [apps, deploymentQuery.data]);

  const appSaveDisabled = !appForm.name.trim()
    || (!appModal.editing && (!appForm.app_id.trim() || appForm.app_secret.trim().length < 6))
    || !appForm.default_agent_id;

  if (appsQuery.isLoading) return <LoadingState rows={6} />;
  if (appsQuery.isError) return <ErrorState message={getErrorMessage(appsQuery.error)} onRetry={() => void appsQuery.refetch()} />;

  return (
    <div className="stack">
      <PageHeader
        eyebrow="WPS app & application robot"
        title="应用与机器人"
        subtitle="与 WPS 平台保持一致：一个 WPS 应用对应唯一一个应用机器人。需要多个机器人时创建多个 WPS 应用；应用名称自动从 WPS 同步。"
        actions={(
          <div className="row">
            <Button onClick={() => { void appsQuery.refetch(); void deploymentQuery.refetch(); }}><RefreshCw size={14} />刷新</Button>
            {canWriteApp ? <Button onClick={openCreateApp}><Plus size={14} />新增应用</Button> : null}
          </div>
        )}
      />

      <div className="kpi-grid kpi-grid-4">
        <KpiCard label="WPS 应用" value={stats.apps} hint={`${stats.activeApps} 个启用`} tone="info" icon={<ShieldCheck size={17} />} />
        <KpiCard label="应用机器人" value={stats.apps} hint="每个应用固定 1 个" tone="success" icon={<Bot size={17} />} />
        <KpiCard label="事件回调入口" value="按应用隔离" hint="/webhooks/wps/apps/{app_id}/event" tone="default" icon={<Link2 size={17} />} />
        <KpiCard label="密钥托管" value="Vault" hint="页面不显示明文密钥" tone="warning" icon={<KeyRound size={17} />} />
      </div>

      <div className="page-section">
        <SectionTitle
          title="WPS 应用"
          subtitle="应用通过平台维护，不再依赖环境变量硬编码；应用名称自动从 WPS 同步；每个应用固定绑定 1 个应用机器人与 1 个默认 Agent。"
          actions={canWriteApp ? <Button size="sm" onClick={openCreateApp}><Plus size={13} />新增应用</Button> : null}
        />
        {apps.length ? (
          <div className="app-card-grid">
            {apps.map((app) => {
              const eventUrl = `${publicBaseUrl}/webhooks/wps/apps/${encodeURIComponent(app.app_id)}/event`;
              const callbackUrl = `${publicBaseUrl}/webhooks/wps/apps/${encodeURIComponent(app.app_id)}/callback`;
              const botUrl = `${publicBaseUrl}/webhooks/wps/apps/${encodeURIComponent(app.app_id)}/bot`;
              const recordedCallback = app.callback_url.trim();
              const normalizedRecorded = recordedCallback.replace(/\/+$/, "");
              const callbackAligned = normalizedRecorded === eventUrl;
              const legacyCallback = (() => {
                if (!recordedCallback) return false;
                try {
                  return new URL(recordedCallback).pathname.replace(/\/+$/, "") === "/webhooks/wps/event";
                } catch {
                  return normalizedRecorded.endsWith("/webhooks/wps/event");
                }
              })();
              const botConfig = app.bot?.config ?? {};
              const replyStyle = typeof botConfig.reply_style === "string" ? botConfig.reply_style : "concise";
              const cardTemplate = typeof botConfig.card_template === "string" ? botConfig.card_template : "default";
              const welcome = typeof botConfig.welcome === "string" ? botConfig.welcome : "";
              return (
                <Card key={app.id} className="card-pad">
                  <div className="row-between" style={{ alignItems: "flex-start", marginBottom: 10 }}>
                    <div>
                      <div className="row" style={{ gap: 8 }}>
                        <h3 style={{ margin: 0 }}>{app.name}</h3>
                        <StatusBadge status={app.status} label={app.status === "ACTIVE" ? "已启用" : "已停用"} />
                      </div>
                      <div className="row" style={{ gap: 8, marginTop: 6 }}>
                        <Badge tone="info">{app.app_id}</Badge>
                        <span className="muted small">最后更新 {fmtDate(app.updated_at)}</span>
                        <span className="muted small">ETag {app.etag}</span>
                      </div>
                    </div>
                    <Badge tone={app.bot ? "success" : "warning"}>{app.bot ? "1 应用机器人" : "未绑定机器人"}</Badge>
                  </div>

                  <div className="stack" style={{ gap: 10 }}>
                    <div className="stack" style={{ gap: 5 }}>
                      <div className="row-between">
                        <div className="field-label">WPS 平台事件订阅地址（推荐）</div>
                        {callbackAligned ? <Badge tone="success">已对齐</Badge> : legacyCallback ? <Badge tone="warning">平台仍使用旧入口</Badge> : <Badge tone="warning">{recordedCallback ? "记录地址未对齐" : "未记录平台地址"}</Badge>}
                      </div>
                      <div className="row" style={{ gap: 6 }}>
                        <code className="small" style={{ wordBreak: "break-all", flex: 1 }}>{eventUrl}</code>
                        <Button size="sm" onClick={() => copy(eventUrl)}><Copy size={12} /></Button>
                      </div>
                      <div className="muted small">把 WPS 开发者后台「事件与回调配置 → 事件订阅地址」改为这个 URL。一个应用只配这一个地址，不要同时再配通用入口。</div>
                      {recordedCallback && !callbackAligned ? (
                        <div className="alert" style={{ padding: "8px 10px" }}>
                          <Link2 size={14} />
                          <div style={{ minWidth: 0 }}>
                            <div className="small"><b>当前记录的 WPS 地址：</b><code>{recordedCallback}</code></div>
                            {legacyCallback ? null : (
                              <div className="muted small" style={{ marginTop: 3 }}>
                                该记录与推荐地址不一致，仅作备注，不参与服务端路由；请到 WPS 平台核对实际配置。
                              </div>
                            )}
                          </div>
                        </div>
                      ) : null}
                    </div>

                    <details>
                      <summary className="muted small" style={{ cursor: "pointer" }}>其他回调端点（卡片 / 机器人 / 旧通用入口）</summary>
                      <div className="stack" style={{ gap: 5, marginTop: 8 }}>
                        {[["卡片回调", callbackUrl], ["机器人回调", botUrl]].map(([label, url]) => (
                          <div className="row" key={label} style={{ gap: 6, alignItems: "flex-start" }}>
                            <Badge tone="muted">{label}</Badge>
                            <code className="small" style={{ wordBreak: "break-all", flex: 1 }}>{url}</code>
                            <Button size="sm" onClick={() => copy(url)}><Copy size={12} /></Button>
                          </div>
                        ))}
                        <div className="muted small">卡片/机器人回调仅在 WPS 平台分别提供独立配置项时填写；若平台只有一个「事件订阅地址」，只填上方推荐地址即可。</div>
                        <div className="muted small">
                          旧通用入口（仅单应用兼容，不推荐新配置）：
                          <code>{publicBaseUrl}/webhooks/wps/event</code>
                          {" / "}
                          <code>{publicBaseUrl}/webhooks/wps/callback</code>
                          {" / "}
                          <code>{publicBaseUrl}/webhooks/wps/bot</code>
                        </div>
                      </div>
                    </details>

                    <div className="alert" style={{ padding: "8px 10px" }}>
                      <Bot size={14} />
                      <div style={{ minWidth: 0 }}>
                        <div className="small"><b>应用机器人</b> <Badge tone="muted">1:1 绑定</Badge></div>
                        {app.bot ? (
                          <>
                            <div className="small" style={{ marginTop: 3 }}>默认 Agent：{app.bot.default_agent_name ?? app.bot.default_agent_id}</div>
                            <div className="muted small">回复风格 {replyStyle} · 卡片模板 {cardTemplate} · 配置版本 v{app.bot.config_version}</div>
                            {welcome ? <div className="muted small">欢迎语：{welcome}</div> : null}
                          </>
                        ) : (
                          <div className="muted small" style={{ marginTop: 3 }}>尚未绑定默认 Agent，请编辑应用并选择默认 Agent。</div>
                        )}
                      </div>
                    </div>

                    <div className="stack" style={{ gap: 5 }}>
                      <div className="field-label">Scopes</div>
                      <div className="row" style={{ gap: 5 }}>
                        {app.scopes.length ? app.scopes.slice(0, 8).map((scope) => <Badge tone="muted" key={scope}>{scope}</Badge>) : <span className="muted small">尚未配置 scope</span>}
                        {app.scopes.length > 8 ? <Badge tone="muted">+{app.scopes.length - 8}</Badge> : null}
                      </div>
                    </div>

                    <div className="grid-2" style={{ gap: 8 }}>
                      <div className="alert" style={{ padding: "8px 10px" }}>
                        <KeyRound size={14} />
                        <div style={{ minWidth: 0 }}>
                          <div className="small"><b>App Secret</b> <Badge tone={app.secret_configured ? "success" : "danger"}>{app.secret_configured ? "已配置" : "未配置"}</Badge></div>
                          <div className="muted small mono" style={{ wordBreak: "break-all" }}>{app.secret_ref} {app.secret_fingerprint ? `· ${app.secret_fingerprint}` : ""}</div>
                        </div>
                      </div>
                      <div className="alert" style={{ padding: "8px 10px" }}>
                        <KeyRound size={14} />
                        <div style={{ minWidth: 0 }}>
                          <div className="small"><b>Encrypt Key</b> <Badge tone={app.encrypt_key_configured ? "success" : "danger"}>{app.encrypt_key_configured ? "已配置" : "未配置"}</Badge></div>
                          <div className="muted small mono" style={{ wordBreak: "break-all" }}>{app.encrypt_key_ref} {app.encrypt_key_fingerprint ? `· ${app.encrypt_key_fingerprint}` : ""}</div>
                        </div>
                      </div>
                    </div>

                    <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
                      {canWriteApp ? <Button variant="primary" size="sm" onClick={() => openEditApp(app)}><Pencil size={13} />编辑应用与机器人</Button> : null}
                      <Button size="sm" loading={testConnection.isPending} onClick={() => testConnection.mutate(app)}><TestTube2 size={13} />测试连接</Button>
                      {canWriteApp ? (
                        <Button size="sm" loading={toggleAppStatus.isPending} onClick={() => toggleAppStatus.mutate(app)}><Power size={13} />{app.status === "ACTIVE" ? "停用" : "启用"}</Button>
                      ) : null}
                      {canWriteApp ? (
                        <Button size="sm" variant="danger" onClick={() => setDeleteTarget(app)}><Trash2 size={13} />删除</Button>
                      ) : null}
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>
        ) : (
          <div className="empty-state" style={{ padding: 30 }}>
            <div className="empty-icon"><ShieldCheck size={18} /></div>
            <h3>尚未配置 WPS 应用</h3>
            <p>点击「新增应用」，填写 WPS 开放平台的 App ID、App Secret、Encrypt Key 与回调地址；保存后自动创建对应的唯一应用机器人。</p>
            {canWriteApp ? <Button variant="primary" onClick={openCreateApp}><Plus size={14} />新增应用</Button> : null}
          </div>
        )}
      </div>

      <Card className="card-pad callback-guide">
        <details>
          <summary>
            <div>
              <h3>回调接入说明</h3>
              <p className="muted small">WPS 平台中一个应用只有一个应用机器人；事件订阅地址按应用配置，不需要再区分 Bot。</p>
            </div>
            <Badge tone="muted">WPS 365 回调</Badge>
          </summary>
        <pre className="json-viewer">{`【必须配置】WPS 开发者后台 → 事件与回调配置 → 事件订阅地址
${publicBaseUrl}/webhooks/wps/apps/{app_id}/event
每个应用只配置这一个地址；{app_id} 是 WPS App ID。
不要同时填写旧通用入口 /webhooks/wps/event。

【仅当平台单独提供配置项时】
卡片回调：${publicBaseUrl}/webhooks/wps/apps/{app_id}/callback
机器人回调：${publicBaseUrl}/webhooks/wps/apps/{app_id}/bot

【兼容旧入口：仅单应用/历史配置保留，不推荐新配置】
${publicBaseUrl}/webhooks/wps/event
${publicBaseUrl}/webhooks/wps/callback
${publicBaseUrl}/webhooks/wps/bot

GET  ${publicBaseUrl}/healthz → 服务健康检查`}</pre>
        </details>
      </Card>

      <Modal
        open={appModal.open}
        title={appModal.editing ? `编辑应用与机器人：${appModal.editing.name}` : "新增 WPS 应用与机器人"}
        subtitle="密钥仅写入 Vault，保存后页面只展示引用与指纹；每个应用固定对应一个应用机器人。"
        onClose={() => setAppModal({ open: false, editing: null })}
        width={680}
        footer={(
          <>
            <Button onClick={() => setAppModal({ open: false, editing: null })}>取消</Button>
            <Button variant="primary" loading={saveApp.isPending} disabled={!canWriteApp || appSaveDisabled} onClick={() => saveApp.mutate()}><Save size={14} />保存应用与机器人</Button>
          </>
        )}
      >
        <div className="stack">
          <div className="grid-2">
            <Field label="WPS App ID" required hint={appModal.editing ? "App ID 创建后不可修改" : "WPS 开放平台中的应用 App ID"}>
              <Input value={appForm.app_id} disabled={Boolean(appModal.editing)} onChange={(event) => setAppForm((current) => ({ ...current, app_id: event.target.value }))} placeholder="例如 AK2026..." />
            </Field>
            <Field label="应用名称" required hint="创建、轮换密钥或点击「测试连接」时会从 WPS 自动同步应用名称并覆盖此值；获取失败时保留此处填写的名称。">
              <Input value={appForm.name} onChange={(event) => setAppForm((current) => ({ ...current, name: event.target.value }))} placeholder="例如 nico" />
            </Field>
          </div>
          <Field label="WPS 平台已配置的事件订阅地址（仅记录）" hint="仅用于记录与核对 WPS 开发者后台的实际地址，不参与服务端路由。推荐填写按应用事件 URL，不要同时填写通用入口。">
            <div className="row" style={{ gap: 6, alignItems: "flex-start" }}>
              <Input
                value={appForm.callback_url}
                onChange={(event) => setAppForm((current) => ({ ...current, callback_url: event.target.value }))}
                placeholder={`${publicBaseUrl}/webhooks/wps/apps/${appForm.app_id.trim() || "AK..."}/event`}
              />
              {appForm.app_id.trim() ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => setAppForm((current) => ({ ...current, callback_url: `${publicBaseUrl}/webhooks/wps/apps/${encodeURIComponent(current.app_id.trim())}/event` }))}
                >
                  填入推荐地址
                </Button>
              ) : null}
            </div>
          </Field>
          <div className="grid-2">
            <Field label="状态">
              <Select value={appForm.status} onChange={(event) => setAppForm((current) => ({ ...current, status: event.target.value }))}>
                <option value="ACTIVE">启用</option>
                <option value="DISABLED">停用</option>
              </Select>
            </Field>
            <Field label="Scopes" hint="逗号分隔；用于校验当前应用所需权限。">
              <Input value={appForm.scopes} onChange={(event) => setAppForm((current) => ({ ...current, scopes: event.target.value }))} placeholder="kso.calendar_events.readwrite, kso.file.search" />
            </Field>
          </div>
          <div className="grid-2">
            <Field label="App Secret" required={!appModal.editing} hint={appModal.editing ? "留空表示不修改；填写则轮换密钥" : "用于事件验签与解密，至少 6 位"}>
              <Input type="password" autoComplete="new-password" value={appForm.app_secret} onChange={(event) => setAppForm((current) => ({ ...current, app_secret: event.target.value }))} placeholder={appModal.editing ? "留空不修改 App Secret" : "填写 WPS App Secret"} />
            </Field>
            <Field label="Encrypt Key" hint={appModal.editing ? "留空表示不修改；填写则轮换 Encrypt Key" : "用于 KSO-1 卡片回调查验；可稍后补充"}>
              <Input type="password" autoComplete="new-password" value={appForm.encrypt_key} onChange={(event) => setAppForm((current) => ({ ...current, encrypt_key: event.target.value }))} placeholder={appModal.editing ? "留空不修改 Encrypt Key" : "填写 WPS Encrypt Key"} />
            </Field>
          </div>

          <div className="field-label">应用机器人（每个应用固定 1 个，名称跟随应用名称）</div>
          <div className="grid-2">
            <Field label="默认 Agent" required hint="该应用机器人的新会话按此 Agent 的发布配置运行。">
              <Select value={appForm.default_agent_id} onChange={(event) => setAppForm((current) => ({ ...current, default_agent_id: event.target.value }))}>
                <option value="">请选择 Agent</option>
                {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}（{agent.id}）</option>)}
                {!agents.length && appForm.default_agent_id ? <option value={appForm.default_agent_id}>{appForm.default_agent_id}</option> : null}
              </Select>
            </Field>
            <Field label="回复风格">
              <Select value={appForm.reply_style} onChange={(event) => setAppForm((current) => ({ ...current, reply_style: event.target.value }))}>
                <option value="concise">简洁</option>
                <option value="balanced">平衡</option>
                <option value="detailed">详细</option>
              </Select>
            </Field>
          </div>
          <div className="grid-2">
            <Field label="卡片模板">
              <Select value={appForm.card_template} onChange={(event) => setAppForm((current) => ({ ...current, card_template: event.target.value }))}>
                <option value="default">默认模板</option>
                <option value="compact">紧凑模板</option>
              </Select>
            </Field>
            <Field label="可见范围" hint="与 WPS 平台保持一致：可见范围在 WPS 开发者后台配置。">
              <Input value="由 WPS 平台管理" disabled />
            </Field>
          </div>
          <Field label="欢迎语" hint="用户首次打开单聊时展示的欢迎语。">
            <TextArea rows={3} value={appForm.welcome} onChange={(event) => setAppForm((current) => ({ ...current, welcome: event.target.value }))} />
          </Field>
          {appModal.editing ? (
            <div className="alert alert-info">
              <ShieldCheck size={15} />
              <span>密钥引用：<code>{appModal.editing.secret_ref}</code> / <code>{appModal.editing.encrypt_key_ref}</code>；修改后立即影响后续事件验签与出站调用。</span>
            </div>
          ) : null}
        </div>
      </Modal>

      <Modal
        open={Boolean(testResult)}
        title={testResult ? `连接检查：${testResult.appName}` : "连接检查"}
        subtitle="校验应用配置、Vault 密钥引用、WPS 应用名称与默认 Agent 绑定；真实事件与出站链路由运行日志验证。"
        onClose={() => setTestResult(null)}
        width={560}
        footer={<Button onClick={() => setTestResult(null)}>关闭</Button>}
      >
        {testResult ? (
          <div className="stack" style={{ gap: 8 }}>
            <div className="row"><Badge tone={testResult.ok ? "success" : "danger"} dot>{testResult.ok ? "全部通过" : "存在失败项"}</Badge></div>
            {testResult.checks.map((check) => (
              <div className="row small" key={check.name}>
                {check.ok ? <CheckCircle2 size={14} color="var(--success)" /> : <span style={{ color: "var(--danger)" }}>✕</span>}
                <span className="muted">{check.name}</span>
                <span>{check.message}</span>
              </div>
            ))}
            {testResult.note ? <div className="muted small">{testResult.note}</div> : null}
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="删除应用与机器人"
        description="删除应用会同时删除其唯一应用机器人和关联密钥；已有历史会话的应用请改为停用。"
        confirmLabel="确认删除"
        danger
        loading={deleteMutation.isPending}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && deleteMutation.mutate(deleteTarget)}
      >
        <div className="muted small">
          {`应用：${deleteTarget?.name ?? ""}（${deleteTarget?.app_id ?? ""}）`}
        </div>
      </ConfirmDialog>
    </div>
  );
}
