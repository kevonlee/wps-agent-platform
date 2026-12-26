import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  CircleOff,
  CloudUpload,
  Eye,
  Package,
  Plug,
  Plus,
  RefreshCw,
  ShieldCheck,
  Upload,
  Wrench,
  XCircle,
} from "lucide-react";
import { api, getErrorMessage } from "../lib/api";
import { useAuth } from "../lib/auth";
import type { McpServer, PiPlugin, SkillPackage } from "../lib/types";
import { fmtDate, fmtNumber, SKILL_STATUS_LABELS, statusTone } from "../lib/format";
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
  RiskBadge,
  SectionTitle,
  Select,
  StatusBadge,
  TextArea,
  useToast,
} from "../components/ui";

const DOMAIN_OPTIONS = ["calendar", "drive", "im", "mail", "user", "dbsheet", "meeting", "airpage", "airsheet"];
const DOMAIN_ORDER: Record<string, number> = { calendar: 0, drive: 1, im: 2, mail: 3, user: 4, dbsheet: 5, meeting: 6, airpage: 7, airsheet: 8 };

export function McpPage() {
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const query = useQuery({ queryKey: ["mcp-servers"], queryFn: () => api<{ items: McpServer[] }>("/api/v1/mcp-servers"), enabled: auth.can("plugin:read") });
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [version, setVersion] = useState("1.0.0");
  const [domains, setDomains] = useState<string[]>(["calendar"]);
  const [transport, setTransport] = useState("stdio");
  const [exposure, setExposure] = useState("deferred");
  const [disableTarget, setDisableTarget] = useState<McpServer | null>(null);
  const [actionReason, setActionReason] = useState("");

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["mcp-servers"] });
    void queryClient.invalidateQueries({ queryKey: ["runtime-overview"] });
    void queryClient.invalidateQueries({ queryKey: ["deployment"] });
  };

  const createServer = useMutation({
    mutationFn: () => api<McpServer>("/api/v1/mcp-servers", {
      method: "POST",
      body: { name, version, domains, transport, exposure, command: "wps365-cli", args: ["mcp", "serve", "--domains", domains.join(",")] },
    }),
    onSuccess: (server) => {
      toast.push(`MCP 服务 ${server.name} ${server.version} 已注册`, "success");
      setCreateOpen(false);
      setName(""); setVersion("1.0.0"); setDomains(["calendar"]);
      invalidate();
    },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  const validateServer = useMutation({
    mutationFn: (id: string) => api(`/api/v1/mcp-servers/${id}/validate`, { method: "POST" }),
    onSuccess: () => { toast.push("MCP 校验通过，工具快照已刷新", "success"); invalidate(); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });
  const toggleServer = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "disable" | "enable" }) => api(`/api/v1/mcp-servers/${id}/${action}`, { method: "POST" }),
    onSuccess: (_, vars) => { toast.push(vars.action === "disable" ? "MCP 服务已停用" : "MCP 服务已启用", "success"); setDisableTarget(null); setActionReason(""); invalidate(); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  if (query.isLoading) return <LoadingState rows={4} />;
  if (query.isError) return <ErrorState message={getErrorMessage(query.error)} onRetry={() => void query.refetch()} />;
  const servers = [...(query.data?.items ?? [])].sort((left, right) => {
    const rank = (domains: string[]) => Math.min(...domains.map((domain) => DOMAIN_ORDER[domain] ?? 99));
    return rank(left.domains) - rank(right.domains);
  });
  const domainCount = new Set(servers.flatMap((server) => server.domains)).size;
  const toolCount = new Set(servers.flatMap((server) => server.tools_snapshot.map((tool) => tool.name))).size;

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Hot-pluggable capabilities"
        title="MCP 服务"
        subtitle="注册、校验、启停 wps365-cli MCP 服务，覆盖日历、IM、用户、邮箱、云文档、多维表格、会议、智能文档、智能表格 9 个业务域。新 run 使用新配置版本；活跃 run 固定旧版本，紧急停用会立即影响后续工具调用。"
        actions={(
          <>
            <Button onClick={() => { void query.refetch(); }}><RefreshCw size={14} />刷新</Button>
            {auth.can("plugin:manage") ? <Button variant="primary" onClick={() => setCreateOpen(true)}><Plus size={14} />注册 MCP</Button> : null}
          </>
        )}
      />

      {servers.length ? (
        <div className="alert alert-info">
          <Plug size={16} />
          <span>已接入 <b>{servers.length}</b> 个 MCP 服务 · <b>{domainCount}</b> 个业务域 · <b>{toolCount}</b> 个工具（来自 <code>wps365-cli mcp tools</code> 精装目录）</span>
        </div>
      ) : null}
      <div className="mcp-grid">
        {servers.map((server) => (
          <Card key={server.id} className="card-pad">
            <div className="row-between" style={{ alignItems: "flex-start" }}>
              <div className="row" style={{ alignItems: "flex-start", gap: 12 }}>
                <div className="empty-icon"><Plug size={18} /></div>
                <div>
                  <div className="row">
                    <h3 style={{ margin: 0 }}>{server.name}</h3>
                    <Badge tone="muted">v{server.version}</Badge>
                    <Badge tone="info">{server.transport}</Badge>
                  </div>
                  <div className="row" style={{ marginTop: 6, gap: 5 }}>
                    {server.domains.map((domain) => <Badge tone="purple" key={domain}>{domain}</Badge>)}
                  </div>
                </div>
              </div>
              <div className="stack" style={{ alignItems: "flex-end", gap: 5 }}>
                <StatusBadge status={server.status} label={server.status === "ENABLED" ? "已启用" : "已停用"} />
                <Badge tone={server.health === "HEALTHY" ? "success" : "warning"} dot>{server.health}</Badge>
              </div>
            </div>
            <div className="divider" />
            <div className="row-between">
              <div className="small muted">
                <div><Wrench size={12} style={{ verticalAlign: "middle", marginRight: 4 }} />{server.tool_count ?? server.tools_snapshot.length} 个工具 · {server.exposure}</div>
                <div style={{ marginTop: 4 }}>schema <code>{server.schema_hash.slice(0, 14)}…</code></div>
                <div style={{ marginTop: 4 }}>最近校验 {fmtDate(server.last_checked_at)}</div>
              </div>
              <div className="row" style={{ justifyContent: "flex-end" }}>
                <Button size="sm" onClick={() => navigate(`/plugins/mcp/${server.id}`)}><Eye size={13} />详情</Button>
                {auth.can("plugin:manage") ? (
                  <>
                    <Button size="sm" loading={validateServer.isPending} onClick={() => validateServer.mutate(server.id)}><ShieldCheck size={13} />校验</Button>
                    {server.status === "ENABLED"
                      ? <Button size="sm" variant="danger" onClick={() => { setDisableTarget(server); setActionReason(""); }}><CircleOff size={13} />停用</Button>
                      : <Button size="sm" onClick={() => toggleServer.mutate({ id: server.id, action: "enable" })}><CheckCircle2 size={13} />启用</Button>}
                  </>
                ) : null}
              </div>
            </div>
          </Card>
        ))}
      </div>

      <Modal
        open={createOpen}
        title="注册 MCP 服务"
        subtitle="按业务域从 wps365-cli 精装目录生成完整 tools_snapshot（9 个域共 120 个工具）；校验时会实时调用 wps365-cli tools/list 对比差异"
        onClose={() => setCreateOpen(false)}
        footer={<><Button onClick={() => setCreateOpen(false)}>取消</Button><Button variant="primary" loading={createServer.isPending} disabled={!name.trim() || domains.length === 0} onClick={() => createServer.mutate()}>注册</Button></>}
      >
        <div className="grid-2">
          <Field label="名称" required><Input value={name} onChange={(event) => setName(event.target.value)} placeholder="例如 wps365-custom" /></Field>
          <Field label="版本" required><Input value={version} onChange={(event) => setVersion(event.target.value)} /></Field>
          <Field label="Transport"><Select value={transport} onChange={(event) => setTransport(event.target.value)}><option value="stdio">stdio</option><option value="http">http</option></Select></Field>
          <Field label="Exposure"><Select value={exposure} onChange={(event) => setExposure(event.target.value)}><option value="deferred">deferred</option><option value="direct">direct</option><option value="codemode">codemode</option></Select></Field>
        </div>
        <Field label="业务域" hint="按业务域裁剪 wps365-cli MCP 工具；9 个业务域共 120 个精装命令。">
          <div className="row">
            {DOMAIN_OPTIONS.map((domain) => {
              const checked = domains.includes(domain);
              return (
                <label key={domain} className={`tool-option ${checked ? "checked" : ""}`} style={{ padding: "7px 9px" }}>
                  <input type="checkbox" checked={checked} onChange={() => setDomains((current) => checked ? current.filter((item) => item !== domain) : [...current, domain])} />
                  <span className="small">{domain}</span>
                </label>
              );
            })}
          </div>
        </Field>
      </Modal>

      <ConfirmDialog
        open={Boolean(disableTarget)}
        title={`停用 MCP 服务：${disableTarget?.name ?? ""}`}
        description="紧急停用会立即阻止后续工具调用，活跃 run 可能在下一次工具调用时失败。"
        danger
        requireReason
        confirmLabel="确认停用"
        loading={toggleServer.isPending}
        onClose={() => setDisableTarget(null)}
        onConfirm={(reason) => {
          if (!disableTarget) return;
          setActionReason(reason);
          toggleServer.mutate({ id: disableTarget.id, action: "disable" });
        }}
      >
        <div className="alert alert-danger"><XCircle size={16} /><span>建议先创建新 release 切换配置；紧急停用会记录审计并影响所有引用该 MCP 的 Agent。</span></div>
      </ConfirmDialog>
    </div>
  );
}

