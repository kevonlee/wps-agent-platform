import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock3,
  Cpu,
  MessageSquarePlus,
  PlayCircle,
  Send,
  ShieldAlert,
  Timer,
} from "lucide-react";
import type { EChartsOption } from "echarts";
import { api, getErrorMessage } from "../lib/api";
import { useAuth } from "../lib/auth";
import type { MetricsResponse, RuntimeOverview, SimulationResult } from "../lib/types";
import { fmtDateShort, fmtNumber, fmtPercent, RUN_STATUS_LABELS, statusTone } from "../lib/format";
import { Badge, Button, Card, ErrorState, Input, KpiCard, LoadingState, SectionTitle, StatusBadge, useToast } from "../components/ui";
import { Chart } from "../components/Chart";

const CHART_COLORS = ["#2563eb", "#8b5cf6", "#0ea5e9", "#f59e0b", "#10b981", "#ef4444"];

function seriesOption(metrics: MetricsResponse | undefined, names: Array<{ key: string; label: string; color: string; unit?: string }>): EChartsOption {
  const series = names.map((item) => {
    const found = metrics?.series.find((entry) => entry.metric === item.key);
    return {
      name: item.label,
      type: "line" as const,
      smooth: true,
      showSymbol: false,
      lineStyle: { width: 2, color: item.color },
      itemStyle: { color: item.color },
      areaStyle: names.length === 1 ? { opacity: 0.08, color: item.color } : undefined,
      data: found?.points.map((point) => point.value) ?? [],
    };
  });
  const timestamps = metrics?.series[0]?.points.map((point) => new Date(point.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })) ?? [];
  return {
    color: CHART_COLORS,
    grid: { left: 40, right: 18, top: 28, bottom: 26 },
    tooltip: { trigger: "axis" },
    legend: { top: 0, right: 0, icon: "circle", itemWidth: 8, itemHeight: 8, textStyle: { fontSize: 11, color: "#64748b" } },
    xAxis: { type: "category", boundaryGap: false, data: timestamps, axisLine: { lineStyle: { color: "#e2e8f0" } }, axisLabel: { color: "#94a3b8", fontSize: 10 }, axisTick: { show: false } },
    yAxis: { type: "value", splitLine: { lineStyle: { color: "#eef2f7" } }, axisLabel: { color: "#94a3b8", fontSize: 10 } },
    series,
  };
}

