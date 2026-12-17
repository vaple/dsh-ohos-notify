import React from "react";

/**
 * dsh-ohos-notify — Client half.
 *
 * Subscribes to the DSH Remote event stream (`ctx.remote`, provided by the
 * `@deepseek-ai/dsh-api-gateway` client that the standard web app already
 * mounts) and raises browser system notifications whenever the agent needs
 * the user's attention but the GUI is not in the foreground:
 *
 *   - `user-questions/request` : the agent asked a question (waterfall — we
 *     notify and then `next()` so the question composer still renders).
 *   - `approval/request`       : a tool call needs user approval (same deal).
 *   - `api-session/status`     : an agent round ended (running -> idle) and is
 *     waiting for input.
 *
 * React is used only for the row configuration page registered in the Plugins
 * panel (`plugins.row.config`); the notification path is plain JavaScript.
 * Config comes from the global the host half injects into the page
 * (`__DSH_OHOS_NOTIFY_CONFIG__`), with defaults here so a page without the
 * injection (e.g. a reloaded client with an old page) never breaks the plugin.
 *
 * Two facts decide the copy of every notification:
 *
 *   - which conversation it belongs to (project basename + session title), and
 *   - whether that conversation is the main Agent or a subagent child
 *     (`origin: "subagent"` on the client session row). A child's copy names
 *     the subagent and its parent conversation, so a teammate finishing is
 *     never mistaken for the conversation the user is holding.
 *
 * HarmonyOS PC notes:
 *   - Its browser (ArkWeb) implements the W3C Notification API and grants the
 *     permission without a prompt, so the system channel is the normal path.
 *   - There is no host-side OS notifier a Node process can reach on HarmonyOS
 *     (no DBus/libnotify, Notification Kit is .hap-only), so when the browser
 *     cannot raise a notification the plugin marks the tab title instead of
 *     silently dropping the event.
 *
 * Permission is the subtle part on browsers that DO prompt: they gate the
 * prompt behind a real user gesture (Firefox >= 72 rejects a gesture-less
 * `Notification.requestPermission()` outright), so the plugin arms a one-shot
 * request on the first interaction.
 */

export const name = "dsh-ohos-notify";
// configForms/slots/locale are the official client services this plugin uses
// (live settings, the Plugins-panel row page, and its copy); cordis starts the
// plugin once they exist, so the live settings subscription is never skipped.
export const inject = ["remote", "configForms", "slots", "locale"];

const ICON = "/favicon.svg";
/** ui-workspace's persisted main selection: `{ sessionId }` or `{ subagentAddress }`. */
const SELECTION_KEY = "dsh.sessions.current";
/** Global the host half injects into the page before client plugins start. */
const CONFIG_GLOBAL = "__DSH_OHOS_NOTIFY_CONFIG__";

const DEFAULTS = {
  question: true,
  approval: true,
  roundEnd: true,
  subagents: true,
  onlyWhenHidden: true,
  quietMs: 15000,
};

/** Locale namespace and `plugins.row.config` key of the configuration page. */
const SETTINGS_NS = "dshOhosNotify";
const SETTINGS_ROW = "dsh-ohos-notify#dsh-ohos-notify";
/** Boolean config fields, in the order the form lists them. */
const BOOLEAN_FIELDS = ["question", "approval", "roundEnd", "subagents", "onlyWhenHidden"];

/** Copy of the row configuration page. */
const SETTINGS_COPY = {
  zh: {
    summary: "回合结束、提问或请求授权时弹出系统通知。",
    question: "Agent 提问时通知",
    approval: "工具请求授权时通知",
    roundEnd: "回合结束时通知",
    subagents: "子代理（teammate / subagent）也通知",
    onlyWhenHidden: "仅当页面不在前台时通知",
    quietMs: "同会话同类通知的静默窗口（秒）",
    save: "保存",
    saved: "已保存",
    saving: "保存中…",
    saveFailed: "保存失败，已保留你填写的值",
    invalidQuiet: "静默窗口需为不小于 0 的整数秒",
    loading: "正在读取配置…",
    unavailable: "该插件当前未加载，暂时无法配置。",
    readOnly: "本部署的设置为只读。",
  },
  en: {
    summary: "Shows a system notification when an agent finishes a turn, asks a question, or requests approval.",
    question: "Notify when the agent asks a question",
    approval: "Notify when a tool call needs approval",
    roundEnd: "Notify when a round ends",
    subagents: "Also notify for subagents (teammates)",
    onlyWhenHidden: "Only notify while the page is not in the foreground",
    quietMs: "Quiet window for the same kind of notification in one conversation (seconds)",
    save: "Save",
    saved: "Saved",
    saving: "Saving…",
    saveFailed: "Save failed; your values were kept",
    invalidQuiet: "The quiet window must be a whole number of seconds, 0 or more",
    loading: "Loading configuration…",
    unavailable: "This plugin is not loaded right now, so it cannot be configured.",
    readOnly: "Settings are read-only in this deployment.",
  },
};

