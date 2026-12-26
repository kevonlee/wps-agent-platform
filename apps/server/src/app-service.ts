import { all, get, json, newId, now, parseJson, run, transaction } from "./db.js";
import { apiError } from "./http.js";
import { fingerprintSecret } from "./security.js";
import { deleteSecret, getSecretSync, setSecret, vaultHealth } from "./vault.js";
import { fetchCliAppProfile, type WpsAppProfile, type WpsCliAuth } from "./mcp-cli.js";

type Row = Record<string, unknown>;

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function textArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  const parsed = parseJson<unknown>(value, []);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

function objectOf(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return parseJson<Record<string, unknown>>(value, {});
}

export interface AppInput {
  app_id?: string;
  name?: string;
  callback_url?: string;
  scopes?: string[];
  status?: string;
  app_secret?: string;
  encrypt_key?: string;
  default_agent_id?: string;
  visibility?: string;
  bot_config?: Record<string, unknown>;
}

export function appView(row: Row): Row {
  const secretRef = str(row.secret_ref);
  const encryptKeyRef = str(row.encrypt_key_ref);
  return {
    id: row.id,
    app_id: row.app_id,
    name: row.name,
    callback_url: row.callback_url,
    secret_ref: secretRef,
    encrypt_key_ref: encryptKeyRef,
    scopes: textArray(row.scopes),
    status: str(row.status, "ACTIVE"),
    etag: num(row.etag, 1),
    created_at: str(row.created_at, str(row.updated_at)),
    updated_at: row.updated_at,
    secret_configured: Boolean(getSecretSync(secretRef)),
    encrypt_key_configured: Boolean(getSecretSync(encryptKeyRef)),
    secret_fingerprint: row.secret_fingerprint ?? null,
    encrypt_key_fingerprint: row.encrypt_key_fingerprint ?? null,
    bot: row.bot_ref
      ? {
          id: row.bot_ref,
          bot_id: row.bot_wps_id,
          default_agent_id: row.default_agent_id,
          default_agent_name: row.default_agent_name ?? null,
          visibility: str(row.bot_visibility, "all"),
          config: objectOf(row.bot_config),
          config_version: num(row.bot_config_version, 1),
          status: str(row.bot_status, "ACTIVE"),
        }
      : null,
  };
}

export function botView(row: Row): Row {
  return {
    id: row.id,
    app_ref: row.app_ref,
    app_id: row.app_id ?? null,
    app_name: row.app_name ?? null,
    bot_id: row.bot_id,
    name: row.name,
    visibility: str(row.visibility, "all"),
    default_agent_id: row.default_agent_id,
    default_agent_name: row.default_agent_name ?? null,
    config: objectOf(row.config),
    config_version: num(row.config_version, 1),
    status: str(row.status, "ACTIVE"),
    etag: num(row.etag, 1),
    created_at: str(row.created_at, str(row.updated_at)),
    updated_at: row.updated_at,
  };
}

const APP_SELECT = `
  SELECT a.*,
         b.id AS bot_ref,
         b.bot_id AS bot_wps_id,
         b.default_agent_id,
         b.visibility AS bot_visibility,
         b.config AS bot_config,
         b.config_version AS bot_config_version,
         b.status AS bot_status,
         ag.name AS default_agent_name,
         s.fingerprint AS secret_fingerprint,
         es.fingerprint AS encrypt_key_fingerprint
    FROM apps a
    LEFT JOIN LATERAL (
      SELECT *
        FROM bots
       WHERE app_ref = a.id
       ORDER BY created_at ASC, id ASC
       LIMIT 1
    ) b ON true
    LEFT JOIN agents ag ON ag.id = b.default_agent_id
    LEFT JOIN secrets s ON s.name = a.secret_ref
    LEFT JOIN secrets es ON es.name = a.encrypt_key_ref
`;

const BOT_SELECT = `
  SELECT b.*, a.app_id AS app_id, a.name AS app_name, ag.name AS default_agent_name
    FROM bots b
    LEFT JOIN apps a ON a.id = b.app_ref
    LEFT JOIN agents ag ON ag.id = b.default_agent_id
`;

export async function listApps(): Promise<Row[]> {
  return (await all<Row>(`${APP_SELECT} ORDER BY a.created_at ASC, a.id ASC`)).map(appView);
}

