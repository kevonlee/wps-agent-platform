import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  Ban,
  CheckCircle2,
  ClipboardCheck,
  Clock3,
  Eye,
  MessageSquare,
  PlayCircle,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  Terminal,
  XCircle,
} from "lucide-react";
import { api, getErrorMessage } from "../lib/api";
import { useAuth } from "../lib/auth";
import type { Approval, ApprovalListResponse, Conversation, RunDetail, RunSummary, SimulationResult } from "../lib/types";
import { fmtDate, fmtDateShort, RUN_STATUS_LABELS, shortId, statusTone, truncate } from "../lib/format";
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
  LoadingState,
  Modal,
  PageHeader,
  SectionTitle,
  Select,
  StatusBadge,
  TextArea,
  useToast,
} from "../components/ui";

function runTone(status: string): string {
  return statusTone(status);
}

export function ConversationsPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const [userId, setUserId] = useState("");
  const query = useQuery({
    queryKey: ["conversations", userId],
    queryFn: () => api<{ items: Conversation[] }>(`/api/v1/conversations${userId ? `?user_id=${encodeURIComponent(userId)}` : ""}`),
    enabled: auth.can("run:read"),
  });

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Conversations"
        title="会话"
        subtitle="单聊默认按用户会话隔离；群聊默认按 chat + user 隔离个人上下文，只有显式共享 thread 才共享上下文。"
        actions={<Button onClick={() => void query.refetch()}><RefreshCw size={14} />刷新</Button>}
      />
      <Card className="card-pad">
        <div className="filter-bar">
          <Field label="用户 ID"><Input value={userId} onChange={(event) => setUserId(event.target.value)} placeholder="例如 u_demo" /></Field>
          <Button onClick={() => void query.refetch()}>筛选</Button>
        </div>
        {query.isLoading ? <LoadingState rows={4} /> : query.isError ? <ErrorState message={getErrorMessage(query.error)} /> : (
          <div className="table-wrap">
            <table className="data-table">
              <thead><tr><th>会话</th><th>用户</th><th>类型</th><th>消息</th><th>最近 Run</th><th>更新时间</th><th /></tr></thead>
              <tbody>
                {(query.data?.items ?? []).map((conversation) => (
                  <tr key={conversation.id} className="clickable-row" onClick={() => navigate(`/conversations/${conversation.id}`)}>
                    <td><div className="cell-main">{conversation.title || "未命名会话"}</div><div className="cell-sub mono">{shortId(conversation.id, 14)}</div></td>
                    <td className="mono">{conversation.user_id ?? "—"}</td>
                    <td><Badge tone={conversation.chat_type === "group" ? "info" : "muted"}>{conversation.chat_type === "group" ? "群聊" : "单聊"}</Badge></td>
                    <td>{conversation.message_count ?? 0}</td>
                    <td>{conversation.latest_run_status ? <StatusBadge status={conversation.latest_run_status} label={RUN_STATUS_LABELS[conversation.latest_run_status] ?? conversation.latest_run_status} /> : <span className="muted">—</span>}</td>
                    <td>{fmtDateShort(conversation.updated_at)}</td>
                    <td><Button size="sm"><Eye size={13} />查看</Button></td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!query.data?.items.length ? <EmptyState title="暂无会话" description="发送一条模拟消息或等待 WPS 机器人回调。" /> : null}
          </div>
        )}
      </Card>
    </div>
  );
}

