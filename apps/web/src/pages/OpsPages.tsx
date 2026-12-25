import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  ArrowDownToLine,
  Download,
  Eye,
  FileDown,
  Gauge,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Timer,
} from "lucide-react";
import type { EChartsOption } from "echarts";
import { api, getErrorMessage } from "../lib/api";
import { useAuth } from "../lib/auth";
import type { AuditLog, DlqMessage, MetricsResponse, RuntimeOverview, ServiceHealth } from "../lib/types";
import { fmtDate, fmtDateShort, fmtNumber, statusTone } from "../lib/format";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Field,
  Input,
  JsonViewer,
  KpiCard,
  LoadingState,
  Modal,
  PageHeader,
  SectionTitle,
  Select,
  StatusBadge,
  useToast,
} from "../components/ui";
import { Chart } from "../components/Chart";

function chartOption(metrics: MetricsResponse | undefined, seriesDefs: Array<{ key: string; label: string; color: string }>): EChartsOption {
  const timestamps = metrics?.series[0]?.points.map((point) => new Date(point.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })) ?? [];
  return {
    grid: { left: 42, right: 16, top: 28, bottom: 26 },
    tooltip: { trigger: "axis" },
    legend: { top: 0, right: 0, icon: "circle", itemWidth: 8, itemHeight: 8, textStyle: { fontSize: 11, color: "#64748b" } },
    xAxis: { type: "category", boundaryGap: false, data: timestamps, axisLine: { lineStyle: { color: "#e2e8f0" } }, axisLabel: { color: "#94a3b8", fontSize: 10 }, axisTick: { show: false } },
    yAxis: { type: "value", splitLine: { lineStyle: { color: "#eef2f7" } }, axisLabel: { color: "#94a3b8", fontSize: 10 } },
    series: seriesDefs.map((def) => ({
      name: def.label,
      type: "line" as const,
      smooth: true,
      showSymbol: false,
      lineStyle: { width: 2, color: def.color },
      itemStyle: { color: def.color },
      data: metrics?.series.find((entry) => entry.metric === def.key)?.points.map((point) => point.value) ?? [],
    })),
  };
}

