import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { BrowserWindow, app, ipcMain, nativeTheme, shell } from "electron";

import {
  decryptTokens,
  encryptTokens,
  fetchGitHubUser,
  findClientId,
  loginWithGitHub,
  refreshAccessToken,
} from "./github-auth";
import { isModernSecret } from "./secret";
import { currentLocale, mainT } from "./i18n";

import type { EncryptedTokens, GitHubTokens } from "./github-auth";
import type { AppSettings, AuthState, GitHubUser, PhaseModelRef, ThemeMode } from "@vela/shared";
import { DEFAULT_SHORTCUTS, DEFAULT_CODE_THEME, DEFAULT_UPDATE_FEED_URL, DEFAULT_LOCALE, DEFAULT_THEME, DEFAULT_THEME_IMAGE, DEFAULT_ACCENT_COLOR, isAdaptiveTheme, isDarkPreset, normalizeAccentColor, normalizeThemeImage, normalizeThemeSelection, DEFAULT_THEME_STYLE, normalizeThemeStyle, normalizeCustomThemes } from "@vela/shared";
import { setCurrentUserId } from "./workspace-db";
import { deleteThemeImages } from "./theme-image";
import { syncGlobalShortcuts } from "./global-shortcuts";
import { settingsWriteQueue, writeSettingsJson } from "./settings-storage";

const settingsFile = () => join(app.getPath("userData"), "settings.json");
/**
 * 登录态按运行形态分文件：dev（Electron）与打包版（Zen）的 safeStorage 钥匙串密钥不同，
 * 共用一个 auth.json 时，一边启动解不开另一边加密的凭据就会清空登录态（反复掉登录的根因）。
 */
const authFile = () =>
  join(app.getPath("userData"), app.isPackaged ? "auth.json" : "auth.dev.json");

/** 登录态有效期：自登录起 3 个月，到期需重新登录 */
const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** 访问令牌到期前提前续期的时间窗 */
const REFRESH_AHEAD_MS = 24 * 60 * 60 * 1000;

const defaultSettings: AppSettings = {
  shortcuts: DEFAULT_SHORTCUTS.map((item) => ({ ...item })),
  updateFeedUrl: DEFAULT_UPDATE_FEED_URL,
  codeTheme: DEFAULT_CODE_THEME,
  theme: DEFAULT_THEME,
  themeStyle: DEFAULT_THEME_STYLE,
  customThemes: [],
  accentColor: DEFAULT_ACCENT_COLOR,
  themeImage: { ...DEFAULT_THEME_IMAGE },
  locale: DEFAULT_LOCALE,
  displayAccount: "auto",
  planModel: null,
  actModel: null,
};

/** 阶段模型形状校验：providerId/modelId 均为非空字符串才保留，否则视为未指定 */
function normalizePhaseModel(value: unknown): PhaseModelRef | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const { providerId, modelId } = value as Partial<PhaseModelRef>;
  if (
    typeof providerId !== "string" ||
    !providerId.trim() ||
    typeof modelId !== "string" ||
    !modelId.trim()
  ) {
    return null;
  }
  return { providerId, modelId };
}

interface StoredAuth {
  loggedIn: boolean;
  user: GitHubUser | null;
  tokens?: EncryptedTokens | null;
  /** 本次登录时间戳（3 个月会话窗口起点） */
  loginAt?: number;
}

let cachedSettings: AppSettings | null = null;
const saveSettings = settingsWriteQueue();
let cachedAuth: StoredAuth | null = null;
let loginInFlight: Promise<AuthState> | null = null;

function toPublicAuth(stored: StoredAuth, error: string | null = null): AuthState {
  return {
    loggedIn: stored.loggedIn,
    user: stored.user,
    error,
    loginAt: stored.loginAt ?? null,
    expiresAt: stored.tokens?.expiresAt ?? null,
  };
}

async function ensureDir(dir: string) {
  await mkdir(dir, { recursive: true });
}

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** 原子写入：先写临时文件再 rename，避免进程被杀时留下截断的 JSON（截断 = 静默登出） */
async function writeJson(path: string, value: unknown) {
  await ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  await rename(tmp, path);
}