export function ConversationDetailPage() {
  const { id } = useParams<{ id: string }>();
  const query = useQuery({
    queryKey: ["conversation", id],
    queryFn: () => api<{ conversation: Conversation; messages: Array<Record<string, unknown>>; runs: RunSummary[] }>(`/api/v1/conversations/${id}`),
    enabled: Boolean(id),
  });
  if (query.isLoading) return <LoadingState rows={5} />;
  if (query.isError) return <ErrorState message={getErrorMessage(query.error)} onRetry={() => void query.refetch()} />;
  const data = query.data;
  if (!data) return <EmptyState title="会话不存在" />;
  return (
    <div className="stack">
      <PageHeader
        eyebrow="Conversation"
        title={data.conversation.title || "未命名会话"}
        subtitle={`${data.conversation.chat_type === "group" ? "群聊" : "单聊"} · ${data.conversation.user_id ?? "shared"} · ${data.conversation.conversation_key}`}
        actions={<Link to="/conversations" className="btn btn-secondary btn-md"><ArrowLeft size={14} />返回会话</Link>}
      />
      <div className="grid-sidebar">
        <Card className="card-pad">
          <SectionTitle title="消息时间线" subtitle="群聊默认 per-user 隔离；不可信内容只作为数据展示" />
          <div className="chat-messages" style={{ height: "auto", minHeight: 360 }}>
            {data.messages.map((message) => (
              <div key={String(message.id)} className={`chat-bubble ${message.direction === "inbound" ? "chat-user" : "chat-assistant"}`}>
                {String(message.content)}
                <div className="chat-meta">{message.direction === "inbound" ? String(message.sender_user_id ?? "user") : "WPS 助手"} · {fmtDate(String(message.created_at))}</div>
              </div>
            ))}
            {!data.messages.length ? <EmptyState title="暂无消息" /> : null}
          </div>
        </Card>
        <div className="stack">
          <Card className="card-pad">
            <SectionTitle title="关联 Run" subtitle="每次 Agent 执行固定配置发布版本" />
            <div className="stack" style={{ gap: 8 }}>
              {data.runs.map((run) => (
                <Link key={run.id} to={`/runs/${run.id}`} className="health-item" style={{ textDecoration: "none" }}>
                  <span className={`health-dot ${run.status === "FAILED" ? "danger" : run.status === "WAITING_APPROVAL" ? "warning" : ""}`} />
                  <div className="health-meta">
                    <div className="health-name">{RUN_STATUS_LABELS[run.status] ?? run.status} · {shortId(run.id)}</div>
                    <div className="health-sub">{run.config_release_id} · {fmtDate(run.created_at)}</div>
                  </div>
                </Link>
              ))}
              {!data.runs.length ? <div className="muted small">暂无运行记录</div> : null}
            </div>
          </Card>
          <Card className="card-pad">
            <SectionTitle title="会话元数据" />
            <dl className="key-value">
              <dt>Conversation ID</dt><dd className="mono">{data.conversation.id}</dd>
              <dt>App / Bot</dt><dd>{data.conversation.app_id} / {data.conversation.bot_id}</dd>
              <dt>Chat ID</dt><dd className="mono">{data.conversation.chat_id}</dd>
              <dt>Scope</dt><dd>{data.conversation.scope}</dd>
              <dt>创建时间</dt><dd>{fmtDate(data.conversation.created_at)}</dd>
            </dl>
          </Card>
        </div>
      </div>
    </div>
  );
}

