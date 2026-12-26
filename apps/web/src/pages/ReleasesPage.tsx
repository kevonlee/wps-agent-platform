import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ArrowDownToLine, ArrowUpRight, Eye, GitBranch, RotateCcw, ShieldAlert } from "lucide-react";
import { api, getErrorMessage } from "../lib/api";
import { useAuth, useDeploymentQuery } from "../lib/auth";
import type { ReleaseDetail, ReleaseListItem } from "../lib/types";
import { fmtDate, fmtDateShort, RELEASE_STATUS_LABELS, statusTone } from "../lib/format";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  ErrorState,
  Field,
  Input,
  JsonViewer,
  LoadingState,
  Modal,
  PageHeader,
  SectionTitle,
  StatusBadge,
  TextArea,
  useToast,
} from "../components/ui";

type ReleaseAction = { type: "canary" | "activate" | "rollback"; release: ReleaseListItem };

export function ReleasesPage() {
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const deployment = useDeploymentQuery(auth.can("deployment:read"));
  const releases = useQuery({
    queryKey: ["releases"],
    queryFn: () => api<{ items: ReleaseListItem[] }>("/api/v1/config-releases"),
    enabled: auth.can("release:read"),
  });
  const [detailId, setDetailId] = useState<string | null>(null);
  const detail = useQuery({
    queryKey: ["release", detailId],
    queryFn: () => api<ReleaseDetail>(`/api/v1/config-releases/${detailId}`),
    enabled: Boolean(detailId),
  });
  const [action, setAction] = useState<ReleaseAction | null>(null);
  const [percent, setPercent] = useState(10);
  const [reason, setReason] = useState("");

  const canPublish = auth.can("release:publish");
  const canRollback = auth.can("release:rollback");

  const refreshAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["releases"] }),
      queryClient.invalidateQueries({ queryKey: ["deployment"] }),
      queryClient.invalidateQueries({ queryKey: ["runtime-overview"] }),
      queryClient.invalidateQueries({ queryKey: ["runtime-overview-mini"] }),
    ]);
  };

  const canaryMutation = useMutation({
    mutationFn: (input: { id: string; percent: number }) => api(`/api/v1/config-releases/${input.id}/canary`, { method: "POST", body: { percent: input.percent } }),
    onSuccess: async () => { toast.push("灰度已启动", "success"); setAction(null); await refreshAll(); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });
  const activateMutation = useMutation({
    mutationFn: (id: string) => api(`/api/v1/config-releases/${id}/activate`, { method: "POST" }),
    onSuccess: async () => { toast.push("发布已激活", "success"); setAction(null); await refreshAll(); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });
  const rollbackMutation = useMutation({
    mutationFn: (id: string) => api(`/api/v1/config-releases/${id}/rollback`, { method: "POST" }),
    onSuccess: async () => { toast.push("已回滚到目标版本", "success"); setAction(null); await refreshAll(); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  const activeReleases = useMemo(() => releases.data?.items.filter((release) => release.is_active) ?? [], [releases.data]);
  const currentActive = activeReleases[0];
  const currentCanary = releases.data?.items.find((release) => release.is_canary);
  const pending = canaryMutation.isPending || activateMutation.isPending || rollbackMutation.isPending;

  const openAction = (type: ReleaseAction["type"], release: ReleaseListItem) => {
    setAction({ type, release });
    setPercent(release.rollout_percent || 10);
    setReason("");
  };

  const confirmAction = () => {
    if (!action) return;
    if (action.type === "canary") canaryMutation.mutate({ id: action.release.id, percent });
    else if (action.type === "activate") activateMutation.mutate(action.release.id);
    else rollbackMutation.mutate(action.release.id);
  };

  if (releases.isLoading) return <LoadingState rows={5} />;
  if (releases.isError) return <ErrorState message={getErrorMessage(releases.error)} onRetry={() => void releases.refetch()} />;

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Config releases"
        title="配置发布"
        subtitle="以不可变 release 发布 Agent、工具策略、MCP/Skill 和绑定应用配置。每个应用（对应唯一应用机器人）独立维护 Active / Canary 指针；每个 run 固定创建时的 release。"
        actions={<Link to="/agents" className="btn btn-secondary btn-md"><ArrowUpRight size={14} />去 Agent Studio</Link>}
      />

      <div className="grid-3">
        <Card className="card-pad">
          <div className="row-between"><span className="muted small">当前 Active</span><Badge tone="success" dot>{activeReleases.length} 个生效</Badge></div>
          <div style={{ fontSize: 24, fontWeight: 750, marginTop: 8 }}>{activeReleases.length > 1 ? `${activeReleases.length} 个应用` : currentActive ? `r${currentActive.release_no}` : "—"}</div>
          <div className="muted small" style={{ marginTop: 5 }}>{activeReleases.length ? activeReleases.map((release) => `${release.app_name ?? release.app_id ?? "应用"}：r${release.release_no}`).join(" · ") : "暂无激活版本"}</div>
        </Card>
        <Card className="card-pad">
          <div className="row-between"><span className="muted small">当前灰度 Canary</span><Badge tone={currentCanary ? "warning" : "muted"} dot>{currentCanary ? "灰度中" : "未开启"}</Badge></div>
          <div style={{ fontSize: 24, fontWeight: 750, marginTop: 8 }}>{currentCanary ? `r${currentCanary.release_no}` : "—"}</div>
          <div className="muted small" style={{ marginTop: 5 }}>{currentCanary ? `${deployment.data?.state.canary_percent ?? 0}% 新会话命中 · 按 conversation_key 固定分桶` : "可在历史版本中启动灰度"}</div>
        </Card>
        <Card className="card-pad">
          <div className="row-between"><span className="muted small">活跃 Run</span><Badge tone="info" dot>固定配置</Badge></div>
          <div style={{ fontSize: 24, fontWeight: 750, marginTop: 8 }}>{deployment.data?.active_runs ?? "—"}</div>
          <div className="muted small" style={{ marginTop: 5 }}>发布不会改变正在运行的 run 的配置版本</div>
        </Card>
      </div>

      <Card className="card-pad">
        <SectionTitle title="发布历史" subtitle="CANDIDATE → CANARY → ACTIVE；回滚会将 active 指针切回目标版本。" />
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr><th>Release</th><th>绑定应用</th><th>状态</th><th>Agent 版本</th><th>资源</th><th>说明</th><th>创建时间</th><th style={{ textAlign: "right" }}>操作</th></tr>
            </thead>
            <tbody>
              {(releases.data?.items ?? []).map((release) => {
                const active = release.is_active;
                const canary = release.is_canary;
                return (
                  <tr key={release.id}>
                    <td>
                      <div className="cell-main">r{release.release_no}</div>
                      <div className="cell-sub mono">{release.content_hash.slice(0, 12)}…</div>
                    </td>
                    <td>
                      <div className="cell-main">{release.app_name ?? release.app_id ?? "—"}</div>
                      <div className="cell-sub mono">{release.app_id ?? ""}</div>
                    </td>
                    <td>
                      <div className="row" style={{ gap: 5 }}>
                        <Badge tone={active ? "success" : canary ? "warning" : statusTone(release.status)} dot>{RELEASE_STATUS_LABELS[release.status] ?? release.status}</Badge>
                        {canary ? <Badge tone="info">{release.rollout_percent}%</Badge> : null}
                      </div>
                    </td>
                    <td><div className="cell-main mono">{release.agent_version_id}</div><div className="cell-sub">{release.model_route_id}</div></td>
                    <td><div className="row" style={{ gap: 4 }}><Badge tone="muted">MCP {release.mcp_ids.length}</Badge><Badge tone="muted">Skill {release.skill_ids.length}</Badge><Badge tone="muted">插件 {release.plugin_ids.length}</Badge></div></td>
                    <td style={{ maxWidth: 220 }}><span className="small">{release.notes || "—"}</span></td>
                    <td><div>{fmtDateShort(release.created_at)}</div><div className="cell-sub">{release.created_by ?? "system"}</div></td>
                    <td>
                      <div className="cell-actions">
                        <Button size="sm" onClick={() => setDetailId(release.id)}><Eye size={13} />详情</Button>
                        {!active && canPublish ? <Button size="sm" onClick={() => openAction("canary", release)}><ArrowDownToLine size={13} />灰度</Button> : null}
                        {!active && canPublish ? <Button size="sm" variant="primary" onClick={() => openAction("activate", release)}>激活</Button> : null}
                        {!active && canRollback ? <Button size="sm" variant="danger" onClick={() => openAction("rollback", release)}><RotateCcw size={13} />回滚到此版本</Button> : null}
                        {active ? <Badge tone="success">当前激活</Badge> : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      <Modal
        open={Boolean(detailId)}
        title={detail.data ? `Release r${detail.data.release_no}` : "Release 详情"}
        subtitle={detail.data ? `状态 ${RELEASE_STATUS_LABELS[detail.data.status] ?? detail.data.status} · ${fmtDate(detail.data.created_at)}` : ""}
        onClose={() => setDetailId(null)}
        width={840}
        footer={<Button onClick={() => setDetailId(null)}>关闭</Button>}
      >
        {detail.isLoading ? <LoadingState rows={4} /> : detail.isError ? <ErrorState message={getErrorMessage(detail.error)} /> : detail.data ? (
          <div className="stack">
            <div className="row">
              <Badge tone={detail.data.is_active ? "success" : "muted"} dot>{detail.data.is_active ? "ACTIVE" : detail.data.status}</Badge>
              <Badge tone="muted">content {detail.data.content_hash.slice(0, 16)}…</Badge>
              <Badge tone="info">Agent v{detail.data.agent_version?.version ?? "?"}</Badge>
              {detail.data.app_name ? <Badge tone="purple">应用 {detail.data.app_name}（{detail.data.app_id ?? ""}）</Badge> : null}
            </div>
            <div className="grid-2">
              <div>
                <div className="field-label" style={{ marginBottom: 6 }}>校验结果</div>
                <div className="stack" style={{ gap: 5 }}>
                  {(detail.data.validation?.checks ?? []).map((check) => (
                    <div className="row small" key={check.name}>
                      {check.ok ? <span style={{ color: "var(--success)" }}>✓</span> : <span style={{ color: "var(--danger)" }}>✕</span>}
                      <b>{check.name}</b><span className="muted">{check.message}</span>
                    </div>
                  ))}
                </div>
              </div>
              <div>
                <div className="field-label" style={{ marginBottom: 6 }}>快照</div>
                <JsonViewer value={{ agent_version_id: detail.data.agent_version_id, model_route_id: detail.data.model_route_id, mcp_ids: detail.data.mcp_ids, skill_ids: detail.data.skill_ids, plugin_ids: detail.data.plugin_ids, bot_snapshot: detail.data.bot_snapshot }} maxHeight={170} />
              </div>
            </div>
            <div>
              <div className="field-label" style={{ marginBottom: 6 }}>与当前 Active 的差异</div>
              {detail.data.diff?.length ? (
                <div className="diff-view">
                  {detail.data.diff.map((item) => (
                    <div className="diff-row" key={item.field}>
                      <div className="diff-head">{item.field}</div>
                      <div className="diff-body">
                        <div className="diff-cell removed"><pre>{JSON.stringify(item.from, null, 2)}</pre></div>
                        <div className="diff-cell added"><pre>{JSON.stringify(item.to, null, 2)}</pre></div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : <div className="muted small">与当前激活版本没有差异（或是当前激活版本）。</div>}
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={Boolean(action)}
        title={action ? action.type === "canary" ? `启动灰度：r${action.release.release_no}` : action.type === "activate" ? `激活发布：r${action.release.release_no}` : `回滚到 r${action.release.release_no}` : ""}
        subtitle="发布操作将立即影响新 run，活跃 run 仍固定使用旧版本"
        onClose={() => setAction(null)}
        width={580}
        footer={(
          <>
            <Button onClick={() => setAction(null)} disabled={pending}>取消</Button>
            <Button variant={action?.type === "rollback" ? "danger" : "primary"} loading={pending} disabled={!reason.trim() || (action?.type === "canary" && (percent < 1 || percent > 100))} onClick={confirmAction}>
              {action?.type === "canary" ? "开始灰度" : action?.type === "activate" ? "确认激活" : "确认回滚"}
            </Button>
          </>
        )}
      >
        {action ? (
          <div className="stack">
            <div className="alert alert-warning">
              <ShieldAlert size={16} />
              <div>
                <b>影响面</b>：新 run 将使用 r{action.release.release_no}；当前 {deployment.data?.active_runs ?? 0} 个活跃 run 不会切换配置，直到它们结束。
                回滚窗口内的操作会记录审计。
              </div>
            </div>
            {action.type === "canary" ? (
              <Field label="灰度比例（1-100%）" hint="按 conversation_key 哈希固定分桶；同一会话新 run 优先命中同一发布。">
                <Input type="number" min={1} max={100} value={percent} onChange={(event) => setPercent(Number(event.target.value))} />
              </Field>
            ) : null}
            <Field label="操作原因" required>
              <TextArea rows={3} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="说明发布/回滚原因，写入审计" />
            </Field>
            <div className="row">
              <Badge tone="muted">应用 {action.release.app_name ?? action.release.app_id ?? "—"}</Badge>
              <Badge tone="muted">Agent {action.release.agent_version_id}</Badge>
              <Badge tone="muted">MCP {action.release.mcp_ids.length}</Badge>
              <Badge tone="muted">Skill {action.release.skill_ids.length}</Badge>
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