/** 主题三档同步到 Electron：dark/light 固定，system 跟随操作系统
 *  （nativeTheme.themeSource 会联动渲染层 prefers-color-scheme，system 档由 OS 决定） */
function applyThemeMode(theme: AppSettings["theme"], customThemes: AppSettings["customThemes"] = []) {
  // system 交给操作系统；固定预设按各自基底；自定义主题按它自己的基底与明暗变体
  if (theme === "system") {
    nativeTheme.themeSource = "system";
    return;
  }
  if (theme.startsWith("custom:")) {
    const def = customThemes.find((item) => item.id === theme.slice(7));
    // 带另一套明暗的自定义主题跟随系统，否则按它自己的基底
    nativeTheme.themeSource = def && isAdaptiveTheme(def) ? "system" : def?.base === "light" ? "light" : "dark";
    return;
  }
  nativeTheme.themeSource = isDarkPreset(theme as ThemeMode) ? "dark" : "light";
}

/** 设置里引用的全部图片 id：图片主题 + 每个自定义主题的背景图 */
function referencedImageIds(settings: AppSettings): Set<string> {
  return new Set(
    [
      settings.themeImage.id,
      ...settings.customThemes.map((theme) => theme.background?.id ?? ""),
    ].filter(Boolean),
  );
}

/** 旧设置引用、新设置不再引用的图片：只有这些才允许删 */
function releasedImageIds(prev: AppSettings, next: AppSettings): string[] {
  const keep = referencedImageIds(next);
  return [...referencedImageIds(prev)].filter((id) => !keep.has(id));
}

/**
 * 渲染层主动移除背景：仍被设置引用时拒绝删除。
 * 删除是不可逆操作，不能只凭渲染层传个 id 就执行。
 */
export async function releaseThemeImage(id: string): Promise<{ ok: boolean; error?: string }> {
  const settings = await loadSettings();
  if (referencedImageIds(settings).has(id)) {
    return { ok: false, error: "in-use" };
  }
  await deleteThemeImages([id]);
  return { ok: true };
}

async function loadSettings(): Promise<AppSettings> {
  if (cachedSettings) {
    return cachedSettings;
  }
  const stored = await readJson<Partial<AppSettings> & { iconId?: unknown; customIconPath?: unknown }>(
    settingsFile(),
    {},
  );
  if (cachedSettings) return cachedSettings;
  // 旧配置可能残留已下线的应用图标字段：读入时剥离，下次写盘即消失
  const { iconId: _legacyIconId, customIconPath: _legacyCustomIconPath, ...storedRest } = stored;
  cachedSettings = {
    ...defaultSettings,
    ...storedRest,
    theme: normalizeThemeSelection(storedRest.theme),
    themeStyle: normalizeThemeStyle(storedRest.themeStyle),
    customThemes: normalizeCustomThemes(storedRest.customThemes),
    accentColor: normalizeAccentColor(stored.accentColor),
    themeImage: normalizeThemeImage(stored.themeImage),
    shortcuts: stored.shortcuts?.length
      ? stored.shortcuts
      : defaultSettings.shortcuts.map((item) => ({ ...item })),
    // 手改/旧版配置里的非法阶段模型不进入内存，避免坏值影响解析
    planModel: normalizePhaseModel(stored.planModel),
    actModel: normalizePhaseModel(stored.actModel),
  };
  return cachedSettings;
}

/** 供 updater 等模块读取应用设置（带缓存） */
export async function loadAppSettings(): Promise<AppSettings> {
  return loadSettings();
}

