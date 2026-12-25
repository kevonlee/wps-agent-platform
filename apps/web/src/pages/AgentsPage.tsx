import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Bot, ChevronRight, GitBranch, ShieldCheck } from "lucide-react";
import { api, getErrorMessage } from "../lib/api";
import { useAuth } from "../lib/auth";
import type { AgentSummary } from "../lib/types";
import { Badge, Card, ErrorState, LoadingState, PageHeader, StatusBadge } from "../components/ui";
import { fmtDate } from "../lib/format";

export function AgentsPage() {
  const auth = useAuth();
  const query = useQuery({
    queryKey: ["agents"],
    queryFn: () => api<{ items: AgentSummary[] }>("/api/v1/agents"),
    enabled: auth.can("agent:read"),
  });

  if (query.isLoading) return <LoadingState rows={4} />;
  if (query.isError) return <ErrorState message={getErrorMessage(query.error)} onRetry={() => void query.refetch()} />;

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Agent Studio"
        title="Agent 配置"
        subtitle="单部署实例维护一个主 Agent；多 Agent 通过复制独立部署实例隔离。修改通过草稿、校验、发布 release 生效。"
        actions={<Link to="/releases" className="btn btn-secondary btn-md"><GitBranch size={14} />配置发布</Link>}
      />
      <div className="grid-2">
        {(query.data?.items ?? []).map((agent) => (
          <Card key={agent.id} className="card-pad">
            <div className="row-between" style={{ alignItems: "flex-start" }}>
              <div className="row" style={{ alignItems: "flex-start", gap: 12 }}>
                <div className="empty-icon"><Bot size={19} /></div>
                <div>
                  <h3 style={{ margin: 0 }}>{agent.name}</h3>
                  <p className="muted small" style={{ margin: "4px 0 0", maxWidth: 460 }}>{agent.description}</p>
                </div>
              </div>
              <StatusBadge status={agent.status} label={agent.status === "ACTIVE" ? "运行中" : agent.status} />
            </div>
            <div className="divider" />
            <div className="row" style={{ justifyContent: "space-between" }}>
              <div className="stack" style={{ gap: 5 }}>
                <div className="row"><Badge tone="info">当前版本 v{agent.active_version?.version ?? "—"}</Badge><Badge tone="muted">{agent.versions_count} 个版本</Badge></div>
                <span className="muted small">最近版本创建于 {fmtDate(agent.active_version?.created_at)}</span>
                <span className="muted small"><ShieldCheck size={12} style={{ verticalAlign: "middle", marginRight: 4 }} />写工具需审批 · 工具白名单约束</span>
              </div>
              <Link to={`/agents/${agent.id}`} className="btn btn-primary btn-md">
                打开 Studio <ChevronRight size={14} />
              </Link>
            </div>
          </Card>
        ))}
        {!query.data?.items.length ? <Card className="card-pad"><div className="muted">暂无 Agent，请先初始化部署数据。</div></Card> : null}
      </div>
    </div>
  );
}
