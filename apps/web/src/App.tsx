import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { AuthProvider, useAuth } from "./lib/auth";
import { ToastProvider } from "./components/ui";
import { AppShell } from "./components/AppShell";
import { LoginPage } from "./pages/LoginPage";
import { OverviewPage } from "./pages/OverviewPage";
import { AppBotPage } from "./pages/AppBotPage";
import { AgentsPage } from "./pages/AgentsPage";
import { AgentStudioPage } from "./pages/AgentStudioPage";
import { ReleasesPage } from "./pages/ReleasesPage";
import { McpPage, McpDetailPage, PluginsPage, SkillsPage } from "./pages/PluginsPages";
import { ApprovalsPage, ConversationDetailPage, ConversationsPage, RunDetailPage, RunsPage } from "./pages/RunsPages";
import { AuditPage, DlqPage, RuntimePage } from "./pages/OpsPages";
import { ModelsPage, SecurityPage } from "./pages/AdminPages";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failureCount, error) => {
        const status = typeof error === "object" && error && "status" in error ? Number(error.status) : 0;
        if (status >= 400 && status < 500) return false;
        return failureCount < 1;
      },
      refetchOnWindowFocus: true,
    },
  },
});

function ProtectedRoute() {
  const auth = useAuth();
  const location = useLocation();
  if (auth.loading) {
    return <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", color: "var(--muted)" }}>正在加载会话…</div>;
  }
  if (!auth.user) return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  return <Outlet />;
}

function RequirePermission({ permission, children }: { permission: string; children: ReactNode }) {
  const auth = useAuth();
  if (!auth.can(permission)) {
    return (
      <div className="empty-state" style={{ minHeight: 380 }}>
        <div className="empty-icon">403</div>
        <h3>没有访问权限</h3>
        <p>当前角色「{auth.roleLabel}」缺少权限 <code>{permission}</code>。请联系平台管理员调整角色。</p>
      </div>
    );
  }
  return <>{children}</>;
}

function NotFoundPage() {
  return (
    <div className="empty-state" style={{ minHeight: 400 }}>
      <div className="empty-icon">404</div>
      <h3>页面不存在</h3>
      <p>请检查地址，或回到总览。</p>
      <a href="/" className="btn btn-primary btn-md">返回总览</a>
    </div>
  );
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthProvider>
          <ToastProvider>
            <Routes>
              <Route path="/login" element={<LoginPage />} />
              <Route element={<ProtectedRoute />}>
                <Route element={<AppShell />}>
                  <Route index element={<OverviewPage />} />
                  <Route path="/app" element={<RequirePermission permission="app:read"><AppBotPage /></RequirePermission>} />
                  <Route path="/agents" element={<RequirePermission permission="agent:read"><AgentsPage /></RequirePermission>} />
                  <Route path="/agents/:agentId" element={<RequirePermission permission="agent:read"><AgentStudioPage /></RequirePermission>} />
                  <Route path="/releases" element={<RequirePermission permission="release:read"><ReleasesPage /></RequirePermission>} />
                  <Route path="/plugins/mcp" element={<RequirePermission permission="plugin:read"><McpPage /></RequirePermission>} />
                  <Route path="/plugins/mcp/:id" element={<RequirePermission permission="plugin:read"><McpDetailPage /></RequirePermission>} />
                  <Route path="/plugins/skills" element={<RequirePermission permission="plugin:read"><SkillsPage /></RequirePermission>} />
                  <Route path="/plugins/plugins" element={<RequirePermission permission="plugin:read"><PluginsPage /></RequirePermission>} />
                  <Route path="/conversations" element={<RequirePermission permission="run:read"><ConversationsPage /></RequirePermission>} />
                  <Route path="/conversations/:id" element={<RequirePermission permission="run:read"><ConversationDetailPage /></RequirePermission>} />
                  <Route path="/runs" element={<RequirePermission permission="run:read"><RunsPage /></RequirePermission>} />
                  <Route path="/runs/:runId" element={<RequirePermission permission="run:read"><RunDetailPage /></RequirePermission>} />
                  <Route path="/approvals" element={<RequirePermission permission="approval:read"><ApprovalsPage /></RequirePermission>} />
                  <Route path="/runtime" element={<RequirePermission permission="ops:read"><RuntimePage /></RequirePermission>} />
                  <Route path="/ops/dlq" element={<RequirePermission permission="ops:read"><DlqPage /></RequirePermission>} />
                  <Route path="/audit" element={<RequirePermission permission="audit:read"><AuditPage /></RequirePermission>} />
                  <Route path="/models" element={<RequirePermission permission="model:read"><ModelsPage /></RequirePermission>} />
                  <Route path="/security" element={<RequirePermission permission="security:manage"><SecurityPage /></RequirePermission>} />
                  <Route path="*" element={<NotFoundPage />} />
                </Route>
              </Route>
            </Routes>
          </ToastProvider>
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  );
}