async function loadStoredAuth(): Promise<StoredAuth> {
  if (cachedAuth) {
    return cachedAuth;
  }
  const stored = await readJson<StoredAuth>(authFile(), { loggedIn: false, user: null });
  cachedAuth = {
    loggedIn: stored.loggedIn === true && Boolean(stored.user),
    user: stored.user ?? null,
    tokens: stored.tokens ?? null,
    // 旧版 auth.json 无 loginAt：以本次升级为起点开 3 个月窗口
    loginAt: stored.loginAt ?? (stored.loggedIn === true ? Date.now() : undefined),
  };
  if (cachedAuth.loggedIn && stored.loginAt == null) {
    void writeJson(authFile(), cachedAuth);
  }
  // 会话数据归属随登录态切换（workspace-db 的 user 过滤）
  setCurrentUserId(cachedAuth.loggedIn ? cachedAuth.user?.login ?? null : null);
  // 旧 safeStorage token 就地升级为 aes:v1（更新后不再掉登录/报密钥解密失败）
  if (cachedAuth.tokens) {
    void migrateAuthTokens(cachedAuth);
  }
  return cachedAuth;
}

/** 启动迁移：旧密文解得开就重加密为 aes:v1；解不开保留原样走既有错误提示 */
async function migrateAuthTokens(stored: StoredAuth): Promise<void> {
  const tokens = stored.tokens;
  if (!tokens || isModernSecret(tokens.accessTokenEnc)) {
    return;
  }
  try {
    const plain = await decryptTokens(tokens);
    stored.tokens = await encryptTokens(plain);
    await writeJson(authFile(), stored);
  } catch {
    // 旧密文已不可解密：不阻塞启动
  }
}

/** 3 个月会话窗口是否已过 */
function sessionExpired(stored: StoredAuth): boolean {
  return Boolean(stored.loggedIn && stored.loginAt && Date.now() - stored.loginAt > SESSION_TTL_MS);
}

async function loadAuth(): Promise<AuthState> {
  const stored = await loadStoredAuth();
  if (sessionExpired(stored)) {
    return persistAuth(
      { loggedIn: false, user: null, tokens: null },
      mainT(await currentLocale(), "user.sessionExpired"),
    );
  }
  return toPublicAuth(stored);
}

/** 取可用的访问令牌：会话过期返回 null；令牌临近到期时用 refresh token 续期 */
async function ensureValidTokens(): Promise<string | null> {
  const stored = await loadStoredAuth();
  if (!stored.loggedIn || !stored.tokens) {
    return null;
  }
  if (sessionExpired(stored)) {
    await persistAuth(
      { loggedIn: false, user: null, tokens: null },
      mainT(await currentLocale(), "user.sessionExpired"),
    );
    return null;
  }
  let tokens: GitHubTokens;
  try {
    tokens = await decryptTokens(stored.tokens);
  } catch {
    // 本地密钥失效 / token 损坏：清掉凭据，引导重新登录
    await persistAuth(
      { loggedIn: false, user: null, tokens: null },
      mainT(await currentLocale(), "user.localKeyDecryptFailed"),
    );
    return null;
  }
  const nearExpiry = tokens.expiresAt != null && tokens.expiresAt - Date.now() < REFRESH_AHEAD_MS;
  if (!nearExpiry || !tokens.refreshToken) {
    // 长期令牌（OAuth App）无过期时间，直接使用
    return tokens.accessToken;
  }
  const refreshed = await forceRefreshTokens(stored, tokens.refreshToken);
  return refreshed.tokens?.accessToken ?? tokens.accessToken;
}

/**
 * 强制续期并落库；失败时返回 error 原因，由调用方区分
 * 「refresh token 真失效（应清登录）」与「瞬时故障（应保留登录）」。
 */
async function forceRefreshTokens(
  stored: StoredAuth,
  refreshToken: string,
): Promise<{ tokens: GitHubTokens | null; error: string | null }> {
  const locale = await currentLocale();
  try {
    const clientId = findClientId();
    if (!clientId) {
      return { tokens: null, error: mainT(locale, "user.missingClientId") };
    }
    const refreshed = await refreshAccessToken(clientId, refreshToken);
    const encrypted = await encryptTokens(refreshed);
    await persistAuth({ ...stored, tokens: encrypted });
    return { tokens: refreshed, error: null };
  } catch (error) {
    return {
      tokens: null,
      error: error instanceof Error ? error.message : mainT(locale, "user.refreshTokenFailed"),
    };
  }
}