export async function getAppRow(idOrWpsId: string): Promise<Row | undefined> {
  if (!idOrWpsId) return undefined;
  return get<Row>(`${APP_SELECT} WHERE a.id = ? OR a.app_id = ? LIMIT 1`, idOrWpsId, idOrWpsId);
}

export async function requireAppRow(idOrWpsId: string): Promise<Row> {
  const row = await getAppRow(idOrWpsId);
  if (!row) throw apiError(404, "APP_NOT_FOUND", "应用配置不存在");
  return row;
}

export async function getAppByWpsId(wpsAppId: string): Promise<Row | undefined> {
  if (!wpsAppId) return undefined;
  return get<Row>(`${APP_SELECT} WHERE a.app_id = ? LIMIT 1`, wpsAppId);
}

export async function getPrimaryApp(requireActive = false): Promise<Row | undefined> {
  if (requireActive) {
    return get<Row>(`${APP_SELECT} WHERE a.status = 'ACTIVE' ORDER BY a.created_at ASC, a.id ASC LIMIT 1`);
  }
  return get<Row>(`${APP_SELECT} ORDER BY CASE WHEN a.status = 'ACTIVE' THEN 0 ELSE 1 END, a.created_at ASC, a.id ASC LIMIT 1`);
}

export async function listActiveApps(): Promise<Row[]> {
  return all<Row>(`${APP_SELECT} WHERE a.status = 'ACTIVE' ORDER BY a.created_at ASC, a.id ASC`);
}

export async function getBotRow(idOrWpsId: string): Promise<Row | undefined> {
  if (!idOrWpsId) return undefined;
  return get<Row>(`${BOT_SELECT} WHERE b.id = ? OR b.bot_id = ? LIMIT 1`, idOrWpsId, idOrWpsId);
}

export async function getPrimaryBot(requireActive = false): Promise<Row | undefined> {
  if (requireActive) {
    return get<Row>(`${BOT_SELECT} WHERE b.status = 'ACTIVE' ORDER BY b.created_at ASC, b.id ASC LIMIT 1`);
  }
  return get<Row>(`${BOT_SELECT} ORDER BY CASE WHEN b.status = 'ACTIVE' THEN 0 ELSE 1 END, b.created_at ASC, b.id ASC LIMIT 1`);
}

export async function getDefaultBotForApp(appRef: string): Promise<Row | undefined> {
  return get<Row>(`${BOT_SELECT} WHERE b.app_ref = ? AND b.status = 'ACTIVE' ORDER BY b.created_at ASC, b.id ASC LIMIT 1`, appRef);
}

export async function resolveBotForApp(appRow: Row): Promise<Row | undefined> {
  return getDefaultBotForApp(str(appRow.id));
}

async function storeAppSecret(ref: string, purpose: string, value: string): Promise<void> {
  await setSecret(ref, value);
  const fingerprint = fingerprintSecret(value);
  await run(
    `INSERT INTO secrets (name, purpose, fingerprint, status, updated_at)
     VALUES (?, ?, ?, 'ACTIVE', ?)
     ON CONFLICT (name) DO UPDATE SET purpose = EXCLUDED.purpose, fingerprint = EXCLUDED.fingerprint, status = 'ACTIVE', updated_at = EXCLUDED.updated_at`,
    ref, purpose, fingerprint, now(),
  );
}

function assertSecretValue(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length < 6) throw apiError(422, "INVALID_SECRET", `${field} 长度至少 6 位`);
  return trimmed;
}

async function resolveAgentId(inputAgentId?: string): Promise<string | undefined> {
  const candidate = (inputAgentId ?? "").trim();
  if (candidate) {
    const agent = await get<Row>("SELECT id FROM agents WHERE id = ?", candidate);
    if (!agent) throw apiError(404, "AGENT_NOT_FOUND", "默认 Agent 不存在");
    return candidate;
  }
  const first = await get<Row>("SELECT id FROM agents ORDER BY created_at ASC, id ASC LIMIT 1");
  return first ? str(first.id) : undefined;
}

