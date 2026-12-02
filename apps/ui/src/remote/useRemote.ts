import { computed, onMounted, onUnmounted, shallowRef } from "vue";

type Pairing = { origin: string; deviceId: string; deviceName: string; token: string };
type PairingStore = {
  load: () => Promise<Pairing | null>;
  save: (pairing: Pairing) => Promise<void>;
  remove: () => Promise<void>;
};

export function relayOrigin(value: string) {
  const input = value.trim();
  const invalid = () => new Error("请输入 HTTPS 中继地址，不含路径或账号信息。");
  let url: URL;
  try { url = new URL(input.includes("://") ? input : `https://${input}`); } catch { throw invalid(); }
  if (url.protocol === "wss:") url.protocol = "https:";
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw invalid();
  }
  return url.origin;
}

export function readPairing(value: unknown): Pairing | null {
  if (!value || typeof value !== "object") return null;
  const { origin, deviceId, deviceName, token } = value as Partial<Pairing>;
  if (typeof origin !== "string" || typeof deviceId !== "string" || !deviceId || typeof deviceName !== "string" ||
    typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return null;
  try { return { origin: relayOrigin(origin), deviceId, deviceName, token }; } catch { return null; }
}
type Workspace = { id: string; name: string };
type Session = { id: string; title: string; state: string; updatedAt?: string; workspaceId?: string | null };
type Message = { id: string; role: string; content: string; createdAt?: string; offset?: number; totalLength?: number };
type SessionDetail = { session: Session; messages: Message[]; nextCursor?: string | null };
type BrowserEvent = { type?: string; status?: string; delta?: string; text?: string };
export type ModelOption = { providerId: string; modelId: string; label: string; providerName: string };
export type SkillOption = { name: string; description: string };
export type ToolOption = { server: string; name: string; description: string };
export type RemoteAsk = {
  askId: string;
  sessionId: string;
  question: string;
  options: string[];
  allowFreeText: boolean;
  multiple: boolean;
};

class RequestError extends Error {
  constructor(public readonly status: number) {
    super(status === 401 || status === 403 ? "配对已失效，请重新配对。" : `请求失败（${status}），请稍后重试。`);
  }
}

async function callRelay<T>(origin: string, path: string, token?: string, body?: object): Promise<T> {
  const headers: Record<string, string> = {};
  if (body) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  let response: Response;
  try {
    response = await fetch(`${origin}${path}`, {
      method: body ? "POST" : "GET",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("无法连接远程服务，请检查网络后重试。");
  }
  if (!response.ok) throw new RequestError(response.status);
  return response.status === 204 ? (undefined as T) : response.json();
}

function visibleMessages(messages: Message[]): Message[] {
  return messages.filter((message) =>
    (message.role === "user" || message.role === "assistant") && typeof message.content === "string",
  );
}

function mergePage(page: Message[], loaded: Message[]): Message[] {
  const incoming = visibleMessages(page);
  const tail = incoming.at(-1);
  const head = loaded[0];
  if (tail && head && tail.id === head.id) {
    const offset = tail.offset ?? 0;
    if (tail.totalLength !== head.totalLength || offset + tail.content.length !== (head.offset ?? 0)) {
      throw new Error("消息分块不连续，请重新打开会话。");
    }
    incoming[incoming.length - 1] = { ...tail, content: tail.content + head.content, offset };
    loaded = loaded.slice(1);
  } else if (head && (head.offset ?? 0) > 0) {
    throw new Error("消息分块缺失，请重新打开会话。");
  }
  const result = [...incoming, ...loaded];
  if (result.some((message, index) => index > 0 && message.id === result[index - 1]?.id)) {
    throw new Error("消息分页重复，请稍后重试。");
  }
  return result;
}

export function useRemote(store: PairingStore) {
  const pairing = shallowRef<Pairing | null>(null);
  const paired = computed(() => pairing.value !== null);
  const deviceName = computed(() => pairing.value?.deviceName ?? "");
  const online = shallowRef(false);
  const loading = shallowRef(true);
  const busy = shallowRef(false);
  const error = shallowRef("");
  const sessions = shallowRef<Session[]>([]);
  const workspaces = shallowRef<Workspace[]>([]);
  const workspaceId = shallowRef("common");
  const selectedId = shallowRef<string | null>(null);
  const selectedSession = shallowRef<Session | null>(null);
  const messages = shallowRef<Message[]>([]);
  const olderCursor = shallowRef<string | null>(null);
  const loadingOlder = shallowRef(false);
  const generating = shallowRef(false);
  const generationStatus = shallowRef("");
  const connected = shallowRef(false);
  const selected = computed(() => sessions.value.find((session) => session.id === selectedId.value) ?? selectedSession.value);

  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let version = 0;
  let streamId = 0;
  let pendingEvents: { sessionId: string; event: BrowserEvent }[] | null = null;
  let syncing = false;
  let syncAgain: WebSocket | null = null;
  let olderLoading = false;
  const visibleSessions = computed(() => sessions.value.filter((session) => (session.workspaceId ?? "common") === workspaceId.value));

  function request<T = void>(path: string, body?: object): Promise<T> {
    const current = pairing.value;
    if (!current) return Promise.reject(new RequestError(401));
    return callRelay<T>(current.origin, path, current.token, body).catch((cause: unknown) => {
      if (current !== pairing.value || disposed) throw new DOMException("配对已变更", "AbortError");
      throw cause;
    });
  }

  function clearSession() {
    version++;
    pairing.value = null;
    online.value = false;
    connected.value = false;
    sessions.value = [];
    workspaces.value = [];
    workspaceId.value = "common";
    selectedId.value = null;
    selectedSession.value = null;
    messages.value = [];
    olderCursor.value = null;
    generating.value = false;
    generationStatus.value = "";
    pendingEvents = null;
    clearTimeout(reconnectTimer);
    const previous = socket;
    socket = null;
    previous?.close();
  }

  function fail(cause: unknown) {
    if (disposed || (cause instanceof DOMException && cause.name === "AbortError")) return;
    error.value = cause instanceof Error ? cause.message : "操作失败，请重试。";
    if (cause instanceof RequestError && cause.status === 401 && pairing.value && !forgetting) {
      forgetting = store.remove().catch(() => { error.value = "无法清除本机配对记录。"; }).finally(() => { forgetting = null; });
      clearSession();
    }
  }

  let forgetting: Promise<void> | null = null;
  async function refreshStatus(current = pairing.value) {
    if (!current) return;
    const status = await request<{ online: boolean; paired: boolean; deviceId?: string }>("/api/status");
    if (disposed || current !== pairing.value) return;
    if (!status.paired || status.deviceId !== current.deviceId) throw new RequestError(401);
    online.value = status.online === true;
  }

  async function refreshSessions() {
    const current = pairing.value;
    const all: Session[] = [];
    const names = new Map<string, Workspace>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    while (true) {
      const result = await request<{ sessions: Session[]; workspaces: Workspace[]; nextCursor?: string | null }>(
        `/api/sessions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      if (disposed || current !== pairing.value) return;
      if (Array.isArray(result.sessions)) all.push(...result.sessions);
      if (Array.isArray(result.workspaces)) for (const workspace of result.workspaces) {
        if (typeof workspace.id === "string" && typeof workspace.name === "string") names.set(workspace.id, workspace);
      }
      const next = result.nextCursor;
      if (!next) {
        sessions.value = [...new Map(all.map((session) => [session.id, session])).values()];
        workspaces.value = [...names.values()];
        return;
      }
      if (seen.has(next)) throw new Error("会话分页重复，请稍后重试。");
      seen.add(next);
      cursor = next;
    }
  }

  function subscribe(id: string | null) {
    if (connected.value && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "subscribe", sessionId: id }));
  }

  function leaveSession() {
    subscribe(null);
    version++;
    selectedId.value = null;
    selectedSession.value = null;
    messages.value = [];
    olderCursor.value = null;
    generating.value = false;
    generationStatus.value = "";
  }

  async function selectSession(id: string) {
    if (selectedId.value === id) return;
    selectedId.value = id;
    selectedSession.value = sessions.value.find((session) => session.id === id) ?? null;
    messages.value = [];
    olderCursor.value = null;
    generating.value = false;
    generationStatus.value = "";
    subscribe(id);
    await refreshSession(id);
  }

  async function fetchMessagePage(id: string, initialCursor: string | null, generation: number, existing: Message[]) {
    let cursor = initialCursor;
    let loaded = existing;
    const seen = new Set<string>();
    let detail: SessionDetail;
    while (true) {
      detail = await request<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      if (disposed || generation !== version || id !== selectedId.value) return null;
      loaded = mergePage(Array.isArray(detail.messages) ? detail.messages : [], loaded);
      const next = detail.nextCursor || null;
      if (next && (next === cursor || seen.has(next))) throw new Error("消息分页重复，请稍后重试。");
      if (!(loaded[0]?.offset ?? 0)) return { detail, loaded, cursor: next };
      if (!next) throw new Error("消息分块缺失，请重新打开会话。");
      seen.add(next);
      cursor = next;
    }
  }

  async function refreshSession(id = selectedId.value) {
    if (!id) return;
    const generation = ++version;
    try {
      const result = await fetchMessagePage(id, null, generation, []);
      if (!result) return;
      selectedSession.value = result.detail.session;
      messages.value = result.loaded;
      olderCursor.value = result.cursor;
      generating.value = result.detail.session.state === "running" || result.detail.session.state === "busy";
      if (!generating.value) generationStatus.value = "";
      error.value = "";
    } catch (cause) {
      if (generation === version) fail(cause);
    }
  }

  async function loadOlder() {
    const id = selectedId.value;
    const cursor = olderCursor.value;
    if (!id || !cursor || olderLoading) return;
    olderLoading = true;
    loadingOlder.value = true;
    const generation = version;
    try {
      const result = await fetchMessagePage(id, cursor, generation, messages.value);
      if (!result) return;
      messages.value = result.loaded;
      olderCursor.value = result.cursor;
      error.value = "";
    } catch (cause) {
      if (generation === version) fail(cause);
    } finally {
      olderLoading = false;
      loadingOlder.value = false;
    }
  }

  function applyEvent(event: BrowserEvent) {
    if (event.type === "status" && typeof event.status === "string") {
      generating.value = true;
      generationStatus.value = event.status === "running" ? "正在生成…" : "正在处理…";
    } else if (event.type === "delta") {
      const delta = typeof event.text === "string" ? event.text : typeof event.delta === "string" ? event.delta : "";
      if (!delta) return;
      generating.value = true;
      generationStatus.value = "正在生成…";
      const last = messages.value.at(-1);
      if (last?.id === `stream-${streamId}`) {
        messages.value = [...messages.value.slice(0, -1), { ...last, content: last.content + delta }];
      } else {
        streamId++;
        messages.value = [...messages.value, { id: `stream-${streamId}`, role: "assistant", content: delta }];
      }
    } else if (event.type === "done") {
      generating.value = false;
      generationStatus.value = "";
      void refreshSession();
      void refreshSessions().catch(fail);
    }
  }

  async function syncSnapshot(current: WebSocket) {
    if (disposed || socket !== current || !paired.value || !online.value) return;
    if (syncing) { syncAgain = current; return; }
    syncing = true;
    pendingEvents = [];
    try {
      await Promise.all([refreshSessions(), refreshAsks().catch(() => undefined), refreshCatalog().catch(() => undefined)]);
      await refreshSession();
      const queued = pendingEvents;
      if (socket === current && queued) queued.forEach(({ sessionId, event }) => {
        if (sessionId === selectedId.value) applyEvent(event);
      });
    } catch (cause) {
      fail(cause);
    } finally {
      pendingEvents = null;
      syncing = false;
      const next = syncAgain;
      syncAgain = null;
      if (next) void syncSnapshot(next);
    }
  }

  function connect() {
    const active = pairing.value;
    if (disposed || !active || socket) return;
    clearTimeout(reconnectTimer);
    const current = new WebSocket(`${active.origin.replace(/^https:/, "wss:")}/ws/browser`);
    socket = current;
    current.onopen = () => {
      if (disposed || socket !== current) return;
      current.send(JSON.stringify({ type: "authenticate", token: active.token }));
    };
    current.onmessage = (message) => {
      if (disposed || socket !== current) return;
      try {
        const frame: unknown = JSON.parse(String(message.data));
        if (!frame || typeof frame !== "object" || !("type" in frame)) return;
        if (frame.type === "status" && "online" in frame) {
          const firstStatus = !connected.value;
          const wasOnline = online.value;
          online.value = frame.online === true;
          connected.value = true;
          if (firstStatus) subscribe(selectedId.value);
          if (online.value && (firstStatus || !wasOnline)) void syncSnapshot(current);
        } else if (connected.value && frame.type === "event" && "sessionId" in frame && frame.sessionId === selectedId.value && "event" in frame) {
          const event = frame.event;
          if (!event || typeof event !== "object" || !("type" in event)) return;
          const safeEvent = event as BrowserEvent;
          if (pendingEvents && typeof frame.sessionId === "string") pendingEvents.push({ sessionId: frame.sessionId, event: safeEvent });
          else applyEvent(safeEvent);
        } else if (frame.type === "ask") {
          const ask = readAsk((frame as { ask?: unknown }).ask, (frame as { sessionId?: unknown }).sessionId);
          if (ask && !asks.value.some((item) => item.askId === ask.askId)) asks.value = [...asks.value, ask];
        } else if (frame.type === "ask.resolved" && typeof (frame as unknown as { askId?: unknown }).askId === "string") {
          removeAsk((frame as unknown as { askId: string }).askId);
        }
      } catch {
        // A malformed frame cannot update the UI; reconnect restores the snapshot.
      }
    };
    current.onclose = () => {
      if (socket !== current) return;
      socket = null;
      connected.value = false;
      pendingEvents = null;
      if (!disposed && paired.value) {
        void refreshStatus().catch(fail);
        reconnectTimer = setTimeout(connect, 2000);
      }
    };
    current.onerror = () => current.close();
  }

  /** 桌面允许手机使用的技能、MCP 工具和已启用模型，只读目录，不含任何密钥。 */
  const catalog = shallowRef<{ models: ModelOption[]; skills: SkillOption[]; tools: ToolOption[] }>({
    models: [], skills: [], tools: [],
  });

  async function refreshCatalog() {
    const data = await request<{ models?: ModelOption[]; skills?: SkillOption[]; tools?: ToolOption[] }>("/api/catalog");
    if (disposed) return;
    catalog.value = {
      models: Array.isArray(data.models) ? data.models : [],
      skills: Array.isArray(data.skills) ? data.skills : [],
      tools: Array.isArray(data.tools) ? data.tools : [],
    };
  }

  async function setModel(providerId: string, modelId: string): Promise<boolean> {
    const id = selectedId.value;
    if (!id || busy.value) return false;
    busy.value = true;
    error.value = "";
    try {
      await request(`/api/sessions/${encodeURIComponent(id)}/model`, { providerId, modelId });
      await refreshSession();
      return true;
    } catch (cause) {
      fail(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  /** 重连后补拉全设备待答问询，避免只靠实时帧导致收件箱缺项。 */
  async function refreshAsks() {
    const data = await request<{ asks?: Array<{ sessionId?: unknown; ask?: unknown }> }>("/api/asks");
    if (disposed || !Array.isArray(data.asks)) return;
    const next = data.asks
      .map((item) => readAsk(item.ask, item.sessionId))
      .filter((ask): ask is RemoteAsk => ask !== null);
    asks.value = next;
  }

  async function start() {
    if (busy.value) return;
    loading.value = true;
    error.value = "";
    try {
      await forgetting;
      const saved = pairing.value ?? await store.load();
      if (disposed || !saved) return;
      pairing.value = saved;
      await refreshStatus();
      connect();
      if (online.value) {
        await Promise.all([refreshSessions(), refreshCatalog().catch(() => undefined), refreshAsks().catch(() => undefined)]);
        await refreshSession();
      }
    } catch (cause) {
      fail(cause);
      if (pairing.value) connect();
    } finally {
      loading.value = false;
    }
  }

  async function pair(address: string, input: string): Promise<boolean> {
    if (busy.value || loading.value || pairing.value) return false;
    const code = input.trim();
    if (!/^\d{8}$/.test(code)) return false;
    busy.value = true;
    error.value = "";
    try {
      await forgetting;
      const origin = relayOrigin(address);
      const result = await callRelay<Omit<Pairing, "origin">>(origin, "/api/pair", undefined, { code });
      const next = readPairing({ ...result, origin });
      if (!next) throw new Error("中继没有返回有效配对结果。");
      if (disposed) {
        void callRelay(origin, "/api/logout", next.token, {}).catch(() => undefined);
        return false;
      }
      try {
        await store.save(next);
      } catch {
        await callRelay(origin, "/api/logout", next.token, {}).catch(() => undefined);
        throw new Error("无法在手机上安全保存配对，请重新生成配对码。");
      }
      if (disposed) return true;
      pairing.value = next;
      connect();
      return true;
    } catch (cause) {
      if (cause instanceof RequestError && [400, 401, 403, 404, 410].includes(cause.status)) {
        error.value = cause.status === 404 ? "中继不支持 App 配对，请检查地址或更新中继。" : "配对码无效或已过期，请在桌面重新生成。";
      } else fail(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function disconnect() {
    if (!pairing.value || busy.value || loading.value) return;
    busy.value = true;
    error.value = "";
    try {
      await request("/api/logout", {}).catch((cause: unknown) => {
        if (!(cause instanceof RequestError) || cause.status !== 401) throw cause;
      });
      await store.remove();
      clearSession();
    } catch (cause) {
      fail(cause);
    } finally {
      busy.value = false;
    }
  }

  async function createSession() {
    if (!paired.value || !online.value || busy.value) return;
    busy.value = true;
    error.value = "";
    try {
      const result = await request<{ session: Session }>("/api/sessions", { workspaceId: workspaceId.value });
      if (!result.session?.id) throw new Error("创建会话失败，请重试。");
      sessions.value = [result.session, ...sessions.value.filter((item) => item.id !== result.session.id)];
      await selectSession(result.session.id);
      await refreshSessions();
    } catch (cause) {
      fail(cause);
    } finally {
      busy.value = false;
    }
  }

  /** 每个会话独立的草稿，切换会话或返回列表都不会丢字。 */
  const drafts = shallowRef<Record<string, string>>({});
  function setDraft(text: string) {
    const id = selectedId.value;
    if (!id) return;
    drafts.value = { ...drafts.value, [id]: text };
  }
  function clearDraft(id = selectedId.value) {
    if (!id) return;
    const next = { ...drafts.value };
    delete next[id];
    drafts.value = next;
  }

  /** Agent 待答问询：按 askId 去重保存，跨会话保留，切换会话后仍能看到。 */
  const asks = shallowRef<RemoteAsk[]>([]);
  const currentAsk = computed(() => asks.value.find((ask) => ask.sessionId === selectedId.value) ?? null);

  function readAsk(value: unknown, sessionId: unknown): RemoteAsk | null {
    if (!value || typeof value !== "object" || typeof sessionId !== "string") return null;
    const raw = value as Record<string, unknown>;
    if (typeof raw.askId !== "string" || !raw.askId || typeof raw.question !== "string") return null;
    const options = Array.isArray(raw.options) ? raw.options.filter((item): item is string => typeof item === "string") : [];
    return {
      askId: raw.askId,
      sessionId,
      question: raw.question,
      options,
      allowFreeText: raw.allowFreeText !== false,
      multiple: raw.multiple === true,
    };
  }

  function removeAsk(askId: string) {
    asks.value = asks.value.filter((ask) => ask.askId !== askId);
  }

  async function answerAsk(answer: string | string[], askId = currentAsk.value?.askId): Promise<boolean> {
    const ask = asks.value.find((item) => item.askId === askId);
    if (!ask || busy.value) return false;
    busy.value = true;
    error.value = "";
    try {
      await request(`/api/sessions/${encodeURIComponent(ask.sessionId)}/ask`, { askId: ask.askId, answer });
      removeAsk(ask.askId);
      return true;
    } catch (cause) {
      if (cause instanceof RequestError && cause.status === 409) {
        removeAsk(ask.askId);
        error.value = "这个问题已经在桌面回答或已过期。";
      } else fail(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function send(text: string): Promise<boolean> {
    const id = selectedId.value;
    if (!id || !paired.value || !online.value || !text.trim() || busy.value) return false;
    busy.value = true;
    error.value = "";
    try {
      await request(`/api/sessions/${encodeURIComponent(id)}/messages`, { text: text.trim() });
      await refreshSession(id);
      await refreshSessions();
      return true;
    } catch (cause) {
      fail(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  onMounted(start);
  onUnmounted(() => {
    disposed = true;
    clearSession();
  });

  return { deviceName, pairingOrigin: computed(() => pairing.value?.origin ?? null), paired, online, loading, busy, error, sessions, visibleSessions, workspaces, workspaceId, selected, selectedId,
    messages, olderCursor, loadingOlder, generating, generationStatus, connected, start, pair, disconnect,
    drafts, setDraft, clearDraft,
    asks, currentAsk, answerAsk, catalog, refreshCatalog, setModel, refreshAsks,
    leaveSession, selectSession, loadOlder, createSession, send };
}