export function RuntimePage() {
  const auth = useAuth();
  const queryClient = useQueryClient();
  const [range, setRange] = useState("24h");
  const overview = useQuery({
    queryKey: ["runtime-overview"],
    queryFn: () => api<RuntimeOverview>("/api/v1/runtime/overview"),
    enabled: auth.can("ops:read"),
    refetchInterval: 15000,
  });
  const metrics = useQuery({
    queryKey: ["runtime-metrics", range],
    queryFn: () => api<MetricsResponse>(`/api/v1/runtime/metrics?range=${range}`),
    enabled: auth.can("ops:read"),
    staleTime: 20000,
  });

  useEffect(() => {
    if (!auth.can("ops:read")) return;
    const source = new EventSource("/api/v1/runtime/stream");
    const refresh = () => {
      void queryClient.invalidateQueries({ queryKey: ["runtime-overview"] });
      void queryClient.invalidateQueries({ queryKey: ["runtime-overview-mini"] });
      void queryClient.invalidateQueries({ queryKey: ["runtime-metrics", range] });
    };
    source.addEventListener("overview", (event) => {
      try { queryClient.setQueryData(["runtime-overview"], JSON.parse((event as MessageEvent).data) as RuntimeOverview); } catch { refresh(); }
    });
    source.addEventListener("runtime.updated", refresh);
    return () => source.close();
  }, [auth, queryClient, range]);

  const activeOption = useMemo(() => chartOption(metrics.data, [
    { key: "active_runs", label: "活跃 Run", color: "#2563eb" },
    { key: "queue_depth", label: "排队", color: "#f59e0b" },
    { key: "worker_utilization", label: "Worker 利用率", color: "#10b981" },
  ]), [metrics.data]);
  const callbackOption = useMemo(() => chartOption(metrics.data, [
    { key: "callback_qps", label: "回调 QPS", color: "#0ea5e9" },
    { key: "callback_p99_ms", label: "p99 ms", color: "#8b5cf6" },
  ]), [metrics.data]);
  const reliabilityOption = useMemo(() => chartOption(metrics.data, [
    { key: "model_error_rate", label: "模型错误率", color: "#ef4444" },
    { key: "outbound_failures", label: "出站失败", color: "#f97316" },
    { key: "run_success_rate", label: "Run 成功率", color: "#10b981" },
  ]), [metrics.data]);

  if (overview.isLoading) return <LoadingState rows={6} />;
  if (overview.isError) return <ErrorState message={getErrorMessage(overview.error)} onRetry={() => void overview.refetch()} />;
  const summary = overview.data?.summary;

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Live runtime"
        title="运行状态与负载"
        subtitle="实时与历史观测：WPS 接入、异步链路、Agent Worker、MCP 进程、模型网关与出站依赖。数据通过 SSE 与指标查询获取。"
        actions={(
          <>
            <Select value={range} onChange={(event) => setRange(event.target.value)} style={{ width: 120 }}>
              <option value="1h">最近 1 小时</option>
              <option value="6h">最近 6 小时</option>
              <option value="24h">最近 24 小时</option>
              <option value="7d">最近 7 天</option>
            </Select>
            <Button onClick={() => { void overview.refetch(); void metrics.refetch(); }}><RefreshCw size={14} />刷新</Button>
          </>
        )}
      />
      <div className="kpi-grid" style={{ gridTemplateColumns: "repeat(6, minmax(0, 1fr))" }}>
        <KpiCard label="回调 p99" value={`${fmtNumber(summary?.callback_p99_ms, 0)} ms`} hint="目标 < 1000ms" tone="info" icon={<Timer size={17} />} />
        <KpiCard label="活跃 Run" value={fmtNumber(summary?.active_runs)} hint="并发任务" tone="info" icon={<Activity size={17} />} />
        <KpiCard label="待审批" value={fmtNumber(summary?.pending_approvals)} hint="人工决策队列" tone={summary?.pending_approvals ? "warning" : "default"} />
        <KpiCard label="Run 成功率" value={`${Math.round((summary?.runs_success_rate ?? 0) * 100)}%`} hint={`今日 ${fmtNumber(summary?.runs_today)} 次`} tone="success" />
        <KpiCard label="MCP 服务" value={fmtNumber(summary?.active_mcp_servers)} hint="已启用" icon={<Server size={17} />} />
        <KpiCard label="DLQ" value={fmtNumber(summary?.dlq_new)} hint="待处理" tone={summary?.dlq_new ? "danger" : "success"} icon={<AlertTriangle size={17} />} />
      </div>

      <div className="dashboard-grid">
        <div className="stack">
          <Card className="chart-card">
            <div className="chart-title"><h3>Agent 运行负载</h3><span>活跃 Run / 排队 / Worker 利用率 · {range}</span></div>
            <Chart option={activeOption} height={240} />
          </Card>
          <Card className="chart-card">
            <div className="chart-title"><h3>WPS 回调接入</h3><span>QPS / p99 延迟</span></div>
            <Chart option={callbackOption} height={220} />
          </Card>
          <Card className="chart-card">
            <div className="chart-title"><h3>模型与出站可靠性</h3><span>错误率 / 失败数 / 成功率</span></div>
            <Chart option={reliabilityOption} height={220} />
          </Card>
        </div>

        <div className="stack">
          <Card className="card-pad">
            <SectionTitle title="服务健康矩阵" subtitle="本地模式使用内嵌事件总线/SQLite；生产部署替换为 Kafka/PostgreSQL" />
            <div className="stack" style={{ gap: 8 }}>
              {(overview.data?.services ?? []).map((service: ServiceHealth) => (
                <div className="health-item" key={service.name}>
                  <span className={`health-dot ${service.status !== "healthy" ? "warning" : ""}`} />
                  <div className="health-meta">
                    <div className="health-name">{service.label}</div>
                    <div className="health-sub">{service.load} · {service.detail}</div>
                  </div>
                  <span className="health-latency">{service.latency_ms} ms</span>
                </div>
              ))}
            </div>
          </Card>
          <Card className="card-pad">
            <SectionTitle title="快捷入口" />
            <div className="stack" style={{ gap: 8 }}>
              <Link to="/runs?status=RUNNING" className="btn btn-secondary btn-md"><Activity size={14} />查看活跃 Run</Link>
              <Link to="/approvals" className="btn btn-secondary btn-md"><Gauge size={14} />审批中心</Link>
              <Link to="/ops/dlq" className="btn btn-secondary btn-md"><AlertTriangle size={14} />DLQ / 重放</Link>
              <Link to="/security" className="btn btn-secondary btn-md"><Server size={14} />Kill Switch</Link>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}

