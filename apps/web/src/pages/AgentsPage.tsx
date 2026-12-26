import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, ChevronRight, GitBranch, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { api, getErrorMessage } from "../lib/api";
import { useAuth } from "../lib/auth";
import type { AgentSummary } from "../lib/types";
import { Badge, Button, Card, ConfirmDialog, ErrorState, Field, Input, LoadingState, Modal, PageHeader, StatusBadge, TextArea, useToast } from "../components/ui";
import { fmtDate } from "../lib/format";

export function AgentsPage() {
  const auth = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState({ name: "", description: "", system_prompt: "" });
  const [deleteTarget, setDeleteTarget] = useState<AgentSummary | null>(null);
  const [deleteError, setDeleteError] = useState("");

  const query = useQuery({
    queryKey: ["agents"],
    queryFn: () => api<{ items: AgentSummary[] }>("/api/v1/agents"),
    enabled: auth.can("agent:read"),
  });

  const createAgent = useMutation({
    mutationFn: () => api<AgentSummary>("/api/v1/agents", {
      method: "POST",
      body: {
        name: createForm.name.trim(),
        description: createForm.description.trim(),
        system_prompt: createForm.system_prompt.trim() || undefined,
      },
    }),
    onSuccess: async (agent) => {
      toast.push(`已创建 Agent「${agent.name}」及初始版本 v1`, "success");
      setCreateOpen(false);
      setCreateForm({ name: "", description: "", system_prompt: "" });
      await queryClient.invalidateQueries({ queryKey: ["agents"] });
      navigate(`/agents/${agent.id}`);
    },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  const deleteAgent = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean }>(`/api/v1/agents/${id}`, { method: "DELETE" }),
    onSuccess: async (_result, id) => {
      const name = deleteTarget?.name ?? id;
      toast.push(`已删除 Agent「${name}」`, "success");
      setDeleteTarget(null);
      setDeleteError("");
      await queryClient.invalidateQueries({ queryKey: ["agents"] });
    },
    onError: (error) => setDeleteError(getErrorMessage(error)),
  });

  if (query.isLoading) return <LoadingState rows={4} />;
  if (query.isError) return <ErrorState message={getErrorMessage(query.error)} onRetry={() => void query.refetch()} />;

  const canEdit = auth.can("agent:write");

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Agent Studio"
        title="Agent 配置"
        subtitle="维护多个 Agent，并分别绑定不同 WPS 应用机器人；修改通过草稿、校验、发布 release 生效。"
        actions={(
          <>
            <Button onClick={() => navigate("/releases")}><GitBranch size={14} />配置发布</Button>
            {canEdit ? (
              <Button variant="primary" onClick={() => { setCreateForm({ name: "", description: "", system_prompt: "" }); setCreateOpen(true); }}>
                <Plus size={14} />新增 Agent
              </Button>
            ) : null}
          </>
        )}
      />
      <div className="agent-card-grid">
        {(query.data?.items ?? []).map((agent) => (
          <Card key={agent.id} className="card-pad">
            <div className="row-between" style={{ alignItems: "flex-start" }}>
              <div className="row" style={{ alignItems: "flex-start", gap: 12 }}>
                <div className="empty-icon"><Bot size={19} /></div>
                <div>
                  <h3 style={{ margin: 0 }}>{agent.name}</h3>
                  <p className="muted small" style={{ margin: "4px 0 0", maxWidth: 460 }}>{agent.description || "暂无描述"}</p>
                </div>
              </div>
              <StatusBadge status={agent.status} label={agent.status === "ACTIVE" ? "运行中" : agent.status} />
            </div>
            <div className="divider" />
            <div className="row" style={{ justifyContent: "space-between", gap: 12 }}>
              <div className="stack" style={{ gap: 5 }}>
                <div className="row"><Badge tone="info">当前版本 v{agent.active_version?.version ?? "—"}</Badge><Badge tone="muted">{agent.versions_count} 个版本</Badge></div>
                <span className="muted small">最近版本创建于 {fmtDate(agent.active_version?.created_at)}</span>
                <span className="muted small"><ShieldCheck size={12} style={{ verticalAlign: "middle", marginRight: 4 }} />写工具需审批 · 工具白名单约束</span>
              </div>
              <div className="row">
                {canEdit ? (
                  <Button size="sm" onClick={() => { setDeleteError(""); setDeleteTarget(agent); }}><Trash2 size={14} />删除</Button>
                ) : null}
                <Link to={`/agents/${agent.id}`} className="btn btn-primary btn-md">
                  打开 Studio <ChevronRight size={14} />
                </Link>
              </div>
            </div>
          </Card>
        ))}
        {!query.data?.items.length ? <Card className="card-pad"><div className="muted">暂无 Agent，点击右上角「新增 Agent」创建。</div></Card> : null}
      </div>

      <Modal
        open={createOpen}
        title="新增 Agent"
        subtitle="创建后自动生成初始版本 v1（默认只读工具白名单）；可进入 Agent Studio 继续调整并发布。"
        onClose={() => setCreateOpen(false)}
        footer={(
          <>
            <Button onClick={() => setCreateOpen(false)} disabled={createAgent.isPending}>取消</Button>
            <Button variant="primary" loading={createAgent.isPending} disabled={!createForm.name.trim()} onClick={() => createAgent.mutate()}>
              创建 Agent
            </Button>
          </>
        )}
      >
        <div className="stack">
          <Field label="Agent 名称" required>
            <Input value={createForm.name} onChange={(event) => setCreateForm((current) => ({ ...current, name: event.target.value }))} placeholder="例如 文档审查助手" />
          </Field>
          <Field label="描述">
            <Input value={createForm.description} onChange={(event) => setCreateForm((current) => ({ ...current, description: event.target.value }))} placeholder="说明这个 Agent 的使用场景" />
          </Field>
          <Field label="System Prompt" hint="留空将使用平台默认提示词；创建后可在 Agent Studio 修改。">
            <TextArea rows={5} value={createForm.system_prompt} onChange={(event) => setCreateForm((current) => ({ ...current, system_prompt: event.target.value }))} placeholder="你是企业协作 Agent，通过白名单工具帮助用户完成任务…" />
          </Field>
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={`删除 Agent「${deleteTarget?.name ?? ""}」？`}
        description="删除会移除该 Agent 及其全部草稿版本和工具策略；被应用机器人绑定或已有发布/运行记录的 Agent 不允许删除。"
        confirmLabel="删除 Agent"
        danger
        loading={deleteAgent.isPending}
        error={deleteError}
        onConfirm={() => { if (deleteTarget) deleteAgent.mutate(deleteTarget.id); }}
        onClose={() => { if (!deleteAgent.isPending) { setDeleteTarget(null); setDeleteError(""); } }}
      >
        <div className="alert alert-info">
          <ShieldCheck size={15} />
          <span>如需删除已被应用机器人使用的 Agent，请先在「应用与机器人」中把默认 Agent 切换到其他 Agent。</span>
        </div>
      </ConfirmDialog>
    </div>
  );
}