export function OverviewPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [message, setMessage] = useState("");
  const [userId, setUserId] = useState("u_demo");

  const overview = useQuery({
    queryKey: ["runtime-overview"],
    queryFn: () => api<RuntimeOverview>("/api/v1/runtime/overview"),
    enabled: auth.can("ops:read"),
    refetchInterval: 20000,
  });
  const metrics = useQuery({
    queryKey: ["runtime-metrics", "24h"],
    queryFn: () => api<MetricsResponse>("/api/v1/runtime/metrics?range=24h"),
    enabled: auth.can("ops:read"),
    staleTime: 30000,
  });

  useEffect(() => {
    if (!auth.can("ops:read")) return;
    const source = new EventSource("/api/v1/runtime/stream");
    const refresh = () => {
      void queryClient.invalidateQueries({ queryKey: ["runtime-overview"] });
      void queryClient.invalidateQueries({ queryKey: ["runtime-overview-mini"] });
      void queryClient.invalidateQueries({ queryKey: ["runtime-metrics"] });
      void queryClient.invalidateQueries({ queryKey: ["pending-approvals-count"] });
    };
    source.addEventListener("runtime.updated", refresh);
    source.addEventListener("overview", (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as RuntimeOverview;
        queryClient.setQueryData(["runtime-overview"], data);
      } catch {
        refresh();
      }
    });
    return () => source.close();
  }, [auth, queryClient]);

  const simulate = useMutation({
    mutationFn: () => api<SimulationResult>("/api/v1/dev/simulate-message", { method: "POST", body: { text: message.trim(), user_id: userId.trim() || "u_demo" } }),
    onSuccess: (result) => {
      setMessage("");
      toast.push("模拟消息已提交，Agent 正在处理", "success");
      void queryClient.invalidateQueries({ queryKey: ["runtime-overview"] });
      void queryClient.invalidateQueries({ queryKey: ["runs"] });
      if (result.run_id) navigate(`/runs/${result.run_id}`);
    },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  const summary = overview.data?.summary;
  const activeMetric = useMemo(() => seriesOption(metrics.data, [
    { key: "active_runs", label: "活跃 run", color: "#2563eb" },
    { key: "queue_depth", label: "排队 run", color: "#f59e0b" },
  ]), [metrics.data]);
  const callbackMetric = useMemo(() => seriesOption(metrics.data, [
    { key: "callback_qps", label: "回调 QPS", color: "#10b981" },
    { key: "callback_p99_ms", label: "p99 ms", color: "#8b5cf6" },
  ]), [metrics.data]);

  if (auth.can("ops:read") && overview.isLoading) return <LoadingState rows={6} />;
  if (overview.isError) return <ErrorState message={getErrorMessage(overview.error)} onRetry={() => void overview.refetch()} />;

  return (
    <div className="stack">
      <div className="row-between">
        <div>
          <div className="eyebrow">Operations snapshot</div>
          <h1 style={{ margin: 0, fontSize: 25, letterSpacing: "-0.025em" }}>运行总览</h1>
          <p className="muted" style={{ margin: "6px 0 0" }}>当前部署实例的 Agent 运行、审批、接入与服务健康状态。</p>
        </div>
        <div className="row">
          <Badge tone="success" dot>实时连接</Badge>
          <span className="muted small">自动刷新 · SSE 增量</span>
        </div>
      </div>

      <div className="kpi-grid">
        <KpiCard label="活跃 Run" value={fmtNumber(summary?.active_runs)} hint="排队 / 运行 / 待审批" tone="info" icon={<Activity size={17} />} />
        <KpiCard label="待审批" value={fmtNumber(summary?.pending_approvals)} hint="写操作需人工确认" tone={summary?.pending_approvals ? "warning" : "default"} icon={<ShieldAlert size={17} />} />
        <KpiCard label="今日成功率" value={fmtPercent(summary?.runs_success_rate)} hint={`今日 ${fmtNumber(summary?.runs_today)} 次运行`} tone="success" icon={<CheckCircle2 size={17} />} />
        <KpiCard label="回调 p99" value={`${fmtNumber(summary?.callback_p99_ms, 0)} ms`} hint={`累计 ${fmtNumber(summary?.callbacks)} 个事件`} tone="info" icon={<Timer size={17} />} />
        <KpiCard label="活跃 MCP" value={fmtNumber(summary?.active_mcp_servers)} hint={`${fmtNumber(summary?.conversations)} 个会话`} icon={<Cpu size={17} />} />
        <KpiCard label="DLQ 待处理" value={fmtNumber(summary?.dlq_new)} hint="失败消息待人工确认" tone={summary?.dlq_new ? "danger" : "success"} icon={<AlertTriangle size={17} />} />
      </div>

      <div className="dashboard-grid">
        <div className="stack">
          <Card className="chart-card">
            <div className="chart-title"><h3>活跃 Run / 排队趋势</h3><span>近 24 小时 · 30 分钟粒度</span></div>
            <Chart option={activeMetric} height={230} />
          </Card>
          <Card className="chart-card">
            <div className="chart-title"><h3>WPS 回调与延迟</h3><span>QPS / p99（ms）</span></div>
            <Chart option={callbackMetric} height={220} />
          </Card>
        </div>

        <div className="stack">
          <Card className="card-pad">
            <SectionTitle
              title="本地演示入口"
              subtitle="无需真实 WPS 凭据，直接模拟一条机器人消息"
            />
            <div className="stack" style={{ gap: 10 }}>
              <div className="row">
                <Input value={userId} onChange={(event) => setUserId(event.target.value)} placeholder="用户 ID" style={{ width: 120 }} />
                <Input
                  value={message}
                  onChange={(event) => setMessage(event.target.value)}
                  placeholder="例如：帮我查一下今天的日程"
                  onKeyDown={(event) => { if (event.key === "Enter" && message.trim()) simulate.mutate(); }}
                />
              </div>
              <Button variant="primary" loading={simulate.isPending} disabled={!message.trim()} onClick={() => simulate.mutate()}>
                <Send size={14} /> 发送模拟消息
              </Button>
              <div className="row small muted">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMessage("帮我查一下今天的日程")}>查日程</button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMessage("帮我新建一个明天上午 10 点的产品评审会议日程")}>创建日程（触发审批）</button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMessage("查一下云文档里的产品规划")}>查云文档</button>
              </div>
            </div>
          </Card>

          <Card className="card-pad">
            <SectionTitle title="当前配置发布" actions={<Link to="/releases" className="small" style={{ color: "var(--primary)" }}>查看发布 <ArrowRight size={12} style={{ verticalAlign: "middle" }} /></Link>} />
            {summary?.active_release ? (
              <div className="stack" style={{ gap: 10 }}>
                <div className="row-between">
                  <div>
                    <div className="cell-main">Release r{summary.active_release.release_no}</div>
                    <div className="cell-sub">{summary.active_release.notes || "未填写发布说明"}</div>
                  </div>
                  <Badge tone="success" dot>ACTIVE</Badge>
                </div>
                <dl className="key-value">
                  <dt>Agent 版本</dt><dd>v{summary.active_release.agent_version?.version ?? "—"}</dd>
                  <dt>工具策略</dt><dd>{String(summary.active_release.tool_policy?.allowlist ? (summary.active_release.tool_policy.allowlist as unknown[]).length : 0)} 个工具</dd>
                  <dt>MCP / Skill</dt><dd>{summary.active_release.mcp_ids.length} 个 MCP · {summary.active_release.skill_ids.length} 个 Skill</dd>
                  <dt>激活时间</dt><dd>{fmtDateShort(summary.active_release.activated_at)}</dd>
                </dl>
                {summary.canary_release ? <div className="alert alert-warning">Canary r{summary.canary_release.release_no} 正在 {summary.canary_release.rollout_percent}% 新会话灰度中</div> : null}
              </div>
            ) : <div className="muted">暂无配置发布</div>}
          </Card>
        </div>
      </div>

      <div className="grid-2">
        <Card className="card-pad">
          <SectionTitle title="待审批" subtitle="高风险/写操作需要人工批准" actions={<Link to="/approvals" className="small" style={{ color: "var(--primary)" }}>审批中心</Link>} />
          {overview.data?.pending_approvals.length ? (
            <div className="table-wrap">
              <table className="data-table">
                <thead><tr><th>工具</th><th>会话</th><th>请求人</th><th>时间</th></tr></thead>
                <tbody>
                  {overview.data.pending_approvals.map((approval) => (
                    <tr key={String(approval.id)}>
                      <td><div className="cell-main">{String(approval.tool_name)}</div><div className="cell-sub">风险：{String(approval.risk_level)}</div></td>
                      <td>{String(approval.conversation_title ?? "—")}</td>
                      <td className="mono">{String(approval.requested_by ?? "—")}</td>
                      <td>{fmtDateShort(String(approval.created_at))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <div className="muted small">当前没有待审批任务。</div>}
        </Card>

        <Card className="card-pad">
          <SectionTitle title="最近运行" actions={<Link to="/runs" className="small" style={{ color: "var(--primary)" }}>全部运行</Link>} />
          <div className="table-wrap">
            <table className="data-table">
              <thead><tr><th>状态</th><th>用户</th><th>标题</th><th>时间</th></tr></thead>
              <tbody>
                {(overview.data?.recent_runs ?? []).map((run) => (
                  <tr key={String(run.id)} className="clickable-row" onClick={() => navigate(`/runs/${String(run.id)}`)}>
                    <td><StatusBadge status={String(run.status)} label={String(run.status_label ?? RUN_STATUS_LABELS[String(run.status)] ?? run.status)} /></td>
                    <td className="mono">{String(run.user_id ?? "—")}</td>
                    <td>{String(run.title ?? "未命名会话")}</td>
                    <td>{fmtDateShort(String(run.created_at))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      </div>

      <Card className="card-pad">
        <SectionTitle title="服务与依赖健康" actions={<Link to="/runtime" className="small" style={{ color: "var(--primary)" }}>查看负载</Link>} />
        <div className="health-list">
          {overview.data?.services.map((service) => (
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
    </div>
  );
}