/** 供配置云同步读取已存 token；未登录/会话过期返回 null。token 不出 main 进程。 */
export async function getStoredAuthTokens(): Promise<string | null> {
  return ensureValidTokens();
}

async function persistAuth(stored: StoredAuth, error: string | null = null): Promise<AuthState> {
  cachedAuth = stored;
  setCurrentUserId(stored.loggedIn ? stored.user?.login ?? null : null);
  await writeJson(authFile(), stored);
  const next = toPublicAuth(stored, error);
  broadcast("auth:changed", next);
  return next;
}

async function performLogin(): Promise<AuthState> {
  try {
    const { user, tokens } = await loginWithGitHub({
      onDeviceCode: (info) => {
        broadcast("auth:device-code", info);
      },
    });
    const encrypted = await encryptTokens(tokens);
    return await persistAuth({ loggedIn: true, user, tokens: encrypted, loginAt: Date.now() });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : mainT(await currentLocale(), "user.githubLoginFailed");
    const current = await loadStoredAuth();
    return toPublicAuth(current, message);
  }
}

async function refreshProfile(): Promise<AuthState> {
  const stored = await loadStoredAuth();
  if (!stored.loggedIn || !stored.tokens) {
    return loadAuth();
  }
  try {
    const accessToken = await ensureValidTokens();
    if (!accessToken) {
      return loadAuth();
    }
    const user = await fetchGitHubUser(accessToken);
    // ensureValidTokens 可能已将新令牌写入磁盘；重新读取，避免旧快照覆盖续期结果。
    const latest = await loadStoredAuth();
    return await persistAuth({ ...latest, user });
  } catch (error) {
    const locale = await currentLocale();
    const raw = error instanceof Error ? error.message : mainT(locale, "user.refreshProfileFailed");
    // 本地密钥失效 / token 损坏：清掉凭据，引导重新登录，避免一直弹 ByteString
    if (/解密|凭据无效|ByteString/i.test(raw)) {
      return await persistAuth({ loggedIn: false, user: null, tokens: null });
    }
    // 令牌过期/吊销（401）：有 refresh token 时续期重试一次
    if (/HTTP 401/.test(raw)) {
      const tokens = await decryptTokens(stored.tokens).catch(() => null);
      if (!tokens?.refreshToken) {
        // 无 refresh token 的长期令牌：401 即凭据失效，清除
        return await persistAuth(
          { loggedIn: false, user: null, tokens: null },
          mainT(locale, "user.authExpired"),
        );
      }
      const refreshed = await forceRefreshTokens(stored, tokens.refreshToken);
      if (refreshed.tokens) {
        try {
          const user = await fetchGitHubUser(refreshed.tokens.accessToken);
          const latest = await loadStoredAuth();
          return await persistAuth({ ...latest, user });
        } catch {
          // 新令牌仍被拒：凭据确实失效，清除
          return await persistAuth(
            { loggedIn: false, user: null, tokens: null },
            mainT(locale, "user.authExpired"),
          );
        }
      }
      if (/invalid_grant|bad_refresh_token|expired/i.test(refreshed.error ?? "")) {
        // GitHub 明确判定 refresh token 失效：清登录引导重登
        return await persistAuth(
          { loggedIn: false, user: null, tokens: null },
          mainT(locale, "user.authExpired"),
        );
      }
      // 瞬时失败（网络/限流/服务波动）：保留登录态，只上报错误，下次再试
      return toPublicAuth(stored, mainT(locale, "user.tokenRefreshKept"));
    }
    // 其余错误（403 多为限流/代理拦截等）不是凭据失效：保留登录态，仅上报
    return toPublicAuth(stored, raw);
  }
}

function broadcast(channel: string, payload: unknown) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }
}