/**
 * The row configuration page, rendered by the Plugins panel through the
 * `plugins.row.config` slot with `view` and the host-owned `form` prop
 * (`state` + `mutate`). It keeps a local draft and submits only changed fields.
 */
function NotifySettings({ t, view, form }) {
  const [draft, setDraft] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState(null);
  const current = form !== undefined && form.state.status === "ready" ? form.state.value : undefined;
  React.useEffect(() => {
    setDraft(null);
  }, [current]);

  if (view === "summary") return t("summary");
  if (current === undefined) {
    return t(form !== undefined && form.state.status === "unavailable" ? "unavailable" : "loading");
  }

  // `quietMs` is stored in milliseconds (the upstream field name); the form
  // shows whole seconds so the value is readable.
  const value = draft ?? { ...current, quietMs: current.quietMs / 1000 };
  const editable = form.state.writable === true && !busy;
  const h = React.createElement;
  const update = (field, next) => setDraft({ ...value, [field]: next });
  const save = () => {
    if (!editable) return;
    const quietSeconds = Number(value.quietMs);
    if (!Number.isInteger(quietSeconds) || quietSeconds < 0) {
      setNotice("invalidQuiet");
      return;
    }
    const quietMs = quietSeconds * 1000;
    const ops = [];
    for (const field of BOOLEAN_FIELDS) {
      if (value[field] !== current[field]) ops.push({ op: "set", path: [field], value: value[field] === true });
    }
    if (quietMs !== current.quietMs) ops.push({ op: "set", path: ["quietMs"], value: quietMs });
    if (ops.length === 0) {
      setNotice("saved");
      return;
    }
    setBusy(true);
    setNotice(null);
    Promise.resolve(form.mutate(ops, form.state.revision))
      .then((ok) => {
        setNotice(ok ? "saved" : "saveFailed");
        if (ok) setDraft(null);
      }, () => setNotice("saveFailed"))
      .then(() => setBusy(false));
  };

  const rowStyle = { display: "flex", alignItems: "center", gap: "8px", fontSize: "13px", margin: "6px 0", color: "inherit" };
  const rows = BOOLEAN_FIELDS.map((field) =>
    h("label", { key: field, style: rowStyle },
      h("input", {
        type: "checkbox",
        checked: value[field] === true,
        disabled: !editable,
        onChange: (event) => update(field, event.target.checked),
      }),
      t(field)));
  rows.push(h("label", { key: "quietMs", style: rowStyle },
    t("quietMs"),
    h("input", {
      type: "number",
      min: 0,
      step: 1,
      value: String(value.quietMs ?? ""),
      disabled: !editable,
      style: {
        width: "110px",
        font: "inherit",
        color: "inherit",
        background: "transparent",
        border: "1px solid currentColor",
        borderRadius: "4px",
        padding: "2px 6px",
      },
      onChange: (event) => update("quietMs", event.target.value),
    })));
  const footer = h("div", { key: "footer", style: { display: "flex", alignItems: "center", gap: "10px", marginTop: "10px" } },
    h("button", {
      type: "button",
      disabled: !editable,
      onClick: save,
      style: {
        font: "inherit",
        color: "inherit",
        background: "transparent",
        border: "1px solid currentColor",
        borderRadius: "4px",
        padding: "4px 12px",
        cursor: editable ? "pointer" : "default",
      },
    }, t(busy ? "saving" : "save")),
    notice === null ? null : h("span", { style: { fontSize: "12px", opacity: 0.7 } }, t(notice)),
    form.state.writable === true ? null : h("span", { style: { fontSize: "12px", opacity: 0.7 } }, t("readOnly")));
  return h("div", null, rows.concat(footer));
}

/**
 * Notification copy (zh, matching the product's surface language). Every kind
 * carries two titles/bodies: the main Agent and a subagent child are told
 * apart, so a teammate finishing never reads as the conversation itself.
 */