async function ensureAppBot(appRow: Row, input: { agentId?: string; config?: Record<string, unknown> } = {}): Promise<Row | undefined> {
  const appRef = str(appRow.id);
  const existing = await get<Row>("SELECT * FROM bots WHERE app_ref = ? LIMIT 1", appRef);
  if (existing) return existing;
  const agentId = await resolveAgentId(input.agentId);
  if (!agentId) return undefined;
  const id = newId("bot");
  const appId = str(appRow.app_id);
  const conflict = await get<Row>("SELECT id FROM bots WHERE bot_id = ?", appId);
  const botWpsId = conflict ? `${appId}_${id}` : appId;
  const createdAt = now();
  await run(
    `INSERT INTO bots (id, app_ref, bot_id, name, visibility, default_agent_id, config, config_version, status, etag, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'all', ?, ?, 1, ?, 1, ?, ?)`,
    id, appRef, botWpsId, str(appRow.name), agentId, json(input.config ?? {}),
    str(appRow.status, "ACTIVE"), createdAt, createdAt,
  );
  return get<Row>("SELECT * FROM bots WHERE id = ?", id);
}

export async function createApp(input: AppInput): Promise<Row> {
  const appId = (input.app_id ?? "").trim();
  const name = (input.name ?? "").trim();
  if (!appId) throw apiError(422, "APP_ID_REQUIRED", "缺少 app_id");
  if (!name) throw apiError(422, "APP_NAME_REQUIRED", "缺少应用名称");
  const appSecret = assertSecretValue(input.app_secret, "App Secret");
  if (!appSecret) throw apiError(422, "APP_SECRET_REQUIRED", "创建应用必须填写 App Secret");
  const encryptKey = assertSecretValue(input.encrypt_key, "Encrypt Key");
  const agentId = input.default_agent_id !== undefined ? await resolveAgentId(input.default_agent_id) : undefined;
  const existing = await get<Row>("SELECT id FROM apps WHERE app_id = ?", appId);
  if (existing) throw apiError(409, "APP_EXISTS", "该 WPS App ID 已存在", { app_id: appId });
  const id = newId("app");
  const secretRef = `wps_app_secret_${id}`;
  const encryptKeyRef = `wps_encrypt_key_${id}`;
  const createdAt = now();
  const scopes = Array.isArray(input.scopes) ? input.scopes : [];
  const status = input.status === "DISABLED" ? "DISABLED" : "ACTIVE";
  await transaction(async () => {
    await run(
      `INSERT INTO apps (id, app_id, name, callback_url, secret_ref, encrypt_key_ref, scopes, status, etag, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      id, appId, name, input.callback_url ?? "", secretRef, encryptKeyRef, json(scopes), status, createdAt, createdAt,
    );
    await ensureAppBot(
      { id, app_id: appId, name, status },
      { agentId, config: input.bot_config },
    );
  });
  await storeAppSecret(secretRef, `WPS 应用 ${appId} App Secret（Vault 引用）`, appSecret);
  if (encryptKey) await storeAppSecret(encryptKeyRef, `WPS 应用 ${appId} Encrypt Key（Vault 引用）`, encryptKey);
  try {
    await syncAppProfile(id);
  } catch {
    // WPS 暂时不可达时保留创建表单填写的名称，后续测试连接会继续同步。
  }
  return appView(await requireAppRow(id));
}

export async function updateApp(idOrWpsId: string, input: AppInput): Promise<Row> {
  const current = await requireAppRow(idOrWpsId);
  const id = str(current.id);
  const name = input.name !== undefined ? input.name.trim() : str(current.name);
  if (!name) throw apiError(422, "APP_NAME_REQUIRED", "缺少应用名称");
  const callbackUrl = input.callback_url !== undefined ? input.callback_url.trim() : str(current.callback_url);
  const scopes = input.scopes !== undefined ? input.scopes : textArray(current.scopes);
  const status = input.status === "DISABLED" ? "DISABLED" : input.status === "ACTIVE" ? "ACTIVE" : str(current.status, "ACTIVE");
  const agentIdInput = input.default_agent_id !== undefined ? await resolveAgentId(input.default_agent_id) : undefined;
  const nextEtag = num(current.etag, 1) + 1;
  await run(
    "UPDATE apps SET name = ?, callback_url = ?, scopes = ?, status = ?, etag = ?, updated_at = ? WHERE id = ?",
    name, callbackUrl, json(scopes), status, nextEtag, now(), id,
  );
  await ensureAppBot({ ...current, name, status }, { agentId: agentIdInput });
  const bot = await get<Row>("SELECT * FROM bots WHERE app_ref = ? LIMIT 1", id);
  if (bot) {
    const botConfigChanged = input.default_agent_id !== undefined || input.visibility !== undefined || input.bot_config !== undefined;
    const agentId = agentIdInput ?? str(bot.default_agent_id);
    const visibility = input.visibility !== undefined ? input.visibility.trim() || "all" : str(bot.visibility, "all");
    const config = input.bot_config !== undefined ? input.bot_config : objectOf(bot.config);
    if (botConfigChanged) {
      await run(
        `UPDATE bots
            SET name = ?, visibility = ?, default_agent_id = ?, config = ?,
                config_version = config_version + 1, status = ?, etag = etag + 1, updated_at = ?
          WHERE id = ?`,
        name, visibility, agentId, json(config), status, now(), str(bot.id),
      );
    } else {
      await run("UPDATE bots SET name = ?, status = ?, updated_at = ? WHERE id = ?", name, status, now(), str(bot.id));
    }
  }
  const appSecret = assertSecretValue(input.app_secret, "App Secret");
  if (appSecret) await storeAppSecret(str(current.secret_ref), `WPS 应用 ${str(current.app_id)} App Secret（Vault 引用）`, appSecret);
  const encryptKey = assertSecretValue(input.encrypt_key, "Encrypt Key");
  if (encryptKey) await storeAppSecret(str(current.encrypt_key_ref), `WPS 应用 ${str(current.app_id)} Encrypt Key（Vault 引用）`, encryptKey);
  if (appSecret) {
    try {
      await syncAppProfile(id);
    } catch {
      // 密钥轮换后的自动同步失败不阻塞保存；测试连接会再次尝试。
    }
  }
  return appView(await requireAppRow(id));
}

export async function deleteApp(idOrWpsId: string): Promise<void> {
  const current = await requireAppRow(idOrWpsId);
  const id = str(current.id);
  const conversationCount = num((await get<{ count: number }>("SELECT COUNT(*) AS count FROM conversations WHERE app_id = ?", str(current.app_id)))?.count);
  if (conversationCount > 0) throw apiError(409, "APP_HAS_CONVERSATIONS", "该应用已有历史会话，请改为停用而不是删除", { conversation_count: conversationCount });
  await transaction(async () => {
    const bots = await all<{ id: string }>("SELECT id FROM bots WHERE app_ref = ?", id);
    for (const bot of bots) {
      await run("DELETE FROM bot_deployment_state WHERE bot_ref = ?", bot.id);
    }
    await run("DELETE FROM bots WHERE app_ref = ?", id);
    await run("DELETE FROM apps WHERE id = ?", id);
    await run("DELETE FROM secrets WHERE name IN (?, ?)", str(current.secret_ref), str(current.encrypt_key_ref));
  });
  await Promise.allSettled([deleteSecret(str(current.secret_ref)), deleteSecret(str(current.encrypt_key_ref))]);
}

async function applyRemoteAppProfile(appRef: string, profile: WpsAppProfile): Promise<boolean> {
  const current = await get<Row>("SELECT * FROM apps WHERE id = ?", appRef);
  if (!current) return false;
  const remoteName = profile.name.trim();
  if (!remoteName || remoteName === str(current.name)) return false;
  const nextEtag = num(current.etag, 1) + 1;
  await run("UPDATE apps SET name = ?, etag = ?, updated_at = ? WHERE id = ?", remoteName, nextEtag, now(), appRef);
  await run("UPDATE bots SET name = ?, updated_at = ? WHERE app_ref = ?", remoteName, now(), appRef);
  return true;
}

export async function syncAppProfile(idOrWpsId: string): Promise<{ app: Row; profile: WpsAppProfile; name_synced: boolean }> {
  const appRow = await requireAppRow(idOrWpsId);
  const appRef = str(appRow.id);
  const profile = await fetchCliAppProfile({
    appRef,
    appId: str(appRow.app_id),
    appSecret: getSecretSync(str(appRow.secret_ref)),
  });
  const nameSynced = await applyRemoteAppProfile(appRef, profile);
  return { app: appView(await requireAppRow(appRef)), profile, name_synced: nameSynced };
}

export async function syncAllAppProfiles(): Promise<void> {
  const rows = await all<{ id: string }>("SELECT id FROM apps ORDER BY created_at ASC, id ASC");
  if (!rows.length) return;
  const results = await Promise.allSettled(rows.map((row) => syncAppProfile(row.id)));
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      console.warn(`[app-sync] ${rows[index]?.id ?? "app"} WPS 应用信息同步失败：${reason}`);
    } else if (result.value.name_synced) {
      console.log(`[app-sync] ${str(result.value.app.app_id, str(rows[index]?.id))} 应用名称已同步为 ${result.value.profile.name}`);
    }
  });
}

export async function testAppConnection(
  appRow: Row,
  options: { syncName?: boolean } = {},
): Promise<{
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; message: string }>;
  checked_at: string;
  note: string;
  profile: { name: string; description: string; company_id: string } | null;
  name_synced: boolean;
  synced_name: string | null;
}> {
  const appRef = str(appRow.id);
  const secretRef = str(appRow.secret_ref);
  const encryptRef = str(appRow.encrypt_key_ref);
  const secret = await get<Row>("SELECT * FROM secrets WHERE name = ?", secretRef);
  const encryptSecret = await get<Row>("SELECT * FROM secrets WHERE name = ?", encryptRef);
  const scopes = textArray(appRow.scopes);
  const vault = await vaultHealth();
  const botCount = num((await get<{ count: number }>("SELECT COUNT(*) AS count FROM bots WHERE app_ref = ? AND status = 'ACTIVE'", appRef))?.count);
  const hasSecret = Boolean(getSecretSync(secretRef));
  const hasEncrypt = Boolean(getSecretSync(encryptRef));
  const checks = [
    { name: "callback_url", ok: Boolean(appRow.callback_url), message: `回调地址：${str(appRow.callback_url) || "未配置"}` },
    { name: "app_secret", ok: Boolean(secret && secret.status === "ACTIVE" && hasSecret), message: !hasSecret ? "App Secret 未配置" : secret ? `密钥引用有效（${str(secret.fingerprint)}）` : "密钥引用不存在" },
    { name: "encrypt_key", ok: Boolean(encryptSecret && encryptSecret.status === "ACTIVE" && hasEncrypt), message: !hasEncrypt ? "Encrypt Key 未配置" : encryptSecret ? `加密密钥引用有效（${str(encryptSecret.fingerprint)}）` : "加密密钥引用不存在" },
    { name: "vault", ok: vault.ok, message: `Vault ${vault.ok ? "可用" : "不可用"}：${vault.detail}` },
    { name: "scopes", ok: scopes.length > 0, message: `已配置 ${scopes.length} 个 scope` },
    { name: "bots", ok: botCount > 0, message: botCount > 0 ? `已启用 ${botCount} 个 Bot` : "尚未启用任何 Bot" },
  ];
  let profile: WpsAppProfile | null = null;
  let profileError = "";
  try {
    profile = await fetchCliAppProfile({
      appRef,
      appId: str(appRow.app_id),
      appSecret: getSecretSync(secretRef),
    });
  } catch (error) {
    profileError = error instanceof Error ? error.message : String(error);
  }
  if (profile) {
    checks.push({ name: "wps_profile", ok: true, message: `WPS 应用名称：${profile.name}` });
  } else {
    checks.push({ name: "wps_profile", ok: false, message: `WPS 应用信息获取失败：${profileError || "未知错误"}` });
  }
  let nameSynced = false;
  if (profile && options.syncName) {
    nameSynced = await applyRemoteAppProfile(appRef, profile);
  }
  return {
    ok: checks.every((check) => check.ok),
    checks,
    checked_at: now(),
    note: "已校验应用配置、Vault 密钥引用、WPS 应用信息与 Bot 绑定；真实事件与出站链路由运行日志验证。",
    profile: profile ? { name: profile.name, description: profile.description, company_id: profile.companyId } : null,
    name_synced: nameSynced,
    synced_name: nameSynced ? profile?.name ?? null : null,
  };
}

export async function resolveBotRefForConversation(appWpsId: string, botWpsId: string): Promise<string | undefined> {
  if (!botWpsId) return undefined;
  if (appWpsId) {
    const scoped = await get<{ id: string }>(
      `SELECT b.id FROM bots b JOIN apps a ON a.id = b.app_ref WHERE a.app_id = ? AND b.bot_id = ? LIMIT 1`,
      appWpsId, botWpsId,
    );
    if (scoped) return str(scoped.id);
  }
  const bot = await get<{ id: string }>("SELECT id FROM bots WHERE bot_id = ? LIMIT 1", botWpsId);
  return bot ? str(bot.id) : undefined;
}

export async function resolveCliAuthForWpsApp(wpsAppId: string): Promise<WpsCliAuth | undefined> {
  const appRow = await getAppByWpsId(wpsAppId);
  if (!appRow) return undefined;
  return {
    appRef: str(appRow.id),
    appId: str(appRow.app_id),
    appSecret: getSecretSync(str(appRow.secret_ref)),
  };
}
