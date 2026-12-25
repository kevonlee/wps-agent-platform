import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Bot, CheckCircle2, FlaskConical, GitBranch, Play, RotateCcw, Save, Send, ShieldAlert, Wrench } from "lucide-react";
import { api, getErrorMessage } from "../lib/api";
import { useAuth, useDeploymentQuery } from "../lib/auth";
import type { AgentDetail, AgentVersion, ReleaseDetail, ToolDefinition } from "../lib/types";
import { fmtDate, TOOL_RISK_LABELS } from "../lib/format";
import {
  Badge,
  Button,
  Card,
  ErrorState,
  Field,
  Input,
  JsonViewer,
  LoadingState,
  PageHeader,
  RiskBadge,
  SectionTitle,
  Select,
  TextArea,
  useToast,
} from "../components/ui";

interface VersionDetail extends AgentVersion {
  skill_ids: string[];
  mcp_server_ids?: string[];
  plugin_ids?: string[];
  tool_policy: {
    allowlist: string[];
    denylist: string[];
    approval_rules: Record<string, unknown>;
    limits: Record<string, unknown>;
  } | null;
}

interface TestResult {
  reply: string;
  steps: Array<{ type: string; tool?: string; status: string; message?: string }>;
  tools: string[];
  policy: string[];
}

interface DraftForm {
  system_prompt: string;
  model_route_id: string;
  selectedTools: string[];
  selectedSkills: string[];
  maxTurns: number;
  maxToolCalls: number;
}