const COPY = {
  questionTitle: "DeepSeek Harness · Agent 提问",
  subagentQuestionTitle: "DeepSeek Harness · 子代理提问",
  questionFallback: "Agent 需要你回答一个问题",
  subagentQuestionFallback: "子代理需要你回答一个问题",
  questionMore: (n) => `（共 ${n} 题）`,
  approvalTitle: "DeepSeek Harness · 需要授权",
  subagentApprovalTitle: "DeepSeek Harness · 子代理需要授权",
  approvalBody: (toolName) => `Agent 请求执行 ${toolName}`,
  subagentApprovalBody: (toolName) => `子代理请求执行 ${toolName}`,
  roundEndTitle: "DeepSeek Harness · Agent 已结束回合",
  subagentRoundEndTitle: "DeepSeek Harness · 子代理已结束回合",
  roundEndBody: "回合已完成，等待你的输入",
  subagentRoundEndBody: "子代理回合已完成",
  enabledTitle: "DeepSeek Harness · 通知已开启",
  enabledBody: "回合结束、提问或授权时会在这里提醒你",
  project: (name) => `项目：${name}`,
  conversation: (name) => `会话：${name}`,
  subagent: (name) => `子代理：${name}`,
  parent: (name) => `父会话：${name}`,
};

/** First 8 characters of a session id — the label used when no title is known. */
function shortId(sessionId) {
  return String(sessionId).slice(0, 8);
}

/**
 * The `项目 / 会话` line appended to a notification body — or
 * `项目 / 子代理 / 父会话` for a subagent child, which is what tells the user
 * at a glance whether the main conversation or one of its teammates moved.
 * @param facts - {@link sessionFacts} result.
 * @param session - the session id the event belongs to.
 * @returns one line, `""` when nothing is known.
 */
function contextLine(facts, session) {
  const parts = [];
  if (facts.project !== undefined) parts.push(COPY.project(facts.project));
  if (facts.subagent) {
    parts.push(COPY.subagent(facts.title ?? shortId(session)));
    if (facts.parentTitle !== undefined) parts.push(COPY.parent(facts.parentTitle));
  } else if (typeof session === "string" && session !== "" && session !== "any") {
    parts.push(COPY.conversation(facts.title ?? shortId(session)));
  }
  return parts.join(" · ");
}

/** Collapse whitespace and clip to `max` code points for a notification line. */
function truncate(text, max) {
  const s = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  return s.length <= max ? s : s.slice(0, Math.max(0, max - 1)) + "…";
}