export function RunsPage() {
  const auth = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const [status, setStatus] = useState(searchParams.get("status") ?? "");
  const [simulateOpen, setSimulateOpen] = useState(false);
  const [simText, setSimText] = useState("帮我查一下今天的日程");
  const [simUser, setSimUser] = useState("u_demo");
  const query = useQuery({
    queryKey: ["runs", status],
    queryFn: () => api<{ items: RunSummary[] }>(`/api/v1/runs${status ? `?status=${status}` : ""}`),
    enabled: auth.can("run:read"),
    refetchInterval: 5000,
  });
  const simulate = useMutation({
    mutationFn: () => api<SimulationResult>("/api/v1/dev/simulate-message", { method: "POST", body: { text: simText.trim(), user_id: simUser.trim() || "u_demo" } }),
    onSuccess: (result) => {
      setSimulateOpen(false);
      toast.push("消息已提交", "success");
      void queryClient.invalidateQueries({ queryKey: ["runs"] });
      if (result.run_id) navigate(`/runs/${result.run_id}`);
    },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Agent runs"
        title="运行记录"
        subtitle="查看每次 Agent 执行的状态、固定配置版本、工具调用、审批与错误；实时时间线通过 SSE 更新。"
        actions={(
          <>
            <Button onClick={() => void query.refetch()}><RefreshCw size={14} />刷新</Button>
            <Button variant="primary" onClick={() => setSimulateOpen(true)}><MessageSquare size={14} />模拟消息</Button>
          </>
        )}
      />
      <Card className="card-pad">
        <div className="filter-bar">
          <Field label="状态">
            <Select value={status} onChange={(event) => setStatus(event.target.value)}>
              <option value="">全部状态</option>
              {Object.entries(RUN_STATUS_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </Select>
          </Field>
        </div>
        {query.isLoading ? <LoadingState rows={5} /> : query.isError ? <ErrorState message={getErrorMessage(query.error)} onRetry={() => void query.refetch()} /> : (
          <div className="table-wrap">
            <table className="data-table">
              <thead><tr><th>状态</th><th>用户 / 会话</th><th>配置发布</th><th>工具步骤</th><th>耗时</th><th>创建时间</th><th /></tr></thead>
              <tbody>
                {(query.data?.items ?? []).map((run) => {
                  const duration = run.started_at && run.finished_at ? Math.max(0, new Date(run.finished_at).getTime() - new Date(run.started_at).getTime()) : null;
                  return (
                    <tr key={run.id} className="clickable-row" onClick={() => navigate(`/runs/${run.id}`)}>
                      <td><StatusBadge status={run.status} label={run.status_label ?? RUN_STATUS_LABELS[run.status] ?? run.status} />{run.pending_approvals ? <div className="cell-sub" style={{ color: "var(--warning)" }}>{run.pending_approvals} 个待审批</div> : null}</td>
                      <td><div className="cell-main">{run.user_id ?? "—"} · {run.title || "未命名会话"}</div><div className="cell-sub mono">{shortId(run.id, 16)}</div></td>
                      <td><div className="mono small">{shortId(run.config_release_id, 12)}</div><div className="cell-sub">Agent {shortId(run.agent_version_id, 12)}</div></td>
                      <td>{run.step_count ?? 0}</td>
                      <td>{duration !== null ? `${duration} ms` : "—"}</td>
                      <td>{fmtDate(run.created_at)}</td>
                      <td><Button size="sm"><Eye size={13} />详情</Button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!query.data?.items.length ? <EmptyState title="暂无运行记录" action={<Button variant="primary" onClick={() => setSimulateOpen(true)}>模拟一条消息</Button>} /> : null}
          </div>
        )}
      </Card>

      <Modal
        open={simulateOpen}
        title="模拟用户消息"
        subtitle="本地演示入口：经入站、Outbox、Run 调度、Pi Agent 与工具执行完整链路"
        onClose={() => setSimulateOpen(false)}
        footer={<><Button onClick={() => setSimulateOpen(false)}>取消</Button><Button variant="primary" loading={simulate.isPending} disabled={!simText.trim()} onClick={() => simulate.mutate()}><Send size={14} />发送</Button></>}
      >
        <div className="grid-2">
          <Field label="用户 ID"><Input value={simUser} onChange={(event) => setSimUser(event.target.value)} /></Field>
          <Field label="示例"><Select value="" onChange={(event) => { if (event.target.value) setSimText(event.target.value); }}><option value="">选择示例</option><option value="帮我查一下今天的日程">查询今天日程</option><option value="帮我新建一个明天上午 10 点的产品评审会议日程">创建日程（审批）</option><option value="查一下云文档里的产品规划">查询云文档</option><option value="帮我查询收件箱邮件">查询邮件</option></Select></Field>
        </div>
        <Field label="消息文本" required><TextArea rows={3} value={simText} onChange={(event) => setSimText(event.target.value)} /></Field>
      </Modal>
    </div>
  );
}

const RUN_EVENT_TYPES = ["state", "config", "tool_execution_start", "tool_execution_end", "assistant_message", "approval_requested", "approval_approved", "approval_rejected", "policy_denied", "input_queued"];

export function RunDetailPage() {
  const { runId } = useParams<{ runId: string }>();
  const auth = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [cancelOpen, setCancelOpen] = useState(false);
  const query = useQuery({
    queryKey: ["run", runId],
    queryFn: () => api<RunDetail>(`/api/v1/runs/${runId}`),
    enabled: Boolean(runId),
  });

  useEffect(() => {
    if (!runId) return;
    const source = new EventSource(`/api/v1/runs/${runId}/stream`);
    source.addEventListener("snapshot", (event) => {
      try {
        queryClient.setQueryData(["run", runId], JSON.parse((event as MessageEvent).data) as RunDetail);
      } catch { /* ignore */ }
    });
    const refresh = () => {
      void queryClient.invalidateQueries({ queryKey: ["run", runId] });
      void queryClient.invalidateQueries({ queryKey: ["runs"] });
      void queryClient.invalidateQueries({ queryKey: ["runtime-overview"] });
      void queryClient.invalidateQueries({ queryKey: ["pending-approvals-count"] });
    };
    for (const type of RUN_EVENT_TYPES) source.addEventListener(type, refresh);
    source.onerror = () => { /* EventSource auto reconnect; query refetch on focus below */ };
    return () => source.close();
  }, [runId, queryClient]);

  const cancel = useMutation({
    mutationFn: (reason: string) => api(`/api/v1/runs/${runId}/cancel`, { method: "POST", body: { reason } }),
    onSuccess: () => { toast.push("已请求取消", "success"); setCancelOpen(false); void queryClient.invalidateQueries({ queryKey: ["run", runId] }); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });
  const retry = useMutation({
    mutationFn: () => api<{ run: RunSummary }>(`/api/v1/runs/${runId}/retry`, { method: "POST" }),
    onSuccess: (data) => { toast.push("已创建重试运行", "success"); navigate(`/runs/${data.run.id}`); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  if (query.isLoading) return <LoadingState rows={6} />;
  if (query.isError) return <ErrorState message={getErrorMessage(query.error)} onRetry={() => void query.refetch()} />;
  const data = query.data;
  if (!data) return <EmptyState title="运行不存在" />;
  const { run } = data;
  const terminal = ["SUCCEEDED", "FAILED", "CANCELLED", "TIMED_OUT"].includes(run.status);
  const pendingApproval = data.approvals.find((approval) => approval.status === "PENDING");
  const duration = run.started_at && run.finished_at ? Math.max(0, new Date(run.finished_at).getTime() - new Date(run.started_at).getTime()) : null;
  const stepMap = new Map(data.steps.map((step) => [String(step.id), step]));
  const orderedEvents = [...data.events].sort((a, b) => a.seq - b.seq);

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Run detail"
        title={`运行 ${shortId(run.id, 18)}`}
        subtitle={`${data.conversation?.title ?? "会话"} · Trace ${shortId(run.trace_id, 18)}`}
        actions={(
          <>
            <Link to="/runs" className="btn btn-secondary btn-md"><ArrowLeft size={14} />返回运行</Link>
            {!terminal && auth.can("run:cancel") ? <Button variant="danger" onClick={() => setCancelOpen(true)}><Ban size={14} />取消运行</Button> : null}
            {["FAILED", "CANCELLED", "TIMED_OUT"].includes(run.status) && auth.can("run:retry") ? <Button loading={retry.isPending} onClick={() => retry.mutate()}><RotateCcw size={14} />重试</Button> : null}
          </>
        )}
      />

      {pendingApproval ? (
        <div className="alert alert-warning">
          <ShieldAlert size={16} />
          <div style={{ flex: 1 }}>
            <b>等待审批</b>：{pendingApproval.tool_name} · 参数哈希 <code>{pendingApproval.parameter_hash.slice(0, 16)}…</code> · 逾期 {fmtDate(pendingApproval.expires_at)}
          </div>
          <Link to="/approvals" className="btn btn-primary btn-sm"><ClipboardCheck size={13} />去审批中心</Link>
        </div>
      ) : null}

      <div className="grid-sidebar">
        <div className="stack">
          <Card className="card-pad">
            <SectionTitle title="执行时间线" subtitle={`${orderedEvents.length} 个事件 · SSE 实时更新`} />
            <div className="timeline">
              {orderedEvents.map((event) => {
                const payload = event.payload;
                const status = typeof payload.status === "string" ? payload.status : undefined;
                const tone = status ? runTone(status) : event.type.includes("approval") ? "warning" : event.type === "tool_execution_end" ? "success" : "info";
                const title = event.type === "state" ? `状态：${String(payload.status ?? "")}` : event.type === "tool_execution_start" ? `调用工具：${String(payload.tool ?? "")}` : event.type === "tool_execution_end" ? `工具结果：${String(payload.tool ?? "")}` : event.type === "approval_requested" ? `等待审批：${String(payload.tool ?? "")}` : event.type === "assistant_message" ? "Agent 回复" : event.type === "config" ? `固定配置：r${String(payload.release_no ?? "")} / Agent ${String(payload.agent_version ?? "")}` : event.type;
                return (
                  <div className="timeline-item" key={event.id}>
                    <div className={`timeline-dot ${tone}`}>{event.seq}</div>
                    <div className="timeline-card">
                      <div className="timeline-head"><span className="timeline-type">{title}</span><span className="timeline-time">{fmtDate(event.created_at)}</span></div>
                      <div className="timeline-body">
                        {typeof payload.message === "string" ? <p>{payload.message}</p> : null}
                        {typeof payload.text === "string" ? <p>{payload.text}</p> : null}
                        {typeof payload.summary === "string" ? <p>{payload.summary}</p> : null}
                        {payload.tool ? <div className="muted small" style={{ marginTop: 4 }}>{String(payload.tool)} {payload.risk ? `· 风险 ${String(payload.risk)}` : ""}{payload.approval_id ? ` · 审批 ${String(payload.approval_id)}` : ""}</div> : null}
                        {payload.tools ? <div className="muted small" style={{ marginTop: 4 }}>工具：{Array.isArray(payload.tools) ? payload.tools.join(", ") : ""}</div> : null}
                        {payload.approval_id && event.type === "approval_requested" ? <div style={{ marginTop: 6 }}><Link to="/approvals" className="small" style={{ color: "var(--primary)" }}>查看审批</Link></div> : null}
                      </div>
                    </div>
                  </div>
                );
              })}
              {!orderedEvents.length ? <EmptyState title="暂无事件" /> : null}
            </div>
          </Card>

          <Card className="card-pad">
            <SectionTitle title="步骤与工具执行" subtitle={`${data.steps.length} 个步骤 / ${data.tool_executions.length} 次工具执行`} />
            <div className="table-wrap">
              <table className="data-table">
                <thead><tr><th>Seq</th><th>类型/工具</th><th>状态</th><th>参数</th><th>结果</th></tr></thead>
                <tbody>
                  {data.steps.map((step) => (
                    <tr key={String(step.id)}>
                      <td>{String(step.seq)}</td>
                      <td><div className="cell-main">{String(step.tool_name ?? step.type)}</div><div className="cell-sub mono">{String(step.tool_call_id ?? "")}</div></td>
                      <td><StatusBadge status={String(step.status)} label={RUN_STATUS_LABELS[String(step.status)] ?? String(step.status)} /></td>
                      <td><code className="small">{truncate(JSON.stringify(step.input_summary ?? {}), 120)}</code></td>
                      <td><code className="small">{truncate(JSON.stringify(step.result_summary ?? {}), 120)}</code></td>
                    </tr>
                  ))}
                  {!data.steps.length ? <tr><td colSpan={5} className="muted">暂无步骤</td></tr> : null}
                </tbody>
              </table>
            </div>
            {data.tool_executions.length ? <div style={{ marginTop: 10 }}><JsonViewer value={data.tool_executions.map((tool) => ({ tool: tool.tool_name, status: tool.status, identity: tool.identity_type, hash: String(tool.parameter_hash ?? "").slice(0, 18), external_resource_id: tool.external_resource_id }))} maxHeight={200} /></div> : null}
          </Card>
        </div>

        <div className="stack">
          <Card className="card-pad">
            <SectionTitle title="运行摘要" />
            <dl className="key-value">
              <dt>状态</dt><dd><StatusBadge status={run.status} label={run.status_label} /></dd>
              <dt>Agent 版本</dt><dd className="mono">{run.agent_version_id}</dd>
              <dt>固定 Release</dt><dd className="mono">{run.config_release_id}{run.release_no ? ` · r${run.release_no}` : ""}</dd>
              <dt>Trace ID</dt><dd className="mono">{run.trace_id}</dd>
              <dt>开始 / 结束</dt><dd>{fmtDate(run.started_at)} / {fmtDate(run.finished_at)}</dd>
              <dt>耗时</dt><dd>{duration !== null ? `${duration} ms` : "—"}</dd>
              <dt>错误</dt><dd>{run.error_code ? <><Badge tone="danger">{run.error_code}</Badge> {run.error_message}</> : "—"}</dd>
              <dt>会话</dt><dd><Link to={`/conversations/${run.conversation_id}`} className="link">{data.conversation?.title ?? run.conversation_id}</Link></dd>
            </dl>
          </Card>

          {data.approvals.length ? (
            <Card className="card-pad">
              <SectionTitle title="审批记录" />
              <div className="stack" style={{ gap: 8 }}>
                {data.approvals.map((approval) => (
                  <div key={approval.id} className="health-item" style={{ alignItems: "flex-start" }}>
                    <span className={`health-dot ${approval.status === "PENDING" ? "warning" : approval.status === "APPROVED" ? "" : "danger"}`} />
                    <div className="health-meta">
                      <div className="health-name">{approval.tool_name}</div>
                      <div className="health-sub">{approval.status} · {approval.reason || "无原因"} · {fmtDateShort(approval.created_at)}</div>
                    </div>
                  </div>
                ))}
              </div>
              <div className="row" style={{ marginTop: 10 }}><Link to="/approvals" className="btn btn-secondary btn-sm"><ClipboardCheck size={13} />审批中心</Link></div>
            </Card>
          ) : null}

          <Card className="card-pad">
            <SectionTitle title="安全提示" />
            <div className="alert"><Terminal size={15} /><span>写工具执行结果未知时不会自动重试；如果 run 因崩溃/超时失败，请先核对外部资源，再决定是否重试。</span></div>
          </Card>
        </div>
      </div>

      <ConfirmDialog
        open={cancelOpen}
        title="取消当前运行"
        description="取消会向 Agent 传播中止信号；已经发出的写操作可能结果未知，需要人工核对。"
        danger
        requireReason
        confirmLabel="确认取消"
        loading={cancel.isPending}
        onClose={() => setCancelOpen(false)}
        onConfirm={(reason) => cancel.mutate(reason)}
      >
        <div className="alert alert-warning"><AlertTriangle size={15} /><span>取消后该 run 进入 CANCELLED；审批等待中的 run 会同时将待审批记录标记为过期。</span></div>
      </ConfirmDialog>
    </div>
  );
}

export function ApprovalsPage() {
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState("PENDING");
  const [selected, setSelected] = useState<Approval | null>(null);
  const [decision, setDecision] = useState<"approve" | "reject">("approve");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");

  const query = useQuery({
    queryKey: ["approvals", status],
    queryFn: () => api<ApprovalListResponse>(`/api/v1/approvals${status ? `?status=${status}` : ""}`),
    enabled: auth.can("approval:read"),
    refetchInterval: 5000,
  });
  const detailQuery = useQuery({
    queryKey: ["approval", selected?.id],
    queryFn: () => api<{ approval: Approval; run: RunDetail }>(`/api/v1/approvals/${selected?.id}`),
    enabled: Boolean(selected?.id),
  });
  const decide = useMutation({
    mutationFn: () => api(`/api/v1/approvals/${selected?.id}/decision`, {
      method: "POST",
      body: { decision, reason, parameter_hash: selected?.parameter_hash },
    }),
    onSuccess: () => {
      toast.push(decision === "approve" ? "已批准，正在恢复 run" : "已拒绝，操作不会执行", "success");
      setSelected(null); setReason(""); setError("");
      void queryClient.invalidateQueries({ queryKey: ["approvals"] });
      void queryClient.invalidateQueries({ queryKey: ["pending-approvals-count"] });
      void queryClient.invalidateQueries({ queryKey: ["runs"] });
      void queryClient.invalidateQueries({ queryKey: ["runtime-overview"] });
    },
    onError: (err) => setError(getErrorMessage(err)),
  });

  const openDecision = (approval: Approval, next: "approve" | "reject") => {
    setSelected(approval);
    setDecision(next);
    setReason("");
    setError("");
  };

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Human in the loop"
        title="审批中心"
        subtitle="写操作、发送消息、删除/批量操作等需要真实用户审批。审批绑定工具、参数哈希、Agent 版本与 release，参数变化或过期自动失效。"
        actions={<Button onClick={() => void query.refetch()}><RefreshCw size={14} />刷新</Button>}
      />
      <Card className="card-pad">
        <div className="filter-bar">
          <Field label="审批状态">
            <Select value={status} onChange={(event) => setStatus(event.target.value)}>
              <option value="PENDING">待审批</option>
              <option value="">全部</option>
              <option value="APPROVED">已批准</option>
              <option value="REJECTED">已拒绝</option>
              <option value="EXPIRED">已过期</option>
            </Select>
          </Field>
        </div>
        {query.isLoading ? <LoadingState rows={4} /> : query.isError ? <ErrorState message={getErrorMessage(query.error)} onRetry={() => void query.refetch()} /> : (
          <div className="table-wrap">
            <table className="data-table">
              <thead><tr><th>工具 / 风险</th><th>请求人 / 会话</th><th>参数摘要</th><th>过期时间</th><th>状态</th><th style={{ textAlign: "right" }}>操作</th></tr></thead>
              <tbody>
                {(query.data?.items ?? []).map((approval) => (
                  <tr key={approval.id}>
                    <td><div className="cell-main">{approval.tool_name}</div><div className="cell-sub"><Badge tone={approval.risk_level === "high-risk" ? "danger" : "warning"}>{approval.risk_level}</Badge> <span className="mono">{approval.parameter_hash.slice(0, 12)}…</span></div></td>
                    <td><div className="cell-main">{approval.user_id ?? approval.requested_by ?? "—"}</div><div className="cell-sub">{approval.conversation_title ?? approval.conversation_id ?? "—"}</div></td>
                    <td><code className="small">{truncate(JSON.stringify(approval.parameter_summary), 100)}</code></td>
                    <td>{fmtDate(approval.expires_at)}</td>
                    <td><Badge tone={approval.status === "PENDING" ? "warning" : approval.status === "APPROVED" ? "success" : "danger"} dot>{approval.status}</Badge></td>
                    <td>
                      <div className="cell-actions">
                        <Link to={`/runs/${approval.run_id}`} className="btn btn-secondary btn-sm"><Eye size={13} />Run</Link>
                        {approval.status === "PENDING" && auth.can("approval:decide") ? (
                          <>
                            <Button size="sm" variant="primary" onClick={() => openDecision(approval, "approve")}><CheckCircle2 size={13} />批准</Button>
                            <Button size="sm" variant="danger" onClick={() => openDecision(approval, "reject")}><XCircle size={13} />拒绝</Button>
                          </>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!query.data?.items.length ? <EmptyState title={status === "PENDING" ? "当前没有待审批任务" : "暂无审批记录"} description="写操作发起后会出现在这里，并发送 WPS 卡片通知审批人。" /> : null}
          </div>
        )}
      </Card>

      <Modal
        open={Boolean(selected)}
        title={decision === "approve" ? "批准写操作" : "拒绝写操作"}
        subtitle={selected ? `${selected.tool_name} · 风险 ${selected.risk_level}` : ""}
        onClose={() => setSelected(null)}
        width={680}
        footer={(
          <>
            <Button onClick={() => setSelected(null)} disabled={decide.isPending}>取消</Button>
            <Button variant={decision === "approve" ? "primary" : "danger"} loading={decide.isPending} disabled={decision === "reject" && !reason.trim()} onClick={() => decide.mutate()}>
              {decision === "approve" ? "确认批准并执行" : "确认拒绝"}
            </Button>
          </>
        )}
      >
        {selected ? (
          <div className="stack">
            <div className={`alert ${decision === "approve" ? "alert-warning" : "alert-danger"}`}>
              {decision === "approve" ? <ShieldAlert size={16} /> : <Ban size={16} />}
              <span>{decision === "approve" ? "批准后平台会重新校验参数哈希并恢复 run，工具将立即执行。" : "拒绝后 run 将取消，工具不会执行。"} 审批绑定当前 Agent 版本与配置发布，不可转给 Agent 自动审批。</span>
            </div>
            <div className="grid-2">
              <div>
                <div className="field-label">参数摘要</div>
                <JsonViewer value={selected.parameter_summary} maxHeight={220} />
              </div>
              <div>
                <div className="field-label">绑定信息</div>
                <dl className="key-value" style={{ gridTemplateColumns: "110px 1fr" }}>
                  <dt>Run</dt><dd><Link to={`/runs/${selected.run_id}`} className="link" onClick={() => setSelected(null)}>{shortId(selected.run_id, 14)}</Link></dd>
                  <dt>参数哈希</dt><dd className="mono">{selected.parameter_hash.slice(0, 20)}…</dd>
                  <dt>请求人</dt><dd>{selected.requested_by ?? "—"}</dd>
                  <dt>过期时间</dt><dd>{fmtDate(selected.expires_at)}</dd>
                  <dt>Run 状态</dt><dd>{detailQuery.data?.run.run.status ?? selected.run_status ?? "—"}</dd>
                </dl>
              </div>
            </div>
            <Field label={decision === "reject" ? "拒绝原因" : "审批备注"} required={decision === "reject"}>
              <TextArea rows={3} value={reason} onChange={(event) => setReason(event.target.value)} placeholder={decision === "reject" ? "说明拒绝原因（必填）" : "可选备注，写入审计"} />
            </Field>
            {error ? <div className="inline-error"><AlertTriangle size={15} /> {error}</div> : null}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