export function DlqPage() {
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [detail, setDetail] = useState<DlqMessage | null>(null);
  const [replayTarget, setReplayTarget] = useState<DlqMessage | null>(null);
  const [replayError, setReplayError] = useState("");
  const query = useQuery({ queryKey: ["dlq"], queryFn: () => api<{ items: DlqMessage[] }>("/api/v1/dlq"), enabled: auth.can("ops:read") });
  const replay = useMutation({
    mutationFn: (input: { id: string; reason: string }) => api(`/api/v1/dlq/${input.id}/replay`, { method: "POST", body: { reason: input.reason } }),
    onSuccess: () => {
      toast.push("DLQ 消息已重放", "success");
      setReplayTarget(null); setReplayError("");
      void queryClient.invalidateQueries({ queryKey: ["dlq"] });
      void queryClient.invalidateQueries({ queryKey: ["runtime-overview"] });
      void queryClient.invalidateQueries({ queryKey: ["runtime-overview-mini"] });
    },
    onError: (error) => setReplayError(getErrorMessage(error)),
  });

  if (query.isLoading) return <LoadingState rows={4} />;
  if (query.isError) return <ErrorState message={getErrorMessage(query.error)} onRetry={() => void query.refetch()} />;

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Dead letter queue"
        title="DLQ / 重放"
        subtitle="超过重试上限的消息进入 DLQ。重放必须填写原因并记录审计；涉及写工具/出站消息的 DLQ 默认阻止自动重放。"
        actions={<Button onClick={() => void query.refetch()}><RefreshCw size={14} />刷新</Button>}
      />
      <Card className="card-pad">
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr><th>Topic</th><th>Key</th><th>错误</th><th>尝试</th><th>状态</th><th>时间</th><th style={{ textAlign: "right" }}>操作</th></tr></thead>
            <tbody>
              {(query.data?.items ?? []).map((message) => (
                <tr key={message.id}>
                  <td><div className="cell-main mono">{message.topic}</div><div className="cell-sub">{message.id}</div></td>
                  <td className="mono small">{message.message_key}</td>
                  <td style={{ maxWidth: 280 }}><span className="small">{message.error}</span></td>
                  <td>{message.attempts}</td>
                  <td><Badge tone={message.status === "NEW" ? "warning" : "success"} dot>{message.status}</Badge></td>
                  <td>{fmtDateShort(message.created_at)}</td>
                  <td><div className="cell-actions">
                    <Button size="sm" onClick={() => setDetail(message)}><Eye size={13} />详情</Button>
                    {message.status === "NEW" && auth.can("ops:dlq:replay") ? <Button size="sm" variant="primary" onClick={() => { setReplayTarget(message); setReplayError(""); }}><RotateCcw size={13} />重放</Button> : null}
                  </div></td>
                </tr>
              ))}
            </tbody>
          </table>
          {!query.data?.items.length ? <EmptyState title="DLQ 为空" description="当前没有积压的失败消息。" /> : null}
        </div>
      </Card>

      <Modal open={Boolean(detail)} title={`DLQ 消息 ${detail?.id ?? ""}`} subtitle={detail?.error} onClose={() => setDetail(null)} width={760} footer={<><Button onClick={() => setDetail(null)}>关闭</Button>{detail?.status === "NEW" && auth.can("ops:dlq:replay") ? <Button variant="primary" onClick={() => { setReplayTarget(detail); setDetail(null); setReplayError(""); }}>重放</Button> : null}</>}>
        {detail ? (
          <div className="stack">
            <dl className="key-value">
              <dt>Topic / Key</dt><dd className="mono">{detail.topic} / {detail.message_key}</dd>
              <dt>状态 / 尝试</dt><dd>{detail.status} · {detail.attempts}</dd>
              <dt>创建时间</dt><dd>{fmtDate(detail.created_at)}</dd>
              <dt>重放信息</dt><dd>{detail.replayed_by ? `${detail.replayed_by} · ${fmtDate(detail.replayed_at)}` : "—"}</dd>
            </dl>
            <JsonViewer value={detail.payload} maxHeight={300} />
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={Boolean(replayTarget)}
        title={`重放 DLQ：${replayTarget?.topic ?? ""}`}
        description="重放会被记录审计；写操作/出站消息会被策略阻止。"
        requireReason
        confirmLabel="确认重放"
        loading={replay.isPending}
        error={replayError}
        onClose={() => { setReplayTarget(null); setReplayError(""); }}
        onConfirm={(reason) => { if (replayTarget) replay.mutate({ id: replayTarget.id, reason }); }}
      >
        {replayTarget ? <div className="alert alert-warning"><AlertTriangle size={15} /><span>目标消息 key：<code>{replayTarget.message_key}</code>。确认事件幂等且不会重复触发写操作后再继续。</span></div> : null}
      </ConfirmDialog>
    </div>
  );
}

export function AuditPage() {
  const auth = useAuth();
  const toast = useToast();
  const [actor, setActor] = useState("");
  const [action, setAction] = useState("");
  const [resourceType, setResourceType] = useState("");
  const [detail, setDetail] = useState<AuditLog | null>(null);
  const [exportInfo, setExportInfo] = useState<{ id: string; download_url: string } | null>(null);
  const query = useQuery({
    queryKey: ["audit", actor, action, resourceType],
    queryFn: () => {
      const params = new URLSearchParams();
      if (actor) params.set("actor", actor);
      if (action) params.set("action", action);
      if (resourceType) params.set("resource_type", resourceType);
      return api<{ items: AuditLog[] }>(`/api/v1/audit-logs?${params.toString()}`);
    },
    enabled: auth.can("audit:read"),
  });
  const createExport = useMutation({
    mutationFn: () => api<{ id: string; download_url: string }>("/api/v1/audit-exports", { method: "POST", body: { actor, action, resource_type: resourceType } }),
    onSuccess: (data) => { setExportInfo(data); toast.push("审计导出已生成，可下载", "success"); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Audit trail"
        title="审计中心"
        subtitle="append-only 审计：回调、授权决策、工具调用、审批、配置发布/回滚、插件变更、DLQ 重放、密钥访问。支持筛选与异步导出。"
        actions={(
          <>
            <Button onClick={() => void query.refetch()}><RefreshCw size={14} />刷新</Button>
            {auth.can("audit:export") ? <Button variant="primary" loading={createExport.isPending} onClick={() => createExport.mutate()}><FileDown size={14} />导出筛选结果</Button> : null}
          </>
        )}
      />
      {exportInfo ? (
        <div className="alert alert-info">
          <Download size={15} />
          <span>导出任务 <code>{exportInfo.id}</code> 已就绪（1 小时内有效）。</span>
          <a className="btn btn-primary btn-sm" href={exportInfo.download_url}><ArrowDownToLine size={13} />下载 JSON</a>
        </div>
      ) : null}
      <Card className="card-pad">
        <div className="filter-bar">
          <Field label="Actor"><Input value={actor} onChange={(event) => setActor(event.target.value)} placeholder="user_admin / system" /></Field>
          <Field label="Action"><Input value={action} onChange={(event) => setAction(event.target.value)} placeholder="release. / tool.call" /></Field>
          <Field label="Resource"><Select value={resourceType} onChange={(event) => setResourceType(event.target.value)}><option value="">全部</option><option value="run">run</option><option value="approval">approval</option><option value="config_release">config_release</option><option value="mcp_server">mcp_server</option><option value="skill_package">skill_package</option><option value="secret">secret</option><option value="feature_switch">feature_switch</option></Select></Field>
          <Button onClick={() => void query.refetch()}><Search size={14} />查询</Button>
        </div>
        {query.isLoading ? <LoadingState rows={5} /> : query.isError ? <ErrorState message={getErrorMessage(query.error)} onRetry={() => void query.refetch()} /> : (
          <div className="table-wrap">
            <table className="data-table">
              <thead><tr><th>时间</th><th>Actor</th><th>Action</th><th>Resource</th><th>Trace</th><th /></tr></thead>
              <tbody>
                {(query.data?.items ?? []).map((log) => (
                  <tr key={log.id} className="clickable-row" onClick={() => setDetail(log)}>
                    <td>{fmtDate(log.created_at)}</td>
                    <td><div className="cell-main">{log.actor_id}</div><div className="cell-sub">{log.actor_type}</div></td>
                    <td><Badge tone="info">{log.action}</Badge></td>
                    <td><div className="mono small">{log.resource_type}</div><div className="cell-sub mono">{log.resource_id}</div></td>
                    <td className="mono small">{log.trace_id ? log.trace_id.slice(0, 18) : "—"}</td>
                    <td><Eye size={15} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!query.data?.items.length ? <EmptyState title="暂无审计记录" /> : null}
          </div>
        )}
      </Card>

      <Modal open={Boolean(detail)} title="审计事件详情" subtitle={detail ? `${detail.action} · ${fmtDate(detail.created_at)}` : ""} onClose={() => setDetail(null)} width={720} footer={<Button onClick={() => setDetail(null)}>关闭</Button>}>
        {detail ? (
          <div className="stack">
            <dl className="key-value">
              <dt>ID</dt><dd className="mono">{detail.id}</dd>
              <dt>Actor</dt><dd>{detail.actor_type} / {detail.actor_id}</dd>
              <dt>Action</dt><dd>{detail.action}</dd>
              <dt>Resource</dt><dd className="mono">{detail.resource_type} / {detail.resource_id}</dd>
              <dt>Trace</dt><dd className="mono">{detail.trace_id || "—"}</dd>
            </dl>
            <JsonViewer value={detail.detail} maxHeight={320} />
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