/** Notification state holder: config, quiet-window bookkeeping, raising. */
function createNotifier(ctx) {
  let config = { ...DEFAULTS };
  /** tag -> last notify time, for the per-kind quiet window. */
  const lastAt = new Map();
  /** session -> last question/approval notify time, to suppress a redundant roundEnd. */
  const attentionAt = new Map();
  /** session -> last observed running state, so only the running -> idle edge notifies. */
  const running = new Map();
  let permissionArmed = false;
  let promptedThisLoad = false;

  const supported = () => typeof Notification !== "undefined";

  /**
   * Whether the user is currently looking at the GUI. `visibilityState` alone
   * is not enough: a background window keeps its tab "visible", so an
   * unfocused window must count as not-in-the-foreground too.
   */
  /**
   * Whether the page is in the foreground.
   *
   * Visibility comes from the standard Page Visibility API (works in the
   * HarmonyOS browser for tab switches and window minimization). Whether the
   * browser window still holds the foreground is tracked from `window` focus /
   * blur events: on HarmonyOS `document.hasFocus()` stays false even while the
   * page IS in front (right after a load, or after the tab/window is restored),
   * so it cannot be trusted. A blur that arrives right after the document
   * becomes visible is the browser handing focus to its own tab strip when a
   * tab is activated, not the user leaving the page, so it is ignored.
   */
  let windowFocused = true;
  // The browser hands focus to its own chrome right after a load (a focus
  // event followed by a blur); start the ignore window at creation.
  let visibleAt = Date.now();
  const armFocusTracking = () => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return undefined;
    const onFocus = () => {
      windowFocused = true;
    };
    const onBlur = () => {
      if (Date.now() - visibleAt < 1000) return;
      windowFocused = false;
    };
    const onVisibility = () => {
      if (document.hidden === false && document.visibilityState === "visible") {
        windowFocused = true;
        visibleAt = Date.now();
      }
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  };

  const isForeground = () => {
    if (typeof document === "undefined") return true;
    if (document.hidden === true) return false;
    if (typeof document.visibilityState === "string" && document.visibilityState !== "visible") return false;
    return windowFocused !== false;
  };

  /**
   * Cross-tab coordination: several DSH tabs of the same origin each receive the
   * same Remote events. Only one of them should decide on a notification:
   *  - if another tab is visible, leave the decision to it (the visible tab
   *    suppresses while the user is looking at it, and notifies otherwise);
   *  - when every tab is hidden (window minimized), the tab with the smallest
   *    id notifies, so one event does not pop several notifications.
   */
  const TAB_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const TAB_CHANNEL = "dsh-ohos-notify";
  const TAB_PEER_TTL_MS = 6000;
  const peers = new Map();
  let tabChannel = null;
  const isVisible = () =>
    typeof document === "undefined" ||
    (document.hidden !== true && (typeof document.visibilityState !== "string" || document.visibilityState === "visible"));

  const armTabSync = () => {
    if (typeof BroadcastChannel !== "function") return undefined;
    tabChannel = new BroadcastChannel(TAB_CHANNEL);
    const announce = () => {
      try {
        tabChannel.postMessage({ id: TAB_ID, visible: isVisible(), at: Date.now() });
      } catch { /* a closed channel must never break the plugin */ }
    };
    tabChannel.onmessage = (event) => {
      const data = event.data;
      if (data === null || typeof data !== "object" || typeof data.id !== "string" || data.id === TAB_ID) return;
      peers.set(data.id, { visible: data.visible === true, at: Date.now() });
    };
    const timer = setInterval(announce, 2000);
    announce();
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", announce);
    }
    return () => {
      clearInterval(timer);
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", announce);
      }
      try {
        tabChannel.close();
      } catch { /* already closed */ }
      tabChannel = null;
      peers.clear();
    };
  };

  /** Whether this tab should leave the notification decision to another tab. */
  const deferToOtherTab = () => {
    const now = Date.now();
    for (const [id, peer] of peers) {
      if (now - peer.at > TAB_PEER_TTL_MS) peers.delete(id);
    }
    if (isVisible()) return false;
    for (const peer of peers.values()) {
      if (peer.visible) return true;
    }
    for (const id of peers.keys()) {
      if (id < TAB_ID) return true;
    }
    return false;
  };

  /** The session the user is currently viewing (sidebar selection), if resolvable. */
  const currentSession = () => {
    // A session-list snapshot that carries the selection would be the cleanest
    // source; no released DSH exposes one, so this only future-proofs the read.
    const sessions = ctx.get("sessions");
    if (sessions && sessions.list && typeof sessions.list.getSnapshot === "function") {
      try {
        const snapshot = sessions.list.getSnapshot();
        if (snapshot && typeof snapshot.current === "string" && snapshot.current !== "") {
          return snapshot.current;
        }
      } catch { /* a missing/odd snapshot must never break the plugin */ }
    }
    // ui-workspace persists its main selection (`{ sessionId }`, or a
    // `{ subagentAddress }` when a subagent is on screen) under this key —
    // the only readable source of "which conversation is displayed".
    try {
      if (typeof localStorage !== "undefined") {
        const raw = localStorage.getItem(SELECTION_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          const id = parsed && parsed.sessionId;
          if (typeof id === "string" && id !== "") return id;
        }
      }
    } catch { /* storage may be unavailable or hold a foreign value */ }
    return undefined;
  };

  /**
   * Jump to `sessionId`. DSH's client navigation belongs to the ui-workspace
   * service (`uiWorkspace.openSession`) — the session controller deliberately
   * exposes no navigation — with the older `sessions.open` face tried as a
   * fallback. Never throws: a notification click must not break the page.
   * @returns true when a navigation call was made.
   */
  const openSession = (sessionId) => {
    try {
      const uiWorkspace = ctx.get("uiWorkspace");
      if (uiWorkspace && typeof uiWorkspace.openSession === "function") {
        uiWorkspace.openSession(sessionId);
        return true;
      }
    } catch { /* an unregistered service or a refused navigation is not fatal */ }
    try {
      const sessions = ctx.get("sessions");
      if (sessions && typeof sessions.open === "function") {
        sessions.open(sessionId);
        return true;
      }
    } catch { /* the legacy face is best-effort */ }
    return false;
  };

  /**
   * Whether an event for `session` should be surfaced. The page being focused
   * only means the user is looking at SOME conversation, not this one: an event
   * for a different conversation still deserves a notification. So notify when
   * the page is not in the foreground, or when the event belongs to a
   * conversation the user is not currently viewing. An unresolvable session
   * ("any") stays suppressed in the foreground — we cannot tell which
   * conversation it belongs to.
   */
  const shouldNotifyFor = (session) => {
    if (!config.onlyWhenHidden) return true;
    if (!isForeground()) return true;
    if (typeof session !== "string" || session === "" || session === "any") return false;
    const current = currentSession();
    if (typeof current === "string" && current !== session) return true;
    return false;
  };

  /**
   * Construct one notification; never throws. `session` (when a real id) makes
   * clicking the notification jump to that conversation, not just focus the
   * window.
   */
  const raise = (title, body, tag, session) => {
    try {
      const notification = new Notification(title, { body, tag, icon: ICON, requireInteraction: true, renotify: true });
      notification.onclick = () => {
        try {
          // The browser raises its own window/tab for a clicked notification.
          if (typeof window !== "undefined" && typeof window.focus === "function") window.focus();
          if (typeof session === "string" && session !== "" && session !== "any") openSession(session);
        } catch { /* focus/open can fail for odd sessions */ }
        notification.close();
      };
    } catch { /* some environments reject Notification construction */ }
  };

  /** How long the tab-title attention marker stays before it is restored. */
  const FALLBACK_TITLE_MS = 10000;
  let titleBase = null;
  let titleShown = null;
  let titleTimer = null;

  /**
   * The last resort when the browser cannot raise a system notification (no
   * Notification API, permission denied, or the request came back without a
   * grant): put an attention marker into the tab title so the event is not
   * lost silently. HarmonyOS PC has no host-side notifier to relay to, so this
   * is the fallback there too.
   */
  const announceFallback = (title) => {
    try {
      if (typeof document === "undefined") return;
      if (titleBase === null) titleBase = document.title;
      titleShown = `● ${title} · ${titleBase}`;
      document.title = titleShown;
      if (typeof setTimeout === "function" && typeof clearTimeout === "function") {
        if (titleTimer !== null) clearTimeout(titleTimer);
        titleTimer = setTimeout(() => {
          titleTimer = null;
          if (document.title === titleShown) document.title = titleBase;
        }, FALLBACK_TITLE_MS);
      }
    } catch { /* a read-only title must never break the notification path */ }
  };

  /**
   * Deliver one notification. When the browser channel cannot show anything
   * (notifications unsupported, permission denied, or a request that came back
   * without a grant), the tab-title fallback keeps the event from disappearing.
   */
  const show = (title, body, tag, session) => {
    if (deferToOtherTab()) return;
    if (!supported()) {
      announceFallback(title);
      return;
    }
    const permission = Notification.permission;
    if (permission === "granted") {
      raise(title, body, tag, session);
      return;
    }
    if (permission === "denied") {
      announceFallback(title);
      return;
    }
    // Still "default": ask (a pending gesture may prompt), then fall back.
    try {
      const asked = Notification.requestPermission();
      if (asked && typeof asked.then === "function") {
        asked.then((granted) => {
          if (granted === "granted") raise(title, body, tag, session);
          else announceFallback(title);
        }).catch(() => announceFallback(title));
        return;
      }
    } catch { /* requestPermission can throw where notifications are unsupported */ }
    announceFallback(title);
  };

  /**
   * Ask for notification permission from the first real user gesture. Browsers
   * ignore (Firefox: reject) a request made while no interaction is pending, so
   * this is the only reliable moment to obtain permission. Prompts once per
   * page load; the address-bar permission icon remains available afterwards.
   * @returns a disposer removing the gesture listeners.
   */
  const armPermission = () => {
    if (!supported()) return undefined;
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
    if (permissionArmed) return undefined;
    permissionArmed = true;
    const onGesture = () => {
      if (!supported() || Notification.permission !== "default" || promptedThisLoad) return;
      promptedThisLoad = true;
      try {
        const asked = Notification.requestPermission();
        if (asked && typeof asked.then === "function") {
          asked.then((permission) => {
            if (permission !== "granted") return;
            // Give the browser a beat to settle the grant before confirming:
            // Chromium can drop a notification created in the same task as the
            // permission resolution.
            const confirm = () => show(COPY.enabledTitle, COPY.enabledBody, "dsh-ohos-notify:enabled");
            if (typeof setTimeout === "function") setTimeout(confirm, 500);
            else confirm();
          }).catch(() => {});
        }
      } catch { /* never let a permission request break the UI */ }
    };
    const types = ["pointerdown", "keydown", "click"];
    for (const type of types) window.addEventListener(type, onGesture, { capture: true, passive: true });
    return () => {
      for (const type of types) window.removeEventListener(type, onGesture, { capture: true });
    };
  };

  /** Merge the accepted values of one ConfigForm snapshot into the live config. */
  const applyConfig = (snapshot) => {
    if (snapshot !== undefined && snapshot.status === "ready" && snapshot.value !== undefined && typeof snapshot.value === "object" && !Array.isArray(snapshot.value)) {
      config = { ...DEFAULTS, ...snapshot.value };
    }
  };

  /** Read the host half's resolved config from the page-injected global. */
  const loadConfig = () => {
    try {
      const value = typeof globalThis !== "undefined" ? globalThis[CONFIG_GLOBAL] : undefined;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        config = { ...DEFAULTS, ...value };
        return Promise.resolve(true);
      }
    } catch { /* an unreadable global must never break the plugin */ }
    return Promise.resolve(false);
  };

  /**
   * Seed the running map from the client session list. The forwarded
   * `api-session/status` stream only carries changes, so a page that loaded (or
   * reconnected) while a round was already running would otherwise miss the
   * rising edge and stay silent at the end of that round.
   */
  const seedRunning = () => {
    const sessions = ctx.get("sessions");
    if (!sessions || !sessions.list || typeof sessions.list.getSnapshot !== "function") return;
    try {
      const snapshot = sessions.list.getSnapshot();
      const byId = snapshot && snapshot.byId;
      if (!byId || typeof byId !== "object") return;
      for (const id of Object.keys(byId)) {
        const row = byId[id];
        if (row && typeof row === "object") running.set(id, row.running === true);
      }
    } catch { /* a missing/odd snapshot must never break the plugin */ }
  };

  /**
   * Raise a notification for `kind`/`session`. Returns true when a
   * notification was raised (or a permission prompt is on its way), false when
   * suppressed by foreground/other-conversation state, the subagent switch,
   * or the quiet window.
   * @param facts - {@link sessionFacts} for `session`, when the caller has it.
   */
  const notify = (kind, session, title, body, facts) => {
    if (!shouldNotifyFor(session)) return false;
    if (facts !== undefined && facts.subagent && !config.subagents) return false;
    const now = Date.now();
    const tag = `dsh-ohos-notify:${kind}:${session}`;
    const last = lastAt.get(tag) ?? 0;
    if (now - last < config.quietMs) return false;
    lastAt.set(tag, now);
    if (kind !== "roundEnd" && session !== "any") attentionAt.set(session, now);
    show(title, body, tag, session);
    return true;
  };

  /** Whether a question/approval was just notified for `session` (suppresses the roundEnd that follows it). */
  const suppressRoundEnd = (session, now) => {
    if (!session || session === "any") return false;
    const last = attentionAt.get(session) ?? 0;
    return now - last < config.quietMs;
  };

  /** Re-raise cadence and lifetime for an unanswered question while the user is away. */
  const RENOTIFY_MS = 20000;
  const PENDING_TTL_MS = 300000;
  /** session -> pending unanswered question {title, body, at, lastRaised}. */
  const pendingQuestions = new Map();

  /**
   * Track an unanswered question. Popups auto-dismiss after a few seconds and
   * Chromium ignores `requireInteraction` on Linux, so a single notification is
   * easy to miss: raise now (when the user is not viewing this conversation)
   * and re-raise every {@link RENOTIFY_MS} until the user comes back to the
   * conversation (pending entry dropped) or the question ages past
   * {@link PENDING_TTL_MS}.
   * @param facts - {@link sessionFacts} for `session`.
   */
  const trackQuestion = (session, title, body, facts) => {
    if (typeof session !== "string" || session === "" || session === "any") return;
    const now = Date.now();
    const raised = notify("question", session, title, body, facts);
    pendingQuestions.set(session, {
      title,
      body,
      at: now,
      lastRaised: raised ? now : 0,
      subagent: facts !== undefined && facts.subagent === true,
    });
  };

  /** Periodically re-raise pending questions the user has not come back to answer. */
  const scheduleRenotify = () => {
    const timer = ctx.get("timer");
    if (!timer || typeof timer.interval !== "function") return () => {};
    return timer.interval(() => {
      const now = Date.now();
      for (const [session, q] of pendingQuestions) {
        if (now - q.at > PENDING_TTL_MS || (q.subagent && !config.subagents) || !shouldNotifyFor(session)) {
          pendingQuestions.delete(session);
          continue;
        }
        if (now - q.lastRaised < RENOTIFY_MS) continue;
        q.lastRaised = now;
        show(q.title, q.body, `dsh-ohos-notify:question:${session}`, session);
      }
    }, RENOTIFY_MS);
  };

  /**
   * Best-effort session identity for an event. The scoped listener `this` is
   * the routing carrier the sessions service resolves; `request.agent` is the
   * resolved client scope when the payload carries one. Both are read
   * defensively — a bad subject must never break the listener.
   */
  const sessionKeyOf = (owner, agent) => {
    try {
      const sessions = ctx.get("sessions");
      if (sessions && typeof sessions.scopeOf === "function") {
        const id = sessions.scopeOf(owner);
        if (typeof id === "string" && id !== "") return id;
      }
    } catch { /* untagged contexts are legal here */ }
    try {
      if (agent !== null && typeof agent === "object") {
        const id = agent.id ?? (agent.scope && agent.scope.id);
        if (typeof id === "string" && id !== "") return id;
      }
    } catch { /* never let an odd subject break the listener */ }
    return "any";
  };

  /** Last path segment of a filesystem path. */
  const basenameOf = (path) => {
    const s = String(path).replace(/[\\/]+$/, "");
    const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
    return i >= 0 ? s.slice(i + 1) : s;
  };

  /** One client session-list row, or undefined when the list has none / is unreadable. */
  const sessionRow = (sessionId) => {
    const sessions = ctx.get("sessions");
    if (!sessions || !sessions.list || typeof sessions.list.getSnapshot !== "function") return undefined;
    try {
      const snapshot = sessions.list.getSnapshot();
      const row = snapshot && snapshot.byId ? snapshot.byId[sessionId] : undefined;
      return row && typeof row === "object" ? row : undefined;
    } catch { /* a missing/odd snapshot must never break the plugin */ }
    return undefined;
  };

  /** Display label of one list row: durable title first, then the derived display title. */
  const titleOfRow = (row) => {
    if (row === undefined) return undefined;
    if (typeof row.title === "string" && row.title !== "") return row.title;
    if (typeof row.displayTitle === "string" && row.displayTitle !== "") return row.displayTitle;
    return undefined;
  };

  /**
   * Whether one session is a subagent child. The client list marks it
   * (`origin: "subagent"`, or a `parentId`), and a child that has not reached
   * the list yet is still resolved through the session service's subagent
   * address — the same face the workspace breadcrumb uses.
   */
  const isSubagentOf = (row, sessionId) => {
    if (row !== undefined) {
      if (row.origin === "subagent") return true;
      const parent = row.parentId ?? row.parentSessionId;
      if (parent !== undefined && parent !== null && parent !== "") return true;
    }
    try {
      const sessions = ctx.get("sessions");
      if (sessions && typeof sessions.subagentAddress === "function") {
        return sessions.subagentAddress(sessionId) !== undefined;
      }
    } catch { /* the address face is best-effort, never required */ }
    return false;
  };

  /**
   * Best-effort facts about one session for notification copy: whether it is a
   * subagent child, its project (cwd basename), its label, and — for a child —
   * its parent's label. Every read is defensive: an unlisted session yields
   * `{ subagent: false }` and copy falls back to the id.
   * @param sessionId - the session the event belongs to (`"any"` is legal).
   * @returns `{ subagent, title?, project?, parentId?, parentTitle? }`.
   */
  const sessionFacts = (sessionId) => {
    const row = sessionRow(sessionId);
    const rawParent = row === undefined ? undefined : row.parentId ?? row.parentSessionId;
    const parentId = typeof rawParent === "string" && rawParent !== "" ? rawParent : undefined;
    return {
      subagent: isSubagentOf(row, sessionId),
      title: titleOfRow(row),
      project: row !== undefined && typeof row.cwd === "string" && row.cwd !== ""
        ? basenameOf(row.cwd)
        : undefined,
      parentId,
      parentTitle: parentId === undefined ? undefined : titleOfRow(sessionRow(parentId)),
    };
  };

  /** Round-end body enriched with the project and the conversation/subagent line. */
  const roundEndBody = (sessionId, facts) => {
    const line = contextLine(facts, sessionId);
    const base = facts.subagent ? COPY.subagentRoundEndBody : COPY.roundEndBody;
    return line === "" ? base : `${base}\n${line}`;
  };

  /**
   * Track one session's running state and notify on the falling edge, labelled
   * as the main Agent or as a subagent child. A question/approval notified
   * moments ago already told the user what to do, so the roundEnd is suppressed
   * then.
   */
  const handleStatus = (sessionId, isRunning) => {
    const id = typeof sessionId === "string" ? sessionId : String(sessionId);
    const prev = running.get(id) ?? false;
    running.set(id, isRunning === true);
    if (isRunning === true || prev !== true || !config.roundEnd) return;
    if (suppressRoundEnd(id, Date.now())) return;
    const facts = sessionFacts(id);
    notify(
      "roundEnd",
      id,
      facts.subagent ? COPY.subagentRoundEndTitle : COPY.roundEndTitle,
      roundEndBody(id, facts),
      facts,
    );
  };

  return {
    getConfig: () => config,
    loadConfig,
    armPermission,
    seedRunning,
    notify,
    sessionKeyOf,
    sessionFacts,
    handleStatus,
    trackQuestion,
    scheduleRenotify,
    armFocusTracking,
    armTabSync,
    applyConfig,
  };
}