export function AgentStudioPage() {
  const params = useParams<{ agentId: string }>();
  const agentId = params.agentId ?? "";
  const auth = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const deployment = useDeploymentQuery(auth.can("deployment:read"));

  const agentQuery = useQuery({
    queryKey: ["agent", agentId],
    queryFn: () => api<AgentDetail>(`/api/v1/agents/${agentId}`),
    enabled: Boolean(agentId) && auth.can("agent:read"),
  });

  const [selectedVersionId, setSelectedVersionId] = useState<string>("");
  const [dirty, setDirty] = useState(false);
  const [form, setForm] = useState<DraftForm>({ system_prompt: "", model_route_id: "", selectedTools: [], selectedSkills: [], maxTurns: 8, maxToolCalls: 8 });
  const [validation, setValidation] = useState<{ ok: boolean; checks: Array<{ name: string; ok: boolean; message: string }> } | null>(null);
  const [testInput, setTestInput] = useState("");
  const [testMessages, setTestMessages] = useState<Array<{ role: "user" | "assistant"; text: string; meta?: string }>>([]);
  const [testResult, setTestResult] = useState<TestResult | null>(null);

  useEffect(() => {
    if (!selectedVersionId && agentQuery.data) {
      const initial = agentQuery.data.current_version?.id ?? agentQuery.data.versions[0]?.id ?? "";
      if (initial) setSelectedVersionId(initial);
    }
  }, [agentQuery.data, selectedVersionId]);

  const versionQuery = useQuery({
    queryKey: ["agent-version", agentId, selectedVersionId],
    queryFn: () => api<VersionDetail>(`/api/v1/agents/${agentId}/versions/${selectedVersionId}`),
    enabled: Boolean(agentId && selectedVersionId),
  });

  useEffect(() => {
    if (!versionQuery.data || !agentQuery.data) return;
    const version = versionQuery.data;
    const allTools = agentQuery.data.catalog.tools.map((tool) => tool.name);
    const allowlist = version.tool_policy?.allowlist ?? [];
    const limits = version.limits ?? {};
    setForm({
      system_prompt: version.system_prompt,
      model_route_id: version.model_route_id,
      selectedTools: allowlist.length ? allowlist.filter((name) => allTools.includes(name)) : allTools.filter((name) => {
        const tool = agentQuery.data.catalog.tools.find((item) => item.name === name);
        return tool?.risk === "read";
      }),
      selectedSkills: version.skill_ids ?? [],
      maxTurns: typeof limits.max_turns === "number" ? limits.max_turns : 8,
      maxToolCalls: typeof limits.max_tool_calls === "number" ? limits.max_tool_calls : 8,
    });
    setValidation(null);
    setTestResult(null);
    setDirty(false);
  }, [versionQuery.data, agentQuery.data]);

  const updateForm = (patch: Partial<DraftForm>) => {
    setForm((current) => ({ ...current, ...patch }));
    setDirty(true);
  };

  const saveVersion = useMutation({
    mutationFn: () => api<AgentVersion>(`/api/v1/agents/${agentId}/versions`, {
      method: "POST",
      body: {
        system_prompt: form.system_prompt,
        model_route_id: form.model_route_id,
        allow_tools: form.selectedTools,
        skill_ids: form.selectedSkills,
        limits: { max_turns: form.maxTurns, max_tool_calls: form.maxToolCalls, max_duration_seconds: 600, token_budget: 20000 },
      },
    }),
    onSuccess: async (version) => {
      toast.push(`已保存草稿版本 v${version.version}`, "success");
      setDirty(false);
      setSelectedVersionId(version.id);
      await queryClient.invalidateQueries({ queryKey: ["agent", agentId] });
      await queryClient.invalidateQueries({ queryKey: ["agent-version", agentId, version.id] });
    },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  const validateVersion = useMutation({
    mutationFn: () => api<{ ok: boolean; checks: Array<{ name: string; ok: boolean; message: string }> }>(
      `/api/v1/agents/${agentId}/versions/${selectedVersionId}/validate`,
      { method: "POST" },
    ),
    onSuccess: (result) => {
      setValidation(result);
      toast.push(result.ok ? "校验通过" : "校验存在失败项", result.ok ? "success" : "error");
    },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  const publish = useMutation({
    mutationFn: () => api<ReleaseDetail>("/api/v1/config-releases", {
      method: "POST",
      body: { agent_version_id: selectedVersionId, notes: `来自 Agent Studio v${versionQuery.data?.version ?? "?"}` },
    }),
    onSuccess: (release) => {
      toast.push(`已创建候选 Release r${release.release_no}`, "success");
      void queryClient.invalidateQueries({ queryKey: ["releases"] });
      void queryClient.invalidateQueries({ queryKey: ["deployment"] });
      navigate("/releases");
    },
    onError: (error) => toast.push(getErrorMessage(error), "error"),
  });

  const runTest = useMutation({
    mutationFn: (message: string) => api<TestResult>(`/api/v1/agents/${agentId}/versions/${selectedVersionId}/test`, {
      method: "POST",
      body: { message },
    }),
    onSuccess: (result, message) => {
      setTestMessages((current) => [...current, { role: "user", text: message }, { role: "assistant", text: result.reply, meta: `工具 ${result.steps.filter((step) => step.type === "tool").length} 个 · 策略 ${result.policy.join(" / ") || "无写操作"}` }]);
      setTestResult(result);
      setTestInput("");
    },
    onError: (error, message) => {
      setTestMessages((current) => [...current, { role: "user", text: message }, { role: "assistant", text: getErrorMessage(error), meta: "测试失败" }]);
    },
  });

  const activeReleaseVersionId = deployment.data?.active_release?.agent_version_id;
  const availableTools = agentQuery.data?.catalog.tools ?? [];
  const groupedTools = useMemo(() => {
    const groups = new Map<string, ToolDefinition[]>();
    for (const tool of availableTools) {
      const list = groups.get(tool.domain) ?? [];
      list.push(tool);
      groups.set(tool.domain, list);
    }
    return [...groups.entries()];
  }, [availableTools]);

  if (agentQuery.isLoading) return <LoadingState rows={6} />;
  if (agentQuery.isError) return <ErrorState message={getErrorMessage(agentQuery.error)} onRetry={() => void agentQuery.refetch()} />;
  const data = agentQuery.data;
  if (!data) return <ErrorState title="Agent 不存在" message="请检查 Agent ID" />;

  const canEdit = auth.can("agent:write");
  const canTest = auth.can("agent:test");
  const canPublish = auth.can("release:publish");
  const selectedVersion = data.versions.find((version) => version.id === selectedVersionId);

  const toggleTool = (name: string) => {
    if (!canEdit) return;
    setForm((current) => ({
      ...current,
      selectedTools: current.selectedTools.includes(name)
        ? current.selectedTools.filter((item) => item !== name)
        : [...current.selectedTools, name],
    }));
    setDirty(true);
  };
  const toggleSkill = (id: string) => {
    if (!canEdit) return;
    setForm((current) => ({
      ...current,
      selectedSkills: current.selectedSkills.includes(id)
        ? current.selectedSkills.filter((item) => item !== id)
        : [...current.selectedSkills, id],
    }));
    setDirty(true);
  };

  const resetFromSelected = () => {
    if (versionQuery.data && data) {
      const version = versionQuery.data;
      const limits = version.limits ?? {};
      setForm({
        system_prompt: version.system_prompt,
        model_route_id: version.model_route_id,
        selectedTools: version.tool_policy?.allowlist ?? [],
        selectedSkills: version.skill_ids ?? [],
        maxTurns: typeof limits.max_turns === "number" ? limits.max_turns : 8,
        maxToolCalls: typeof limits.max_tool_calls === "number" ? limits.max_tool_calls : 8,
      });
      setDirty(false);
    }
  };

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Agent Studio"
        title={data.agent.name}
        subtitle="编辑草稿、校验配置、测试对话，再创建不可变版本并提交配置发布。正在运行的 run 不受影响。"
        actions={(
          <>
            <Button onClick={() => navigate("/agents")}>返回列表</Button>
            <Button onClick={() => navigate("/releases")}><GitBranch size={14} />发布历史</Button>
          </>
        )}
      />

      <div className="alert alert-info">
        <ShieldAlert size={16} />
        <span>当前 Agent 绑定 <b>Release r{deployment.data?.active_release?.release_no ?? "—"}</b>；
          {selectedVersion ? <> 正在编辑/查看 <b>v{selectedVersion.version}</b>{activeReleaseVersionId === selectedVersion.id ? "（当前线上版本）" : ""}</> : "请选择版本"}。
          保存会创建新版本，发布后仅新 run 生效，活跃 run 固定旧版本。
        </span>
      </div>

      <div className="grid-sidebar">
        <div className="stack">
          <Card className="card-pad">
            <SectionTitle
              title="版本与基本信息"
              subtitle={selectedVersion ? `v${selectedVersion.version} · 创建于 ${fmtDate(selectedVersion.created_at)}` : "选择版本"}
              actions={dirty ? <Badge tone="warning" dot>有未保存修改</Badge> : <Badge tone="success">已同步</Badge>}
            />
            <div className="grid-2" style={{ gap: 12 }}>
              <Field label="当前编辑版本">
                <Select value={selectedVersionId} onChange={(event) => setSelectedVersionId(event.target.value)}>
                  {data.versions.map((version) => (
                    <option key={version.id} value={version.id}>
                      v{version.version} · {version.id === activeReleaseVersionId ? "线上版本" : "历史版本"} · {fmtDate(version.created_at)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="模型路由">
                <Select value={form.model_route_id} onChange={(event) => updateForm({ model_route_id: event.target.value })} disabled={!canEdit}>
                  {data.catalog.model_routes.map((route) => (
                    <option key={String(route.id)} value={String(route.id)}>
                      {String(route.name)} · {String(route.provider)}/{String(route.model)}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <Field label="System Prompt" hint="声明外部内容不可信、工具边界与审批规则；不要把密钥或用户敏感数据写入提示词。">
              <TextArea rows={8} value={form.system_prompt} onChange={(event) => updateForm({ system_prompt: event.target.value })} disabled={!canEdit} />
            </Field>
            <div className="grid-2" style={{ gap: 12 }}>
              <Field label="最大轮次">
                <Input type="number" min={1} max={30} value={form.maxTurns} onChange={(event) => updateForm({ maxTurns: Number(event.target.value) || 1 })} disabled={!canEdit} />
              </Field>
              <Field label="最大工具调用数">
                <Input type="number" min={1} max={30} value={form.maxToolCalls} onChange={(event) => updateForm({ maxToolCalls: Number(event.target.value) || 1 })} disabled={!canEdit} />
              </Field>
            </div>
          </Card>

          <Card className="card-pad">
            <SectionTitle title="工具白名单" subtitle={`已选 ${form.selectedTools.length} / ${availableTools.length}；写工具在运行时强制进入审批流程。`} />
            <div className="stack" style={{ gap: 12 }}>
              {groupedTools.map(([domain, tools]) => (
                <div key={domain}>
                  <div className="row" style={{ marginBottom: 6 }}><Badge tone="purple">{domain}</Badge><span className="muted small">{tools.length} 个工具</span></div>
                  <div className="tool-grid">
                    {tools.map((tool) => {
                      const checked = form.selectedTools.includes(tool.name);
                      return (
                        <label key={tool.name} className={`tool-option ${checked ? "checked" : ""}`}>
                          <input type="checkbox" checked={checked} onChange={() => toggleTool(tool.name)} disabled={!canEdit} />
                          <div style={{ minWidth: 0 }}>
                            <div className="tool-option-title">{tool.label} <RiskBadge risk={tool.risk} /><Badge tone={tool.identity === "delegated" ? "warning" : "muted"}>{tool.identity === "delegated" ? "用户身份" : "应用身份"}</Badge></div>
                            <div className="tool-option-desc">{tool.description}</div>
                            <div className="tool-option-name">{tool.name}</div>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </Card>

          <Card className="card-pad">
            <SectionTitle title="Skill 与运行策略" subtitle="仅已审核、启用且经由配置发布引用的 Skill 会被加载。" />
            <div className="stack">
              <div className="row">
                {data.catalog.skills.length ? data.catalog.skills.map((skill) => {
                  const id = String(skill.id);
                  const checked = form.selectedSkills.includes(id);
                  return (
                    <label key={id} className={`tool-option ${checked ? "checked" : ""}`} style={{ flex: "1 1 220px" }}>
                      <input type="checkbox" checked={checked} onChange={() => toggleSkill(id)} disabled={!canEdit} />
                      <div>
                        <div className="tool-option-title">{String(skill.name)} <Badge tone="muted">v{String(skill.version)}</Badge></div>
                        <div className="tool-option-desc">{String(skill.description ?? "")}</div>
                      </div>
                    </label>
                  );
                }) : <span className="muted small">暂无已审核 Skill</span>}
              </div>
              <div className="alert">
                <Wrench size={15} />
                <span>工具调用统一经过策略与审批：只读自动放行，写入/高风险必须进入审批中心并绑定参数哈希；运营 kill switch 可临时停用写工具。</span>
              </div>
            </div>
          </Card>

          <Card className="card-pad">
            <div className="row-between">
              <div>
                <h3 style={{ margin: 0 }}>保存与发布</h3>
                <div className="muted small" style={{ marginTop: 4 }}>
                  保存会创建新的不可变版本；校验与发布使用已保存版本。{dirty ? "当前有未保存修改，请先保存。" : "当前内容与已保存版本一致。"}
                </div>
              </div>
              <div className="row">
                <Button onClick={resetFromSelected} disabled={!dirty}><RotateCcw size={14} />重置</Button>
                <Button onClick={() => selectedVersionId && validateVersion.mutate()} loading={validateVersion.isPending} disabled={!selectedVersionId || dirty}>
                  <CheckCircle2 size={14} />校验版本
                </Button>
                <Button onClick={() => saveVersion.mutate()} loading={saveVersion.isPending} disabled={!canEdit || !dirty}>
                  <Save size={14} />保存为新版本
                </Button>
                <Button variant="primary" onClick={() => publish.mutate()} loading={publish.isPending} disabled={!canPublish || dirty || !selectedVersionId}>
                  <GitBranch size={14} />创建发布候选
                </Button>
              </div>
            </div>
            {validation ? (
              <div className="stack" style={{ marginTop: 14, gap: 6 }}>
                {validation.checks.map((check) => (
                  <div className="row small" key={check.name}>
                    {check.ok ? <CheckCircle2 size={14} color="var(--success)" /> : <span style={{ color: "var(--danger)" }}>✕</span>}
                    <b>{check.name}</b><span className="muted">{check.message}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </Card>
        </div>

        <div className="stack">
          <Card className="card-pad">
            <SectionTitle
              title="草稿测试对话"
              subtitle={`测试版本 v${versionQuery.data?.version ?? selectedVersion?.version ?? "?"} · 写工具在测试模式被拦截，不产生真实副作用`}
            />
            <div className="chat-panel">
              <div className="chat-messages">
                {testMessages.length ? testMessages.map((message, index) => (
                  <div key={`${message.role}-${index}`} className={`chat-bubble ${message.role === "user" ? "chat-user" : "chat-assistant"}`}>
                    {message.text}
                    {message.meta ? <div className="chat-meta">{message.meta}</div> : null}
                  </div>
                )) : (
                  <div className="empty-state" style={{ padding: "28px 10px" }}>
                    <div className="empty-icon"><FlaskConical size={19} /></div>
                    <h3>还没有测试消息</h3>
                    <p>试试“帮我查一下今天的日程”或“帮我新建一个明天上午 10 点的会议日程”。</p>
                  </div>
                )}
              </div>
              <div className="row" style={{ marginTop: 10 }}>
                <Input
                  value={testInput}
                  onChange={(event) => setTestInput(event.target.value)}
                  placeholder={dirty ? "请先保存新版本再测试" : "输入测试消息…"}
                  disabled={dirty || !canTest}
                  onKeyDown={(event) => { if (event.key === "Enter" && testInput.trim() && !dirty) runTest.mutate(testInput.trim()); }}
                />
                <Button variant="primary" loading={runTest.isPending} disabled={dirty || !canTest || !testInput.trim()} onClick={() => runTest.mutate(testInput.trim())}>
                  <Send size={14} />发送
                </Button>
              </div>
            </div>
            {testResult ? (
              <div className="stack" style={{ marginTop: 12, gap: 8 }}>
                <div className="row"><Badge tone="info">命中工具 {new Set(testResult.steps.filter((step) => step.type === "tool" && step.status === "SUCCEEDED").map((step) => step.tool)).size}</Badge><Badge tone={testResult.policy.some((item) => item.startsWith("block")) ? "warning" : "success"}>{testResult.policy.length} 条策略决策</Badge></div>
                {testResult.policy.length ? <JsonViewer value={testResult.policy} maxHeight={120} /> : null}
                {testResult.steps.length ? <JsonViewer value={testResult.steps} maxHeight={180} /> : null}
              </div>
            ) : null}
          </Card>

          <Card className="card-pad">
            <SectionTitle title="版本历史" subtitle="不可变版本；点击切换查看/编辑基于该版本的新草稿。" />
            <div className="table-wrap">
              <table className="data-table">
                <thead><tr><th>版本</th><th>创建</th><th>状态</th></tr></thead>
                <tbody>
                  {data.versions.map((version) => (
                    <tr key={version.id} className="clickable-row" onClick={() => setSelectedVersionId(version.id)} style={{ background: version.id === selectedVersionId ? "var(--primary-soft)" : undefined }}>
                      <td><div className="cell-main">v{version.version}</div><div className="cell-sub mono">{version.id.slice(0, 12)}…</div></td>
                      <td>{fmtDate(version.created_at)}</td>
                      <td>{version.id === activeReleaseVersionId ? <Badge tone="success">线上</Badge> : <Badge tone="muted">历史</Badge>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <Card className="card-pad">
            <SectionTitle title="快捷操作" />
            <div className="stack" style={{ gap: 8 }}>
              <Button onClick={() => navigate("/approvals")}><ShieldAlert size={14} />打开审批中心</Button>
              <Button onClick={() => navigate("/plugins/mcp")}><Wrench size={14} />查看 MCP 服务</Button>
              <Link to="/releases" className="btn btn-secondary btn-md"><GitBranch size={14} />配置发布与回滚</Link>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
