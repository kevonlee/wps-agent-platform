import { useEffect, useState, type FormEvent } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { ArrowRight, LockKeyhole, ShieldCheck } from "lucide-react";
import { useAuth } from "../lib/auth";
import { getErrorMessage } from "../lib/api";
import { Button, Field, Input } from "../components/ui";

const demoAccounts = [
  { email: "admin@wps.local", label: "平台管理员" },
  { email: "appadmin@wps.local", label: "应用管理员" },
  { email: "dev@wps.local", label: "Agent 开发者" },
  { email: "ops@wps.local", label: "运营人员" },
  { email: "auditor@wps.local", label: "审计员" },
];

export function LoginPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [email, setEmail] = useState("admin@wps.local");
  const [password, setPassword] = useState("Admin@123");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setError("");
  }, [email, password]);

  if (auth.user) {
    const state = location.state as { from?: string } | null;
    return <Navigate to={state?.from ?? "/"} replace />;
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setLoading(true);
    setError("");
    try {
      await auth.login(email, password);
      const state = location.state as { from?: string } | null;
      navigate(state?.from ?? "/", { replace: true });
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="login-page">
      <section className="login-brand">
        <div className="brand-lockup">
          <span className="brand-mark">W</span>
          <span>WPS 365 Agent Platform</span>
        </div>
        <div>
          <h1>把企业协作能力交给可信的 Agent。</h1>
          <p>
            单部署实例、单应用 Bot 的一体化 Agent 服务平台。通过 WPS 机器人接收用户请求，以 Pi Agent Core 驱动工具调用，
            配合配置发布、审批、MCP/Skill 热插拔与运行状态可视化，把每次执行变成可审计、可回滚的受控流程。
          </p>
          <div className="login-points">
            <span className="login-point">WPS 应用机器人入口</span>
            <span className="login-point">Pi Agent Core 运行时</span>
            <span className="login-point">配置发布 / 灰度 / 回滚</span>
            <span className="login-point">MCP / Skill 热插拔</span>
            <span className="login-point">审批与全链路审计</span>
            <span className="login-point">运行负载可视化</span>
          </div>
        </div>
        <div style={{ color: "#94a3b8", fontSize: 12 }}>
          <ShieldCheck size={14} style={{ verticalAlign: "middle", marginRight: 6 }} />
          单部署实例 · 不做多租户 · 写操作默认审批
        </div>
      </section>

      <section className="login-panel">
        <form className="login-card" onSubmit={submit}>
          <h2>登录管理台</h2>
          <p className="sub">本地演示模式（LOCAL AUTH）；生产环境接入企业 OIDC / SSO。</p>
          <Field label="邮箱" required>
            <Input type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="username" placeholder="name@wps.local" />
          </Field>
          <Field label="密码" required hint="所有演示账号的默认密码：Admin@123">
            <Input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" placeholder="输入密码" />
          </Field>
          {error ? <div className="inline-error">{error}</div> : null}
          <Button type="submit" variant="primary" size="lg" loading={loading} style={{ width: "100%", marginTop: 6 }}>
            进入控制台 <ArrowRight size={15} />
          </Button>
          <div className="demo-accounts">
            <h4><LockKeyhole size={12} style={{ verticalAlign: "middle", marginRight: 4 }} />本地演示账号（点击切换）</h4>
            <div className="demo-account-list">
              {demoAccounts.map((account) => (
                <div className="demo-account" key={account.email}>
                  <span><b>{account.label}</b> · {account.email}</span>
                  <button type="button" onClick={() => { setEmail(account.email); setPassword("Admin@123"); }}>使用</button>
                </div>
              ))}
            </div>
          </div>
        </form>
      </section>
    </div>
  );
}
