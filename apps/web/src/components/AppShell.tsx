import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  Bot,
  ClipboardCheck,
  Cpu,
  GitBranch,
  LayoutDashboard,
  LogOut,
  MessageSquare,
  Package,
  PlayCircle,
  Plug,
  ScrollText,
  Settings2,
  ShieldCheck,
  Blocks,
  type LucideIcon,
} from "lucide-react";
import { useAuth, useDeploymentQuery } from "../lib/auth";
import { api } from "../lib/api";
import type { ApprovalListResponse, RuntimeOverview } from "../lib/types";
import { useToast } from "./ui";

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  permission?: string;
  end?: boolean;
}

const navGroups: Array<{ label: string; items: NavItem[] }> = [
  {
    label: "运行态势",
    items: [
      { to: "/", label: "总览", icon: LayoutDashboard, permission: "deployment:read", end: true },
    ],
  },
  {
    label: "配置",
    items: [
      { to: "/app", label: "应用与 Bot", icon: Settings2, permission: "app:read" },
      { to: "/agents", label: "Agent Studio", icon: Bot, permission: "agent:read" },
      { to: "/releases", label: "配置发布", icon: GitBranch, permission: "release:read" },
      { to: "/plugins/mcp", label: "MCP 服务", icon: Plug, permission: "plugin:read" },
      { to: "/plugins/skills", label: "Skill 包", icon: Package, permission: "plugin:read" },
      { to: "/plugins/plugins", label: "Pi 插件", icon: Blocks, permission: "plugin:read" },
    ],
  },
  {
    label: "运行",
    items: [
      { to: "/conversations", label: "会话", icon: MessageSquare, permission: "run:read" },
      { to: "/runs", label: "运行记录", icon: PlayCircle, permission: "run:read" },
      { to: "/approvals", label: "审批中心", icon: ClipboardCheck, permission: "approval:read" },
      { to: "/runtime", label: "运行状态与负载", icon: Activity, permission: "ops:read" },
    ],
  },
  {
    label: "运营与治理",
    items: [
      { to: "/ops/dlq", label: "DLQ / 重放", icon: AlertTriangle, permission: "ops:read" },
      { to: "/audit", label: "审计中心", icon: ScrollText, permission: "audit:read" },
      { to: "/models", label: "模型与配额", icon: Cpu, permission: "model:read" },
      { to: "/security", label: "安全与权限", icon: ShieldCheck, permission: "security:manage" },
    ],
  },
];

export function AppShell() {
  const auth = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const deployment = useDeploymentQuery(auth.can("deployment:read"));
  const overview = useQuery({
    queryKey: ["runtime-overview-mini"],
    queryFn: () => api<RuntimeOverview>("/api/v1/runtime/overview"),
    enabled: auth.can("ops:read"),
    refetchInterval: 20000,
  });
  const approvals = useQuery({
    queryKey: ["pending-approvals-count"],
    queryFn: () => api<ApprovalListResponse>("/api/v1/approvals?status=PENDING"),
    enabled: auth.can("approval:read"),
    refetchInterval: 15000,
  });

  const activeRelease = deployment.data?.active_release;
  const canary = deployment.data?.canary_release;
  const pendingCount = approvals.data?.items.length ?? 0;
  const degraded = overview.data?.services.filter((service) => service.status !== "healthy").length ?? 0;

  const handleLogout = async () => {
    try {
      await auth.logout();
      navigate("/login", { replace: true });
    } catch (error) {
      toast.push(error instanceof Error ? error.message : "退出失败", "error");
    }
  };

  const pageTitle = (() => {
    if (location.pathname === "/") return "总览";
    const item = navGroups.flatMap((group) => group.items).find((nav) => nav.to !== "/" && location.pathname.startsWith(nav.to));
    return item?.label ?? "WPS Agent Console";
  })();

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-brand">
          <div className="brand-mark">W</div>
          <div>
            <div className="brand-name">WPS Agent</div>
            <div className="brand-sub">企业协作服务平台</div>
          </div>
        </div>
        {navGroups.map((group) => {
          const visibleItems = group.items.filter((item) => !item.permission || auth.can(item.permission));
          if (!visibleItems.length) return null;
          return (
            <div className="nav-group" key={group.label}>
              <div className="nav-label">{group.label}</div>
              {visibleItems.map((item) => {
                const Icon = item.icon;
                const showApprovalCount = item.to === "/approvals" && pendingCount > 0;
                return (
                  <NavLink key={item.to} to={item.to} end={item.end} className={({ isActive }) => `nav-item ${isActive ? "active" : ""}`}>
                    <Icon size={15} />
                    <span>{item.label}</span>
                    {showApprovalCount ? <span className="nav-count">{pendingCount}</span> : null}
                  </NavLink>
                );
              })}
            </div>
          );
        })}
        <div className="sidebar-footer">
          <div>单部署实例 · 单应用/Bot</div>
          <div style={{ marginTop: 4 }}>v0.1 · local demo runtime</div>
        </div>
      </aside>

      <div className="main-shell">
        <header className="topbar">
          <div className="topbar-left">
            <div className="topbar-chip" title="当前部署标识">
              <span className="dot" />
              <b>{deployment.data?.app?.app_id ?? "app_demo_wps"}</b>
              <span className="muted">/</span>
              <span>{deployment.data?.bot?.bot_id ?? "bot_demo_assistant"}</span>
            </div>
            <div className="topbar-chip" title="当前激活的配置发布">
              Active <b>{activeRelease ? `r${activeRelease.release_no}` : "—"}</b>
            </div>
            {canary ? (
              <div className="topbar-chip" title="灰度发布">
                Canary <b>{`r${canary.release_no}`}</b> · {deployment.data?.state.canary_percent}%
              </div>
            ) : null}
            {auth.can("ops:read") ? (
              <NavLink to="/runtime" className="topbar-chip" title="服务健康">
                <span className="dot" style={{ background: degraded > 0 ? "var(--warning)" : "var(--success)" }} />
                {degraded > 0 ? `${degraded} 项需关注` : "服务正常"}
              </NavLink>
            ) : null}
          </div>
          <div className="topbar-spacer" />
          <div className="topbar-user">
            <div className="avatar">{auth.user?.name.slice(0, 1) ?? "U"}</div>
            <div>
              <div style={{ fontWeight: 650, color: "var(--ink)" }}>{auth.user?.name}</div>
              <div className="muted" style={{ fontSize: 11 }}>{auth.roleLabel} · {pageTitle}</div>
            </div>
            <button className="icon-btn" onClick={() => void handleLogout()} title="退出登录" aria-label="退出登录">
              <LogOut size={16} />
            </button>
          </div>
        </header>
        <main className="content">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
