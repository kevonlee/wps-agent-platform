import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { CheckCircle2, FlaskConical, GitBranch, Layers, RotateCcw, Save, Send, Settings2, ShieldAlert, Wrench } from "lucide-react";
import { api, getErrorMessage } from "../lib/api";
import { useAuth, useDeploymentQuery } from "../lib/auth";
import type { AgentDetail, AgentVersion, AppConfig, ReleaseDetail, ToolDefinition } from "../lib/types";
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

type StudioTab = "basic" | "capabilities" | "test";

interface DraftForm {
  system_prompt: string;
  model_route_id: string;
  selectedTools: string[];
  selectedMcpServers: string[];
  selectedSkills: string[];
  selectedPlugins: string[];
  maxTurns: number;
  maxToolCalls: number;
}

const DOMAIN_META: Record<string, { label: string; description: string; order: number }> = {
  calendar: { label: "日历", description: "日程、日历、参会人与会议室", order: 1 },
  drive: { label: "云文档", description: "文档、网盘、链接与版本", order: 2 },
  im: { label: "协作消息", description: "会话、群成员与消息收发", order: 3 },
  mail: { label: "邮箱", description: "邮箱、邮件与草稿", order: 4 },
  user: { label: "用户与组织", description: "用户、部门与搜索", order: 5 },
  dbsheet: { label: "多维表格", description: "数据表、字段与记录", order: 6 },
  meeting: { label: "会议", description: "会议、参会人、纪要与转写", order: 7 },
  airpage: { label: "智能文档", description: "文档区块、导入导出", order: 8 },
  airsheet: { label: "智能表格", description: "工作表、数据与行", order: 9 },
  skill: { label: "Skill 运行", description: "已绑定 Python Skill 的沙箱脚本执行", order: 10 },
};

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
  const appsQuery = useQuery({
    queryKey: ["apps"],
    queryFn: () => api<{ items: AppConfig[] }>("/api/v1/apps"),
    enabled: auth.can("app:read"),
  });

  const [selectedVersionId, setSelectedVersionId] = useState<string>("");
  const [publishAppRef, setPublishAppRef] = useState<string>("");
  const [dirty, setDirty] = useState(false);
  const [form, setForm] = useState<DraftForm>({ system_prompt: "", model_route_id: "", selectedTools: [], selectedMcpServers: [], selectedSkills: [], selectedPlugins: [], maxTurns: 8, maxToolCalls: 8 });
  const [validation, setValidation] = useState<{ ok: boolean; checks: Array<{ name: string; ok: boolean; message: string }> } | null>(null);
  const [testInput, setTestInput] = useState("");
  const [testMessages, setTestMessages] = useState<Array<{ role: "user" | "assistant"; text: string; meta?: string }>>([]);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [tab, setTab] = useState<StudioTab>("basic");

  useEffect(() => {
    if (!selectedVersionId && agentQuery.data) {
      const initial = agentQuery.data.current_version?.id ?? agentQuery.data.versions[0]?.id ?? "";
      if (initial) setSelectedVersionId(initial);
    }
  }, [agentQuery.data, selectedVersionId]);

  useEffect(() => {
    if (!publishAppRef && appsQuery.data?.items.length) {
      const preferred = appsQuery.data.items.find((app) => app.status === "ACTIVE" && app.bot?.default_agent_id === agentId) ?? appsQuery.data.items[0];
      if (preferred) setPublishAppRef(preferred.id);
    }
  }, [agentId, appsQuery.data, publishAppRef]);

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
    const selectedSkills = version.skill_ids ?? [];
    const hasPythonSkill = agentQuery.data.catalog.skills.some((skill) => selectedSkills.includes(skill.id) && skill.runtime === "python" && (skill.scripts_count ?? 0) > 0);
    const loadedTools = allowlist.length
      ? allowlist.filter((name) => allTools.includes(name))
      : agentQuery.data.catalog.tools.filter((tool) => tool.risk === "read").map((tool) => tool.name);
    setForm({
      system_prompt: version.system_prompt,
      model_route_id: version.model_route_id,
      selectedTools: loadedTools.filter((name) => name !== "skill_run" || hasPythonSkill),
      selectedMcpServers: version.mcp_server_ids ?? [],
      selectedSkills,
      selectedPlugins: version.plugin_ids ?? [],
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
        mcp_server_ids: form.selectedMcpServers,
        skill_ids: form.selectedSkills,
        plugin_ids: form.selectedPlugins,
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
      body: { agent_version_id: selectedVersionId, app_ref: publishAppRef || undefined, notes: `来自 Agent Studio v${versionQuery.data?.version ?? "?"}` },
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
  const allTools = agentQuery.data?.catalog.tools ?? [];
  const boundDomains = useMemo(() => {
    const selected = new Set(form.selectedMcpServers);
    const domains = new Set<string>();
    for (const server of agentQuery.data?.catalog.mcp_servers ?? []) {
      if (!selected.has(server.id)) continue;
      for (const domain of server.domains) domains.add(domain);
    }
    return domains;
  }, [agentQuery.data?.catalog.mcp_servers, form.selectedMcpServers]);
  const availableTools = useMemo(
    () => allTools.filter((tool) => tool.domain === "skill" || boundDomains.has(tool.domain)),
    [allTools, boundDomains],
  );
  const orderedMcpServers = useMemo(() => {
    const rank = (domains: string[]) => Math.min(...domains.map((domain) => DOMAIN_META[domain]?.order ?? 99));
    return [...(agentQuery.data?.catalog.mcp_servers ?? [])].sort((left, right) => rank(left.domains) - rank(right.domains));
  }, [agentQuery.data?.catalog.mcp_servers]);
  const groupedTools = useMemo(() => {
    const groups = new Map<string, ToolDefinition[]>();
    for (const tool of availableTools) {
      const list = groups.get(tool.domain) ?? [];
      list.push(tool);
      groups.set(tool.domain, list);
    }
    return [...groups.entries()].sort(([left], [right]) => (DOMAIN_META[left]?.order ?? 99) - (DOMAIN_META[right]?.order ?? 99));
  }, [availableTools]);

  if (agentQuery.isLoading) return <LoadingState rows={6} />;
  if (agentQuery.isError) return <ErrorState message={getErrorMessage(agentQuery.error)} onRetry={() => void agentQuery.refetch()} />;
  const data = agentQuery.data;
  if (!data) return <ErrorState title="Agent 不存在" message="请检查 Agent ID" />;

  const canEdit = auth.can("agent:write");
  const canTest = auth.can("agent:test");
  const canPublish = auth.can("release:publish");
  const selectedVersion = data.versions.find((version) => version.id === selectedVersionId);
  const selectedModelRoute = data.catalog.model_routes.find((route) => String(route.id) === form.model_route_id);
  const hasPythonSkillSelected = data.catalog.skills.some((skill) => form.selectedSkills.includes(skill.id) && skill.runtime === "python" && (skill.scripts_count ?? 0) > 0);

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
  const setSelectedMcpServers = (next: string[]) => {
    if (!canEdit || !data) return;
    const domains = new Set<string>();
    for (const server of data.catalog.mcp_servers) {
      if (next.includes(server.id)) for (const domain of server.domains) domains.add(domain);
    }
    setForm((current) => ({
      ...current,
      selectedMcpServers: next,
      selectedTools: current.selectedTools.filter((name) => {
        const tool = allTools.find((item) => item.name === name);
        return !tool || tool.domain === "skill" || domains.has(tool.domain);
      }),
    }));
    setDirty(true);
  };
  const toggleMcpServer = (id: string) => {
    setSelectedMcpServers(form.selectedMcpServers.includes(id)
      ? form.selectedMcpServers.filter((item) => item !== id)
      : [...form.selectedMcpServers, id]);
  };
  const toggleSkill = (id: string) => {
    if (!canEdit) return;
    setForm((current) => {
      const selectedSkills = current.selectedSkills.includes(id)
        ? current.selectedSkills.filter((item) => item !== id)
        : [...current.selectedSkills, id];
      const hasPythonSkill = data.catalog.skills.some((skill) => selectedSkills.includes(skill.id) && skill.runtime === "python" && (skill.scripts_count ?? 0) > 0);
      const hasSkillRun = current.selectedTools.includes("skill_run");
      const selectedTools = hasPythonSkill && !hasSkillRun
        ? [...current.selectedTools, "skill_run"]
        : !hasPythonSkill && hasSkillRun ? current.selectedTools.filter((name) => name !== "skill_run") : current.selectedTools;
      return { ...current, selectedSkills, selectedTools };
    });
    setDirty(true);
  };
  const togglePlugin = (id: string) => {
    if (!canEdit) return;
    setForm((current) => ({
      ...current,
      selectedPlugins: current.selectedPlugins.includes(id)
        ? current.selectedPlugins.filter((item) => item !== id)
        : [...current.selectedPlugins, id],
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
        selectedMcpServers: version.mcp_server_ids ?? [],
        selectedSkills: version.skill_ids ?? [],
        selectedPlugins: version.plugin_ids ?? [],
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

      <div className="studio-context">
        <div className="studio-context-main">
          <span className="studio-context-item">
            <span className="muted">线上发布</span>
            <Badge tone="info">Release r{deployment.data?.active_release?.release_no ?? "—"}</Badge>
          </span>
          <span className="studio-context-sep" />
          <span className="studio-context-item">
            <span className="muted">正在编辑</span>
            {selectedVersion ? <><b>v{selectedVersion.version}</b>{activeReleaseVersionId === selectedVersion.id ? <Badge tone="success">线上版本</Badge> : <Badge tone="muted">历史版本</Badge>}</> : <span>请选择版本</span>}
          </span>
          <span className="studio-context-sep" />
          <span className="studio-context-item">
            <span className="muted">模型路由</span>
            <b>{selectedModelRoute ? String(selectedModelRoute.name) : "未选择"}</b>
          </span>
        </div>
        <span className="muted small">保存创建不可变版本；发布后仅新 run 生效，活跃 run 固定旧版本。</span>
      </div>

      <div className="studio-toolbar">
        <div className="studio-tabs" role="tablist" aria-label="Agent Studio 配置分区">
          <button type="button" role="tab" aria-selected={tab === "basic"} className={`studio-tab ${tab === "basic" ? "studio-tab-active" : ""}`} onClick={() => setTab("basic")}>
            <Settings2 size={14} />基础配置
          </button>
          <button type="button" role="tab" aria-selected={tab === "capabilities"} className={`studio-tab ${tab === "capabilities" ? "studio-tab-active" : ""}`} onClick={() => setTab("capabilities")}>
            <Layers size={14} />能力与工具
            <span className="studio-tab-count">{form.selectedMcpServers.length}/{data.catalog.mcp_servers.length}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === "test"} className={`studio-tab ${tab === "test" ? "studio-tab-active" : ""}`} onClick={() => setTab("test")}>
            <FlaskConical size={14} />测试与发布
          </button>
        </div>
        <div className="studio-toolbar-actions">
          {dirty ? <Badge tone="warning" dot>有未保存修改</Badge> : <Badge tone="success" dot>已同步</Badge>}
          <Button size="sm" onClick={resetFromSelected} disabled={!dirty}><RotateCcw size={13} />重置</Button>
          <Button size="sm" onClick={() => selectedVersionId && validateVersion.mutate()} loading={validateVersion.isPending} disabled={!selectedVersionId || dirty}>
            <CheckCircle2 size={13} />校验
          </Button>
          <Button size="sm" variant="primary" onClick={() => saveVersion.mutate()} loading={saveVersion.isPending} disabled={!canEdit || !dirty}>
            <Save size={13} />保存新版本
          </Button>
        </div>
      </div>

      <div className={`studio-layout ${tab === "capabilities" ? "studio-layout-single" : ""} ${tab === "test" ? "studio-layout-test" : ""}`}>
        <div className="studio-main stack">
          <div hidden={tab !== "basic"}>
          <Card className="card-pad">
            <SectionTitle
              title="版本与基本信息"
              subtitle={selectedVersion ? `v${selectedVersion.version} · 创建于 ${fmtDate(selectedVersion.created_at)}` : "选择版本"}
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
          </div>

          <div className="stack" hidden={tab !== "capabilities"}>
            <div className="studio-stat-grid">
              <div className="studio-stat">
                <span className="muted small">MCP 服务</span>
                <b>{form.selectedMcpServers.length} / {data.catalog.mcp_servers.length}</b>
                <small className="muted">业务域工具服务</small>
              </div>
              <div className="studio-stat">
                <span className="muted small">工具白名单</span>
                <b>{form.selectedTools.length} / {availableTools.length}</b>
                <small className="muted">写操作需审批</small>
              </div>
              <div className="studio-stat">
                <span className="muted small">Skill</span>
                <b>{form.selectedSkills.length} / {data.catalog.skills.length}</b>
                <small className="muted">审核后加载</small>
              </div>
              <div className="studio-stat">
                <span className="muted small">Pi 插件</span>
                <b>{form.selectedPlugins.length} / {data.catalog.plugins.length}</b>
                <small className="muted">随版本固定</small>
              </div>
            </div>
          <Card className="card-pad">
            <SectionTitle
              title="MCP 服务绑定"
              subtitle={`已绑定 ${form.selectedMcpServers.length} / ${data.catalog.mcp_servers.length} 个业务域服务；未绑定的业务域不会出现在下方工具白名单。`}
              actions={canEdit ? (
                <>
                  <Button size="sm" onClick={() => setSelectedMcpServers(data.catalog.mcp_servers.filter((server) => server.status === "ENABLED").map((server) => server.id))}>全选启用</Button>
                  <Button size="sm" onClick={() => setSelectedMcpServers([])}>清空</Button>
                </>
              ) : undefined}
            />
            <div className="studio-mcp-grid">
              {orderedMcpServers.map((server) => {
                const checked = form.selectedMcpServers.includes(server.id);
                const disabled = !canEdit || (server.status !== "ENABLED" && !checked);
                return (
                  <label key={server.id} className={`tool-option ${checked ? "checked" : ""}`}>
                    <input type="checkbox" checked={checked} onChange={() => toggleMcpServer(server.id)} disabled={disabled} />
                    <div style={{ minWidth: 0 }}>
                      <div className="tool-option-title">
                        {server.name}
                        <Badge tone="muted">v{server.version}</Badge>
                        {server.domains.map((domain) => <Badge tone="purple" key={domain}>{DOMAIN_META[domain]?.label ?? domain}</Badge>)}
                        {server.status !== "ENABLED" ? <Badge tone="danger">已停用</Badge> : null}
                      </div>
                      <div className="tool-option-desc">{server.tool_count} 个工具 · {server.domains.map((domain) => DOMAIN_META[domain]?.description ?? domain).join("、")}</div>
                      <div className="tool-option-name">{server.id}</div>
                    </div>
                  </label>
                );
              })}
            </div>
          </Card>

          <Card className="card-pad">
            <SectionTitle
              title="工具白名单"
              subtitle={`已选 ${form.selectedTools.length} / ${availableTools.length}；按业务域折叠展示，写工具在运行时强制进入审批流程。`}
              actions={canEdit ? (
                <>
                  <Button size="sm" onClick={() => updateForm({ selectedTools: availableTools.filter((tool) => tool.risk === "read" && (tool.name !== "skill_run" || hasPythonSkillSelected)).map((tool) => tool.name) })}>全选只读</Button>
                  <Button size="sm" onClick={() => updateForm({ selectedTools: [] })}>清空</Button>
                </>
              ) : undefined}
            />
            {groupedTools.length ? (
              <div className="stack" style={{ gap: 8 }}>
                {groupedTools.map(([domain, tools]) => {
                  const meta = DOMAIN_META[domain];
                  const selectedCount = tools.filter((tool) => form.selectedTools.includes(tool.name)).length;
                  return (
                    <details key={domain} className="tool-domain-group">
                      <summary className="tool-domain-summary">
                        <span className="tool-domain-heading">
                          <span className="tool-domain-chevron">▸</span>
                          <Badge tone="purple">{domain}</Badge>
                          <b>{meta?.label ?? domain}</b>
                          <span className="muted small">{meta?.description ?? ""}</span>
                        </span>
                        <Badge tone={selectedCount ? "info" : "muted"}>已选 {selectedCount} / {tools.length}</Badge>
                      </summary>
                      <div className="tool-domain-body">
                        <div className="tool-grid">
                          {tools.map((tool) => {
                            const checked = form.selectedTools.includes(tool.name);
                            const requiresPythonSkill = tool.name === "skill_run" && !hasPythonSkillSelected;
                            return (
                              <label key={tool.name} className={`tool-option ${checked ? "checked" : ""}`}>
                                <input type="checkbox" checked={checked} onChange={() => toggleTool(tool.name)} disabled={!canEdit || requiresPythonSkill} />
                                <div style={{ minWidth: 0 }}>
                                  <div className="tool-option-title">{tool.label} <RiskBadge risk={tool.risk} /><Badge tone={tool.auth_modes?.length === 2 ? "info" : tool.identity === "delegated" ? "warning" : "muted"}>{tool.auth_modes?.length === 2 ? "app / delegated" : tool.identity === "delegated" ? "用户身份" : "应用身份"}</Badge>{requiresPythonSkill ? <Badge tone="muted">需先绑定 Python Skill</Badge> : null}</div>
                                  <div className="tool-option-desc">{tool.description}</div>
                                  <div className="tool-option-name">{tool.name}</div>
                                </div>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    </details>
                  );
                })}
              </div>
            ) : (
              <div className="alert">
                <Wrench size={15} />
                <span>当前版本未绑定 MCP 服务，请先在上方选择业务域服务。</span>
              </div>
            )}
            <div className="alert" style={{ marginTop: 12 }}>
              <Wrench size={15} />
              <span>工具调用统一经过策略与审批：只读自动放行，写入/高风险必须由发起人确认并绑定参数哈希；内置 ask_user 可在执行中向用户提问等待回复；运营 kill switch 可临时停用写工具。</span>
            </div>
          </Card>
          </div>

          <div className="studio-two-col" hidden={tab !== "capabilities"}>
          <Card className="card-pad">
            <SectionTitle
              title="Skill 配置"
              subtitle={`已选 ${form.selectedSkills.length} / ${data.catalog.skills.length}；仅已审核、启用且被版本引用的 Skill 会被加载。SKILL.md 注入系统提示词，Python 脚本通过 skill_run 在隔离沙箱中执行。`}
              actions={canEdit && data.catalog.skills.length ? (
                <>
                  <Button size="sm" onClick={() => updateForm({ selectedSkills: data.catalog.skills.map((skill) => skill.id) })}>全选</Button>
                  <Button size="sm" onClick={() => updateForm({ selectedSkills: [] })}>清空</Button>
                </>
              ) : undefined}
            />
            {data.catalog.skills.length ? (
              <div className="tool-grid">
                {data.catalog.skills.map((skill) => {
                  const id = skill.id;
                  const checked = form.selectedSkills.includes(id);
                  return (
                    <label key={id} className={`tool-option ${checked ? "checked" : ""}`}>
                      <input type="checkbox" checked={checked} onChange={() => toggleSkill(id)} disabled={!canEdit} />
                      <div style={{ minWidth: 0 }}>
                        <div className="tool-option-title">
                          {skill.name}
                          <Badge tone="muted">v{skill.version}</Badge>
                          <Badge tone={skill.runtime === "python" ? "info" : "muted"}>{skill.runtime === "python" ? `Python · ${skill.scripts_count ?? 0} 脚本` : "Prompt"}</Badge>
                        </div>
                        <div className="tool-option-desc">{skill.description || "未填写描述"}</div>
                        {skill.runtime === "python" && skill.scripts?.length ? <div className="tool-option-desc">脚本：{skill.scripts.slice(0, 3).join("、")}{skill.scripts.length > 3 ? "…" : ""}</div> : null}
                        <div className="tool-option-name">{skill.id}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            ) : (
              <div className="muted small">暂无已审核启用的 Skill。请先到 <Link to="/plugins/skills">Skill 包</Link> 上传、扫描并审核通过。</div>
            )}
          </Card>

          <Card className="card-pad">
            <SectionTitle
              title="Pi 插件配置"
              subtitle={`已选 ${form.selectedPlugins.length} / ${data.catalog.plugins.length}；绑定会随不可变版本与 Release 固定。`}
              actions={canEdit && data.catalog.plugins.length ? (
                <>
                  <Button size="sm" onClick={() => updateForm({ selectedPlugins: data.catalog.plugins.map((plugin) => plugin.id) })}>全选</Button>
                  <Button size="sm" onClick={() => updateForm({ selectedPlugins: [] })}>清空</Button>
                </>
              ) : undefined}
            />
            {data.catalog.plugins.length ? (
              <div className="tool-grid">
                {data.catalog.plugins.map((plugin) => {
                  const id = plugin.id;
                  const checked = form.selectedPlugins.includes(id);
                  return (
                    <label key={id} className={`tool-option ${checked ? "checked" : ""}`}>
                      <input type="checkbox" checked={checked} onChange={() => togglePlugin(id)} disabled={!canEdit} />
                      <div style={{ minWidth: 0 }}>
                        <div className="tool-option-title">{plugin.name} <Badge tone="muted">v{plugin.version}</Badge><Badge tone={plugin.trust_level === "builtin" ? "success" : "info"}>{plugin.trust_level}</Badge></div>
                        <div className="tool-option-desc">{plugin.description || "未填写描述"}</div>
                        <div className="tool-option-name">{plugin.id}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            ) : (
              <div className="muted small">暂无已启用的 Pi 插件。请先到 <Link to="/plugins/plugins">Pi 插件</Link> 登记并启用受信插件。</div>
            )}
            <div className="muted small" style={{ marginTop: 10 }}>本地演示运行时当前仅记录 Pi 插件绑定关系，不执行插件代码。</div>
          </Card>

          </div>

          <div hidden={tab !== "test"}>
          <Card className="card-pad studio-publish-card">
            <SectionTitle
              title="发布与校验"
              subtitle="创建候选 Release 后到「配置发布」执行灰度或激活；仅新 run 生效。"
            />
            <div className="stack" style={{ gap: 12 }}>
              <Field label="目标应用" hint="发布到该应用及其唯一应用机器人；请先在「应用与机器人」创建应用。">
                <Select value={publishAppRef} onChange={(event) => setPublishAppRef(event.target.value)} style={{ width: "100%" }} title="发布到应用">
                  <option value="">选择目标应用</option>
                  {(appsQuery.data?.items ?? []).map((app) => (
                    <option key={app.id} value={app.id}>{app.name}（{app.app_id}）</option>
                  ))}
                </Select>
              </Field>
              <div className="studio-publish-summary">
                <div className="studio-publish-row">
                  <span className="muted small">当前版本</span>
                  <b>v{versionQuery.data?.version ?? selectedVersion?.version ?? "?"}</b>
                </div>
                <div className="studio-publish-row">
                  <span className="muted small">保存状态</span>
                  {dirty ? <Badge tone="warning" dot>有未保存修改</Badge> : <Badge tone="success" dot>已保存</Badge>}
                </div>
                <div className="studio-publish-row">
                  <span className="muted small">线上发布</span>
                  <Badge tone="info">Release r{deployment.data?.active_release?.release_no ?? "—"}</Badge>
                </div>
              </div>
              <Button variant="primary" size="lg" onClick={() => publish.mutate()} loading={publish.isPending} disabled={!canPublish || dirty || !selectedVersionId || !publishAppRef} style={{ width: "100%" }}>
                <GitBranch size={14} />创建发布候选
              </Button>
              <div className="muted small">
                保存新版本与校验在顶部工具栏操作；校验与发布使用已保存版本。{!appsQuery.data?.items.length ? "请先创建 WPS 应用。" : ""}
              </div>
            </div>
            {validation ? (
              <div className="studio-validation">
                <div className="row-between">
                  <b className="small">校验结果</b>
                  <Badge tone={validation.ok ? "success" : "danger"}>{validation.ok ? "全部通过" : "存在失败项"}</Badge>
                </div>
                <div className="stack" style={{ gap: 6 }}>
                  {validation.checks.map((check) => (
                    <div className="studio-check-row" key={check.name}>
                      {check.ok ? <CheckCircle2 size={14} color="var(--success)" /> : <span style={{ color: "var(--danger)" }}>✕</span>}
                      <div>
                        <b>{check.name}</b>
                        <div className="muted small">{check.message}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </Card>
          </div>
        </div>

        <div className="studio-side stack">
          <div hidden={tab !== "test"}>
          <Card className="card-pad">
            <SectionTitle
              title="草稿测试对话"
              subtitle={`测试版本 v${versionQuery.data?.version ?? selectedVersion?.version ?? "?"} · 写工具在测试模式被拦截，不产生真实副作用`}
            />
            <div className="chat-panel studio-chat-panel">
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
          </div>

          <div className="stack" hidden={tab !== "basic"}>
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
            <div className="studio-quick-actions">
              <Button onClick={() => navigate("/approvals")}><ShieldAlert size={14} />审批中心</Button>
              <Button onClick={() => navigate("/plugins/mcp")}><Wrench size={14} />MCP 服务</Button>
              <Link to="/releases" className="btn btn-secondary btn-md"><GitBranch size={14} />配置发布</Link>
            </div>
          </Card>
          </div>
        </div>
      </div>
    </div>
  );
}