export function apply(ctx) {
  const remote = ctx.get("remote");
  if (remote === undefined) return;
  const notifier = createNotifier(ctx);

  // The config global is written into the index before client plugins start;
  // defaults keep the plugin functional if the page predates the injection.
  notifier.loadConfig();
  notifier.seedRunning();

  // Browsers gate the permission prompt behind a user gesture (Firefox >= 72
  // rejects a gesture-less request outright), so arm it on the first click.
  ctx.effect(() => notifier.armPermission(), "dsh-ohos-notify: permission gesture");

  // Foreground tracking (HarmonyOS: hasFocus is not trustworthy).
  ctx.effect(() => notifier.armFocusTracking(), "dsh-ohos-notify: focus tracking");

  // Several DSH tabs: only one of them decides on a notification.
  ctx.effect(() => notifier.armTabSync(), "dsh-ohos-notify: tab coordination");

  // Live settings: the row's ConfigForm tracks the same host values the
  // configuration page edits, so a save takes effect without a page reload.
  try {
    const form = ctx.configForms.get("dsh-ohos-notify");
    if (form !== undefined && typeof form.getSnapshot === "function") {
      notifier.applyConfig(form.getSnapshot());
      if (typeof form.subscribe === "function") {
        ctx.effect(() => form.subscribe(() => notifier.applyConfig(form.getSnapshot())), "dsh-ohos-notify: live settings");
      }
    }
  } catch { /* keep the injected global's values */ }

  // Questions the user has not come back to answer get re-raised periodically.
  ctx.effect(() => notifier.scheduleRenotify(), "dsh-ohos-notify: renotify questions");

  if (typeof ctx.on === "function") {
    ctx.effect(() => ctx.on("connection/reset", () => {
      notifier.loadConfig();
      notifier.seedRunning();
    }), "dsh-ohos-notify: re-read config and running state on connection/reset");
  }

  // The agent asked the user a question. Waterfall: notify, then hand the
  // request to the next answerer (the question composer) unchanged.
  ctx.effect(() => remote.$on("user-questions/request", function (request, next) {
    try {
      const cfg = notifier.getConfig();
      if (cfg.question && request && Array.isArray(request.questions) && request.questions.length > 0) {
        const session = notifier.sessionKeyOf(this, request.agent);
        const facts = notifier.sessionFacts(session);
        const questions = request.questions;
        const first = questions[0] || {};
        const text = first.question || first.header || "";
        const options = Array.isArray(first.options) && first.options.length > 0
          ? first.options.map((option) => option && option.label).filter(Boolean).slice(0, 3).join(" / ")
          : "";
        const fallback = facts.subagent ? COPY.subagentQuestionFallback : COPY.questionFallback;
        let body = text ? truncate(text, 110) : fallback;
        if (options) body = `${body}\n${options}`;
        if (questions.length > 1) body = `${body} ${COPY.questionMore(questions.length)}`;
        const line = contextLine(facts, session);
        if (line !== "") body = `${body}\n${line}`;
        notifier.trackQuestion(session, facts.subagent ? COPY.subagentQuestionTitle : COPY.questionTitle, body, facts);
      }
    } catch { /* a notification failure must never break the question flow */ }
    return next();
  }), "dsh-ohos-notify: user-questions");

  // A tool call needs approval. Waterfall: notify, then delegate unchanged.
  ctx.effect(() => remote.$on("approval/request", function (req, next) {
    try {
      const cfg = notifier.getConfig();
      if (cfg.approval && req && typeof req === "object") {
        const session = notifier.sessionKeyOf(this, req.agent);
        const facts = notifier.sessionFacts(session);
        const toolName = typeof req.toolName === "string" && req.toolName ? req.toolName : "工具";
        const describe = facts.subagent ? COPY.subagentApprovalBody : COPY.approvalBody;
        let body = describe(toolName);
        if (typeof req.reason === "string" && req.reason) body = `${body}：${truncate(req.reason, 90)}`;
        const line = contextLine(facts, session);
        if (line !== "") body = `${body}\n${line}`;
        notifier.notify("approval", session, facts.subagent ? COPY.subagentApprovalTitle : COPY.approvalTitle, body, facts);
      }
    } catch { /* a notification failure must never break the approval flow */ }
    return next();
  }), "dsh-ohos-notify: approval");

  // An agent round ended (running -> idle): it is waiting for input.
  ctx.effect(() => remote.$on("api-session/status", (sessionId, isRunning) => {
    try {
      notifier.handleStatus(sessionId, isRunning);
    } catch { /* notification failures are non-fatal */ }
  }), "dsh-ohos-notify: api-session/status");

  // Row configuration page in the Plugins panel (the official
  // `plugins.row.config` slot). Skipped when this page has no slots or locale
  // service; the notifications above still work.
  ctx.effect(() => ctx.locale.register(SETTINGS_NS, SETTINGS_COPY), "dsh-ohos-notify: settings locale");
  ctx.effect(() => ctx.slots.inject("plugins.row.config", () => ctx.slots.register({
    name: "plugins.row.config",
    key: SETTINGS_ROW,
    locale: SETTINGS_NS,
  }, NotifySettings)), "dsh-ohos-notify: settings page");
}
