import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Link2, RefreshCw, Save, ShieldCheck, TestTube2 } from "lucide-react";
import { api, getErrorMessage } from "../lib/api";
import { useAuth, useDeploymentQuery } from "../lib/auth";
import type { AppConfig, BotConfig } from "../lib/types";
import { fmtDate } from "../lib/format";
import { Badge, Button, Card, ErrorState, Field, Input, LoadingState, PageHeader, Select, StatusBadge, TextArea, useToast } from "../components/ui";

export function AppBotPage() {
  const auth = useAuth();
  const queryClient = useQueryClient();
  const toast = useToast();
  const deployment = useDeploymentQuery(auth.can("deployment:read"));
  const appQuery = useQuery({ queryKey: ["app"], queryFn: () => api<AppConfig>("/api/v1/app"), enabled: auth.can("app:read") });
  const botQuery = useQuery({ queryKey: ["bot"], queryFn: () => api<BotConfig>("/api/v1/bot"), enabled: auth.can("bot:read") });

  const [appName, setAppName] = useState("");
  const [callbackUrl, setCallbackUrl] = useState("");
  const [scopes, setScopes] = useState("");
  const [botName, setBotName] = useState("");
  const [visibility, setVisibility] = useState("all");
  const [replyStyle, setReplyStyle] = useState("concise");
  const [cardTemplate, setCardTemplate] = useState("default");
  const [welcome, setWelcome] = useState("");
  const [testResult, setTestResult] = useState<{ ok: boolean; checks: Array<{ name: string; ok: boolean; message: string }>; note?: string } | null>(null);

  useEffect(() => {
    if (appQuery.data) {
      setAppName(appQuery.data.name);
      setCallbackUrl(appQuery.data.callback_url);
      setScopes(appQuery.data.scopes.join(", "));
    }
  }, [appQuery.data]);
  useEffect(() => {
    if (botQuery.data) {
      const config = botQuery.data.config;
      setBotName(botQuery.data.name);
      setVisibility(botQuery.data.visibility);
      setReplyStyle(typeof config.reply_style === "string" ? config.reply_style : "concise");
      setCardTemplate(typeof config.card_template === "string" ? config.card_template : "default");
      setWelcome(typeof config.welcome === "string" ? config.welcome : "");
    }
  }, [botQuery.data]);

  const saveApp = useMutation({
    mutationFn: () => api<AppConfig>("/api/v1/app", {
      method: "PUT",
      headers: appQuery.data ? { "If-Match": `"${appQuery.data.etag}"` } : undefined,
      body: {
        name: appName,
        callback_url: callbackUrl,
        scopes: scopes.split(",").map((item) => item.trim()).filter(Boolean),
      },
    }),
    onSuccess: (data) => {
      queryClient.setQueryData(["app"], data);
      void queryClient.invalidateQueries({ queryKey: ["deployment"] });
      toast.push("应用配置已保存", "success");
    },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  const saveBot = useMutation({
    mutationFn: () => api<BotConfig>("/api/v1/bot", {
      method: "PUT",
      headers: botQuery.data ? { "If-Match": `"${botQuery.data.etag}"` } : undefined,
      body: {
        name: botName,
        visibility,
        config: { ...(botQuery.data?.config ?? {}), reply_style: replyStyle, card_template: cardTemplate, welcome },
      },
    }),
    onSuccess: (data) => {
      queryClient.setQueryData(["bot"], data);
      void queryClient.invalidateQueries({ queryKey: ["deployment"] });
      toast.push("Bot 配置已保存", "success");
    },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  const testConnection = useMutation({
    mutationFn: () => api<{ ok: boolean; checks: Array<{ name: string; ok: boolean; message: string }>; note?: string }>("/api/v1/app/test-connection", { method: "POST" }),
    onSuccess: (data) => { setTestResult(data); toast.push(data.ok ? "连接检查通过" : "连接检查存在失败项", data.ok ? "success" : "error"); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  if (appQuery.isLoading && botQuery.isLoading) return <LoadingState rows={5} />;
  if (appQuery.isError) return <ErrorState message={getErrorMessage(appQuery.error)} onRetry={() => void appQuery.refetch()} />;

  const canWriteApp = auth.can("app:write");
  const canWriteBot = auth.can("bot:write");

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Deployment configuration"
        title="应用与 Bot"
        subtitle="配置当前部署实例绑定的 WPS 应用与机器人。修改仅影响后续新 run；已发布 release 会固定配置快照。"
        actions={<Button onClick={() => { void appQuery.refetch(); void botQuery.refetch(); }}><RefreshCw size={14} />刷新</Button>}
      />

      <div className="grid-2">
        <Card className="card-pad">
          <div className="row-between" style={{ marginBottom: 14 }}>
            <div>
              <h3 style={{ margin: 0 }}>WPS 应用</h3>
              <div className="muted small">回调地址、scope 与密钥引用；不在这里显示明文密钥。</div>
            </div>
            <StatusBadge status={appQuery.data?.status ?? "UNKNOWN"} label={appQuery.data?.status === "ACTIVE" ? "已配置" : appQuery.data?.status} />
          </div>
          <div className="stack">
            <div className="row" style={{ gap: 8 }}>
              <Badge tone="info">{appQuery.data?.app_id}</Badge>
              <span className="muted small">最后更新 {fmtDate(appQuery.data?.updated_at)}</span>
              <span className="muted small">ETag {appQuery.data?.etag}</span>
            </div>
            <Field label="应用名称" required>
              <Input value={appName} onChange={(event) => setAppName(event.target.value)} disabled={!canWriteApp} />
            </Field>
            <Field label="回调地址" hint="WPS 事件/卡片/机器人回调入口；本地演示为 http://localhost:3001/webhooks/wps">
              <Input value={callbackUrl} onChange={(event) => setCallbackUrl(event.target.value)} disabled={!canWriteApp} />
            </Field>
            <Field label="Scopes" hint="逗号分隔；用于校验当前 Agent 工具所需权限。">
              <TextArea rows={3} value={scopes} onChange={(event) => setScopes(event.target.value)} disabled={!canWriteApp} />
            </Field>
            <div className="row">
              <div className="alert alert-info" style={{ flex: 1 }}>
                <ShieldCheck size={15} />
                <span>密钥引用：<code>{appQuery.data?.secret_ref}</code> / <code>{appQuery.data?.encrypt_key_ref}</code>；真实值存储在 KMS/Secrets Manager 中。</span>
              </div>
            </div>
            <div className="row">
              <Button variant="primary" loading={saveApp.isPending} disabled={!canWriteApp} onClick={() => saveApp.mutate()}><Save size={14} />保存应用配置</Button>
              <Button loading={testConnection.isPending} onClick={() => testConnection.mutate()}><TestTube2 size={14} />测试连接</Button>
            </div>
            {testResult ? (
              <div className="stack" style={{ gap: 6 }}>
                <div className="row"><Badge tone={testResult.ok ? "success" : "danger"} dot>{testResult.ok ? "连接检查通过" : "存在失败项"}</Badge></div>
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
          </div>
        </Card>

        <Card className="card-pad">
          <div className="row-between" style={{ marginBottom: 14 }}>
            <div>
              <h3 style={{ margin: 0 }}>应用机器人</h3>
              <div className="muted small">机器人可见范围、回复风格与卡片模板。</div>
            </div>
            <StatusBadge status="ENABLED" label="机器人在线" />
          </div>
          <div className="stack">
            <div className="row" style={{ gap: 8 }}>
              <Badge tone="purple">{botQuery.data?.bot_id}</Badge>
              <span className="muted small">配置版本 v{botQuery.data?.config_version ?? 1}</span>
            </div>
            <Field label="Bot 名称" required>
              <Input value={botName} onChange={(event) => setBotName(event.target.value)} disabled={!canWriteBot} />
            </Field>
            <Field label="可见范围">
              <Select value={visibility} onChange={(event) => setVisibility(event.target.value)} disabled={!canWriteBot}>
                <option value="all">全员可见</option>
                <option value="department">按部门可见</option>
                <option value="users">指定用户</option>
              </Select>
            </Field>
            <div className="grid-2" style={{ gap: 12 }}>
              <Field label="回复风格">
                <Select value={replyStyle} onChange={(event) => setReplyStyle(event.target.value)} disabled={!canWriteBot}>
                  <option value="concise">简洁</option>
                  <option value="balanced">平衡</option>
                  <option value="detailed">详细</option>
                </Select>
              </Field>
              <Field label="卡片模板">
                <Select value={cardTemplate} onChange={(event) => setCardTemplate(event.target.value)} disabled={!canWriteBot}>
                  <option value="default">默认模板</option>
                  <option value="compact">紧凑模板</option>
                </Select>
              </Field>
            </div>
            <Field label="欢迎语" hint="用户首次打开单聊时展示的欢迎语。">
              <TextArea rows={3} value={welcome} onChange={(event) => setWelcome(event.target.value)} disabled={!canWriteBot} />
            </Field>
            <div className="alert">
              <Link2 size={15} />
              <span>当前默认 Agent：<b>{deployment.data?.bot?.default_agent_id ?? "agent_main"}</b>；配置发布页可切换 Agent 版本并创建新 release。</span>
            </div>
            <div className="row">
              <Button variant="primary" loading={saveBot.isPending} disabled={!canWriteBot} onClick={() => saveBot.mutate()}><Save size={14} />保存 Bot 配置</Button>
            </div>
          </div>
        </Card>
      </div>

      <Card className="card-pad">
        <div className="row-between">
          <div>
            <h3 style={{ margin: 0 }}>回调接入说明</h3>
            <p className="muted small" style={{ margin: "5px 0 0" }}>本地演示支持 challenge、事件订阅验签/解密、卡片回调和机器人回调；未签名请求仅在 <code>WPS_ALLOW_UNSIGNED=true</code> 时允许。</p>
          </div>
          <Badge tone="muted">WPS 365 回调</Badge>
        </div>
        <pre className="json-viewer" style={{ marginTop: 12 }}>{`POST /webhooks/wps/challenge   → { "challenge": "..." }
POST /webhooks/wps/event       → 事件订阅 / message.user
POST /webhooks/wps/callback    → card.action / 审批卡片决策
POST /webhooks/wps/bot         → 应用机器人消息
GET  /healthz                  → 服务健康检查`}</pre>
      </Card>
    </div>
  );
}