export function McpDetailPage() {
  const params = useParams<{ id: string }>();
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["mcp-server", params.id],
    queryFn: () => api<McpServer & { used_by_releases?: Array<Record<string, unknown>> }>(`/api/v1/mcp-servers/${params.id}`),
    enabled: Boolean(params.id),
  });
  const validate = useMutation({
    mutationFn: () => api(`/api/v1/mcp-servers/${params.id}/validate`, { method: "POST" }),
    onSuccess: () => { toast.push("校验通过", "success"); void queryClient.invalidateQueries({ queryKey: ["mcp-server", params.id] }); void queryClient.invalidateQueries({ queryKey: ["mcp-servers"] }); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });
  const reload = useMutation({
    mutationFn: () => api(`/api/v1/mcp-servers/${params.id}/reload`, { method: "POST" }),
    onSuccess: () => { toast.push("已刷新健康状态", "success"); void queryClient.invalidateQueries({ queryKey: ["mcp-server", params.id] }); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  if (query.isLoading) return <LoadingState rows={5} />;
  if (query.isError) return <ErrorState message={getErrorMessage(query.error)} onRetry={() => void query.refetch()} />;
  const server = query.data;
  if (!server) return <EmptyState title="MCP 服务不存在" />;

  return (
    <div className="stack">
      <PageHeader
        eyebrow="MCP server"
        title={`${server.name} · v${server.version}`}
        subtitle="工具 schema 快照、健康状态与引用关系；配置更新通过新版本/新 release 生效。"
        actions={<><Link to="/plugins/mcp" className="btn btn-secondary btn-md">返回 MCP 列表</Link><Button loading={validate.isPending} disabled={!auth.can("plugin:manage")} onClick={() => validate.mutate()}><ShieldCheck size={14} />校验</Button><Button loading={reload.isPending} onClick={() => reload.mutate()}><RefreshCw size={14} />刷新健康</Button></>}
      />
      <div className="grid-sidebar">
        <div className="stack">
          <Card className="card-pad">
            <SectionTitle title="工具列表" subtitle={`${server.tools_snapshot.length} 个工具 · schema ${server.schema_hash.slice(0, 18)}…`} />
            <div className="table-wrap">
              <table className="data-table">
                <thead><tr><th>工具</th><th>域</th><th>风险</th><th>身份</th><th>说明</th></tr></thead>
                <tbody>
                  {server.tools_snapshot.map((tool) => (
                    <tr key={tool.name}>
                      <td><div className="cell-main">{tool.label}</div><div className="cell-sub mono">{tool.name}</div></td>
                      <td><Badge tone="purple">{tool.domain}</Badge></td>
                      <td><RiskBadge risk={tool.risk} /></td>
                      <td><Badge tone={tool.auth_modes?.length === 2 ? "info" : tool.identity === "delegated" ? "warning" : "muted"}>{tool.auth_modes?.length === 2 ? "app / delegated" : tool.identity}</Badge></td>
                      <td className="small muted">{tool.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
          <Card className="card-pad">
            <SectionTitle title="配置快照" />
            <JsonViewer value={{ transport: server.transport, command: server.command, args: server.args, env_refs: server.env_refs, domains: server.domains, exposure: server.exposure, timeout_ms: server.timeout_ms }} maxHeight={260} />
          </Card>
        </div>
        <div className="stack">
          <Card className="card-pad">
            <SectionTitle title="状态" />
            <dl className="key-value">
              <dt>运行状态</dt><dd><StatusBadge status={server.status} /></dd>
              <dt>健康检查</dt><dd><Badge tone={server.health === "HEALTHY" ? "success" : "warning"} dot>{server.health}</Badge></dd>
              <dt>最近校验</dt><dd>{fmtDate(server.last_checked_at)}</dd>
              <dt>创建/更新</dt><dd>{fmtDate(server.created_at)} / {fmtDate(server.updated_at)}</dd>
              <dt>引用发布</dt><dd>{server.used_by_releases?.length ? server.used_by_releases.map((release) => `r${String(release.release_no)}`).join("、") : "暂无"}</dd>
            </dl>
          </Card>
          <Card className="card-pad">
            <SectionTitle title="热插拔说明" />
            <div className="alert"><Wrench size={15} /><span>MCP 配置不可变。要更新命令/域/版本，应登记新版本、在 Agent Studio 校验并创建新的配置发布；活跃 run 固定旧 release。</span></div>
          </Card>
        </div>
      </div>
    </div>
  );
}

export function SkillsPage() {
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ["skills"], queryFn: () => api<{ items: SkillPackage[] }>("/api/v1/skills"), enabled: auth.can("plugin:read") });
  const [uploadOpen, setUploadOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState("");
  const [version, setVersion] = useState("1.0.0");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [detailId, setDetailId] = useState("");
  const detailQuery = useQuery({
    queryKey: ["skill", detailId],
    queryFn: () => api<SkillPackage>(`/api/v1/skills/${detailId}`),
    enabled: Boolean(detailId),
  });

  const invalidate = () => { void queryClient.invalidateQueries({ queryKey: ["skills"] }); void queryClient.invalidateQueries({ queryKey: ["agent", "agent_main"] }); };

  const runAction = async (id: string, action: "scan" | "approve" | "disable" | "enable") => {
    setActionError("");
    try {
      if (action === "scan") {
        const result = await api<{ ok: boolean; checks: Array<{ name: string; ok: boolean; message: string }> }>(`/api/v1/skills/${id}/scan`, { method: "POST" });
        if (!result.ok) {
          const failed = result.checks.filter((check) => !check.ok).map((check) => check.message).join("；");
          toast.push(`扫描未通过：${failed || "请查看 Skill 包"}` , "error");
        } else {
          toast.push("扫描通过，请继续审核", "success");
        }
      } else {
        await api(`/api/v1/skills/${id}/${action}`, { method: "POST" });
        toast.push(`Skill 操作成功：${action}`, "success");
      }
      invalidate();
    } catch (error) {
      toast.push(getErrorMessage(error), "error");
    }
  };

  const submitUpload = async (event?: { preventDefault?: () => void }) => {
    event?.preventDefault?.();
    if (!file || !name.trim()) return;
    setBusy(true);
    setActionError("");
    try {
      const upload = await api<{ upload_id: string; upload_url: string }>("/api/v1/skills/uploads", { method: "POST", body: { filename: file.name, size_bytes: file.size } });
      await api(`/api/v1/skills/uploads/${upload.upload_id}`, { method: "PUT", body: file, headers: { "Content-Type": "application/octet-stream" } });
      await api("/api/v1/skills", { method: "POST", body: { upload_id: upload.upload_id, name: name.trim(), version: version.trim(), description: description.trim() } });
      toast.push("Skill 包已上传并登记，请执行扫描与审核", "success");
      setUploadOpen(false); setFile(null); setName(""); setVersion("1.0.0"); setDescription("");
      invalidate();
    } catch (error) {
      setActionError(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  if (query.isLoading) return <LoadingState rows={4} />;
  if (query.isError) return <ErrorState message={getErrorMessage(query.error)} onRetry={() => void query.refetch()} />;

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Skill registry"
        title="Skill 包"
        subtitle="上传、扫描、审核 Skill 包。SKILL.md 指令注入系统提示词；Python 脚本在无网络沙箱容器中通过 skill_run 执行；所有 Skill 仍需审核与发布绑定。"
        actions={<Button variant="primary" disabled={!auth.can("plugin:manage")} onClick={() => { setUploadOpen(true); setActionError(""); }}><Upload size={14} />上传 Skill</Button>}
      />
      <Card className="card-pad">
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr><th>Skill</th><th>状态</th><th>扫描/审核</th><th>来源</th><th>引用</th><th style={{ textAlign: "right" }}>操作</th></tr></thead>
            <tbody>
              {(query.data?.items ?? []).map((skill) => (
                <tr key={skill.id}>
                  <td>
                    <div className="cell-main">{skill.name} <Badge tone={skill.runtime === "python" ? "info" : "muted"}>{skill.runtime === "python" ? `Python · ${skill.scripts?.length ?? 0} 脚本` : "Prompt"}</Badge></div>
                    <div className="cell-sub">v{skill.version} · {skill.description}</div>
                    {skill.scripts?.length ? <div className="cell-sub mono">{skill.scripts.slice(0, 3).join("、")}{skill.scripts.length > 3 ? "…" : ""}</div> : null}
                  </td>
                  <td><Badge tone={skill.status === "ENABLED" ? "success" : skill.status === "DISABLED" ? "danger" : "info"} dot>{SKILL_STATUS_LABELS[skill.status] ?? skill.status}</Badge></td>
                  <td>
                    <div className="row" style={{ gap: 4 }}>
                      <Badge tone={skill.scan_status === "PASSED" ? "success" : skill.scan_status === "FAILED" ? "danger" : "muted"}>scan {skill.scan_status}</Badge>
                      <Badge tone={skill.review_status === "APPROVED" ? "success" : "muted"}>{skill.review_status}</Badge>
                    </div>
                  </td>
                  <td><div className="cell-sub mono">{skill.source_ref}</div><div className="cell-sub">{fmtNumber(skill.size_bytes)} bytes · {skill.checksum.slice(0, 10)}…</div></td>
                  <td>{skill.used_by_releases ? <Badge tone="info">{skill.used_by_releases} 个 Active</Badge> : <span className="muted small">—</span>}</td>
                  <td>
                    <div className="cell-actions">
                      <Button size="sm" onClick={() => setDetailId(skill.id)}><Eye size={13} />详情</Button>
                      {skill.scan_status !== "PASSED" && auth.can("plugin:manage") ? <Button size="sm" onClick={() => void runAction(skill.id, "scan")}><ShieldCheck size={13} />扫描</Button> : null}
                      {skill.review_status !== "APPROVED" && skill.scan_status === "PASSED" && auth.can("plugin:approve") ? <Button size="sm" variant="primary" onClick={() => void runAction(skill.id, "approve")}><CheckCircle2 size={13} />审核通过</Button> : null}
                      {skill.status === "ENABLED"
                        ? <Button size="sm" variant="danger" disabled={!auth.can("plugin:manage")} onClick={() => void runAction(skill.id, "disable")}><CircleOff size={13} />停用</Button>
                        : skill.review_status === "APPROVED" ? <Button size="sm" disabled={!auth.can("plugin:manage")} onClick={() => void runAction(skill.id, "enable")}><CheckCircle2 size={13} />启用</Button> : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Modal
        open={uploadOpen}
        title="上传 Skill 包"
        subtitle="上传 ZIP（包含 SKILL.md，Python 脚本放在 scripts/ 下）或单个 SKILL.md；扫描和审核后可用于发布"
        onClose={() => setUploadOpen(false)}
        footer={<><Button onClick={() => setUploadOpen(false)} disabled={busy}>取消</Button><Button variant="primary" loading={busy} disabled={!file || !name.trim() || !version.trim()} onClick={() => void submitUpload()}><CloudUpload size={14} />上传并登记</Button></>}
      >
        <div className="skill-dropzone">
          <Upload size={22} />
          <div style={{ marginTop: 6 }}>{file ? `已选择：${file.name}（${fmtNumber(file.size)} bytes）` : "选择或拖拽 Skill 包（ZIP 或 SKILL.md，≤ 10MB）"}</div>
          <input type="file" accept=".zip,.md" onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
        </div>
        <div className="grid-2">
          <Field label="名称" required><Input value={name} onChange={(event) => setName(event.target.value)} placeholder="例如 合同摘要" /></Field>
          <Field label="版本" required><Input value={version} onChange={(event) => setVersion(event.target.value)} /></Field>
        </div>
        <Field label="描述"><TextArea rows={2} value={description} onChange={(event) => setDescription(event.target.value)} placeholder="说明这个 Skill 做什么、依赖哪些工具" /></Field>
        <div className="alert"><Package size={15} /><span>ZIP 需包含 <code>SKILL.md</code>（可选 YAML frontmatter）；Python 入口脚本放在 <code>scripts/*.py</code>，可选 <code>manifest.json</code> 声明 runtime/scripts/network。Python Runner 使用管理员维护的镜像，运行阶段不自动 pip 安装依赖；请将依赖预装到 <code>SKILL_PYTHON_IMAGE</code>。</span></div>
        {actionError ? <div className="inline-error">{actionError}</div> : null}
      </Modal>

      <Modal
        open={Boolean(detailId)}
        title={detailQuery.data ? `Skill 详情：${detailQuery.data.name}` : "Skill 详情"}
        subtitle={detailQuery.data ? `v${detailQuery.data.version} · ${detailQuery.data.runtime === "python" ? "Python Runner" : "Prompt 指令型"}` : ""}
        onClose={() => setDetailId("")}
        footer={<Button onClick={() => setDetailId("")}>关闭</Button>}
      >
        {detailQuery.isLoading ? <LoadingState rows={3} /> : detailQuery.isError ? <ErrorState message={getErrorMessage(detailQuery.error)} /> : detailQuery.data ? (
          <div className="stack">
            <div className="row" style={{ flexWrap: "wrap" }}>
              <Badge tone={detailQuery.data.runtime === "python" ? "info" : "muted"}>{detailQuery.data.runtime === "python" ? `Python · ${detailQuery.data.scripts?.length ?? 0} 脚本` : "Prompt"}</Badge>
              <Badge tone={detailQuery.data.scan_status === "PASSED" ? "success" : detailQuery.data.scan_status === "FAILED" ? "danger" : "muted"}>scan {detailQuery.data.scan_status}</Badge>
              <Badge tone={detailQuery.data.review_status === "APPROVED" ? "success" : "muted"}>{detailQuery.data.review_status}</Badge>
              {detailQuery.data.manifest?.network === true ? <Badge tone="danger">network</Badge> : null}
            </div>
            <div>
              <div className="muted small">描述</div>
              <div>{detailQuery.data.description || "未填写描述"}</div>
            </div>
            {detailQuery.data.scripts?.length ? (
              <div>
                <div className="muted small">允许执行的 Python 脚本</div>
                <div className="stack" style={{ gap: 4 }}>
                  {detailQuery.data.scripts.map((script) => <div key={script} className="mono small">{script}</div>)}
                </div>
              </div>
            ) : null}
            {detailQuery.data.requirements?.length ? (
              <div>
                <div className="muted small">依赖声明（Runner 默认不联网安装）</div>
                <div className="mono small">{detailQuery.data.requirements.join(", ")}</div>
              </div>
            ) : null}
            <div>
              <div className="muted small">SKILL.md 指令（{detailQuery.data.instructions_chars ?? detailQuery.data.instructions?.length ?? 0} 字符）</div>
              <pre className="json-viewer" style={{ maxHeight: 260, overflow: "auto" }}>{detailQuery.data.instructions ?? ""}</pre>
            </div>
            <div>
              <div className="muted small">包内文件（{detailQuery.data.files?.length ?? 0}）</div>
              <div className="mono small" style={{ maxHeight: 130, overflow: "auto" }}>
                {(detailQuery.data.files ?? []).map((file) => <div key={file.path}>{file.path} · {fmtNumber(file.size)} bytes</div>)}
              </div>
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}

export function PluginsPage() {
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ["plugins"], queryFn: () => api<{ items: PiPlugin[] }>("/api/v1/plugins"), enabled: auth.can("plugin:read") });
  const [registerOpen, setRegisterOpen] = useState(false);
  const [name, setName] = useState("");
  const [version, setVersion] = useState("1.0.0");
  const [description, setDescription] = useState("");
  const [signature, setSignature] = useState("");
  const [manifestText, setManifestText] = useState('{"hooks":["beforeToolCall"]}');

  const invalidate = () => { void queryClient.invalidateQueries({ queryKey: ["plugins"] }); };
  const register = useMutation({
    mutationFn: () => api("/api/v1/plugins", { method: "POST", body: { name, version, description, signature, manifest: JSON.parse(manifestText || "{}") as Record<string, unknown> } }),
    onSuccess: () => { toast.push("受信插件已登记", "success"); setRegisterOpen(false); setName(""); setSignature(""); invalidate(); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });
  const toggle = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "disable" | "enable" }) => api(`/api/v1/plugins/${id}/${action}`, { method: "POST" }),
    onSuccess: (_, vars) => { toast.push(vars.action === "disable" ? "插件已停用" : "插件已启用", "success"); invalidate(); },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  if (query.isLoading) return <LoadingState rows={4} />;
  if (query.isError) return <ErrorState message={getErrorMessage(query.error)} onRetry={() => void query.refetch()} />;

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Pi extensions"
        title="Pi 插件"
        subtitle="仅允许平台内置或审核签名的 Pi 扩展。扩展在 Pi 进程内运行并继承宿主权限，不能把任意上传等同于安全热加载；代码型插件应走独立沙箱。"
        actions={<Button variant="primary" disabled={!auth.can("plugin:manage")} onClick={() => setRegisterOpen(true)}><Plus size={14} />登记受信插件</Button>}
      />
      <Card className="card-pad">
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr><th>插件</th><th>信任级别</th><th>兼容性</th><th>签名</th><th>状态</th><th style={{ textAlign: "right" }}>操作</th></tr></thead>
            <tbody>
              {(query.data?.items ?? []).map((plugin) => (
                <tr key={plugin.id}>
                  <td><div className="cell-main">{plugin.name} <span className="muted">v{plugin.version}</span></div><div className="cell-sub">{plugin.description}</div><div className="cell-sub mono">{plugin.checksum.slice(0, 14)}…</div></td>
                  <td><Badge tone={plugin.trust_level === "builtin" ? "success" : "info"}>{plugin.trust_level}</Badge></td>
                  <td className="small">{plugin.compatibility}</td>
                  <td><Badge tone={plugin.signature ? "success" : "danger"}>{plugin.signature ? "已签名" : "无签名"}</Badge></td>
                  <td><StatusBadge status={plugin.status} label={plugin.status === "ENABLED" ? "已启用" : "已停用"} /></td>
                  <td><div className="cell-actions">
                    {plugin.status === "ENABLED"
                      ? <Button size="sm" variant="danger" disabled={!auth.can("plugin:manage")} onClick={() => toggle.mutate({ id: plugin.id, action: "disable" })}><CircleOff size={13} />停用</Button>
                      : <Button size="sm" disabled={!auth.can("plugin:manage")} onClick={() => toggle.mutate({ id: plugin.id, action: "enable" })}><CheckCircle2 size={13} />启用</Button>}
                  </div></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Modal
        open={registerOpen}
        title="登记受信 Pi 插件"
        subtitle="首期仅支持已签名插件；生产环境应对接制品仓库与签名校验"
        onClose={() => setRegisterOpen(false)}
        footer={<><Button onClick={() => setRegisterOpen(false)}>取消</Button><Button variant="primary" loading={register.isPending} disabled={!name.trim() || !signature.trim()} onClick={() => register.mutate()}>登记</Button></>}
      >
        <div className="grid-2">
          <Field label="名称" required><Input value={name} onChange={(event) => setName(event.target.value)} placeholder="例如 calendar-guard" /></Field>
          <Field label="版本" required><Input value={version} onChange={(event) => setVersion(event.target.value)} /></Field>
        </div>
        <Field label="描述"><Input value={description} onChange={(event) => setDescription(event.target.value)} /></Field>
        <Field label="签名" required hint="签名必须由平台/制品库验证；无签名插件不会被允许进入 core。">
          <Input value={signature} onChange={(event) => setSignature(event.target.value)} placeholder="signed-by-platform" />
        </Field>
        <Field label="Manifest JSON"><TextArea rows={3} value={manifestText} onChange={(event) => setManifestText(event.target.value)} /></Field>
      </Modal>
    </div>
  );
}