export function registerUserIpc(): void {
  ipcMain.handle("auth:state", async () => loadAuth());

  ipcMain.handle("auth:login", async () => {
    if (loginInFlight) {
      return loginInFlight;
    }
    loginInFlight = performLogin().finally(() => {
      loginInFlight = null;
    });
    return loginInFlight;
  });

  ipcMain.handle("auth:logout", async () => {
    return persistAuth({ loggedIn: false, user: null, tokens: null });
  });

  ipcMain.handle("auth:refresh-profile", async () => refreshProfile());

  ipcMain.handle("app:open-external", async (event, url: string) => {
    if (typeof url !== "string" || !url.trim()) {
      return { ok: false };
    }
    const target = url.trim();
    // 普通网页链接仍在应用内浏览器打开；授权流程使用 app:open-system-external。
    if (/^https?:\/\//i.test(target)) {
      const { getBrowserService } = await import("./browser/service");
      const service = getBrowserService();
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win) {
        service.attachToWindow(win);
      }
      const result = await service.open(target);
      return { ok: result.ok, error: result.error };
    }
    if (
      process.platform === "darwin" &&
      target === "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
    ) {
      try {
        await shell.openExternal(target);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
    if (/^(mailto:|tel:)/i.test(target)) {
      await shell.openExternal(target);
      return { ok: true };
    }
    return { ok: false, error: mainT(await currentLocale(), "user.openExternalUnsupported") };
  });

  ipcMain.handle("app:open-system-external", async (_event, url: string) => {
    if (typeof url !== "string" || !url.trim() || !/^https?:\/\//i.test(url.trim())) {
      return { ok: false, error: mainT(await currentLocale(), "user.openSystemUnsupported") };
    }
    try {
      await shell.openExternal(url.trim());
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : mainT(await currentLocale(), "user.openSystemFailed"),
      };
    }
  });

  ipcMain.handle("settings:get", async () => loadSettings());

  ipcMain.handle("settings:set", (_event, partial: Partial<AppSettings>) => saveAppSettings(partial));
}

/** 多窗口更新和备份导入共用同一条写入队列。落盘成功后才更新缓存和原生界面。 */
export function saveAppSettings(partial: Partial<AppSettings>): Promise<AppSettings> {
  return saveSettings(async () => {
    const current = await loadSettings();
    const next: AppSettings = {
      ...current,
      ...partial,
      theme: normalizeThemeSelection(partial.theme ?? current.theme),
      themeStyle: normalizeThemeStyle(partial.themeStyle ?? current.themeStyle),
      customThemes: partial.customThemes
        ? normalizeCustomThemes(partial.customThemes)
        : current.customThemes,
      accentColor: normalizeAccentColor(partial.accentColor ?? current.accentColor),
      themeImage: normalizeThemeImage(partial.themeImage ?? current.themeImage),
      shortcuts: partial.shortcuts?.length
        ? partial.shortcuts
        : current.shortcuts.map((item) => ({ ...item })),
      // 阶段模型只接受合法形状：未提交的字段保留原值，非法输入落为 null（不写坏配置）
      planModel: "planModel" in partial
        ? normalizePhaseModel(partial.planModel)
        : normalizePhaseModel(current.planModel),
      actModel: "actModel" in partial
        ? normalizePhaseModel(partial.actModel)
        : normalizePhaseModel(current.actModel),
    };
    await writeSettingsJson(settingsFile(), next);
    cachedSettings = next;
    if (partial.theme || partial.customThemes) {
      applyThemeMode(next.theme, next.customThemes);
    }
    // 设置已落盘，才删除「旧引用里有、新引用里没有」的图；不做目录扫描，也不碰未保存的选择
    const released = releasedImageIds(current, next);
    if (released.length) {
      void deleteThemeImages(released);
    }
    // 快捷键变化即时同步系统全局注册表（含关闭 global 开关时的注销）
    syncGlobalShortcuts(next.shortcuts);
    broadcast("settings:changed", next);
    return next;
  });
}

export async function initUserState() {
  const settings = await loadSettings();
  applyThemeMode(settings.theme, settings.customThemes);
  // 启动时不做任何图片清理：用户未保存的选择、手工放进目录的文件都可能是他要的
  // 启动时恢复系统全局快捷键注册（含 global 开关的用户配置）
  syncGlobalShortcuts(settings.shortcuts);
  return settings;
}
