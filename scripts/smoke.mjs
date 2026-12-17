/**
 * Smoke: after build, drive both halves against fakes — the host's config
 * injection, and the client's Remote-event -> Notification path (permission gate,
 * running-state seed, click-to-jump, subagent labelling, quiet windows,
 * re-notify, and the tab-title fallback when the browser cannot notify).
 *
 * Run with `npm run smoke` (builds first).
 */
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const host = path.join(root, "lib", "host.js");
const client = path.join(root, "lib", "client.cjs");

// ---------- host half ----------
if (!existsSync(host)) throw new Error("lib/host.js missing — run `npm run build` first");
const hostMod = await import(host);
if (typeof hostMod.apply !== "function") throw new Error("host.js does not export apply");

const injected = [];
let injectListener = null;
/** A volatile Config field: the host reads it with `.get()` at injection time. */
const volatileValue = (value) => ({ get: () => value });
const hostConfigInput = {
  question: volatileValue(false),
  approval: volatileValue(true),
  roundEnd: volatileValue(true),
  subagents: volatileValue(true),
  onlyWhenHidden: volatileValue(true),
  quietMs: volatileValue(15000),
};
let presentation = null;
const hostCtx = {
  on(event, listener) {
    if (event === "webserver/index-inject") injectListener = listener;
    return () => {
      if (injectListener === listener) injectListener = null;
    };
  },
  inject(deps, callback) {
    if (!deps.includes("settings")) return;
    callback({
      effect(fn) {
        fn();
      },
      settings: {
        configure(policy) {
          presentation = policy;
          return () => {};
        },
      },
    });
  },
};
hostMod.apply(hostCtx, hostConfigInput);
if (injectListener === null) throw new Error("host did not subscribe to webserver/index-inject");
if (presentation === null || presentation.auto !== false) {
  throw new Error("host did not tell settings that it renders its own page: " + JSON.stringify(presentation));
}
injectListener(injected);
const injectedRow = injected.find((row) => row.kind === "global" && row.name === hostMod.CONFIG_GLOBAL);
if (injectedRow === undefined) throw new Error("host did not inject the config global: " + JSON.stringify(injected));
const hostConfig = injectedRow.value;
if (hostConfig.question !== false || hostConfig.approval !== true || hostConfig.quietMs !== 15000) {
  throw new Error("injected config is unexpected: " + JSON.stringify(hostConfig));
}
console.log("host OK: config is injected into the page as a boot global");

// ---------- client half ----------
const clientText = readFileSync(client, "utf8");
if (!clientText.includes("__ModuleLoader__.load")) throw new Error("client.cjs does not look like a ModuleLoader bundle");
if (!clientText.includes("dsh-ohos-notify")) throw new Error("client.cjs is missing the plugin id");

const notifications = [];
let permissionState = "default";
let permissionRequests = 0;
let inGesture = false;

class FakeNotification {
  constructor(title, options) {
    this.title = title;
    this.options = options;
    notifications.push(this);
  }
  close() {}
}
Object.defineProperty(FakeNotification, "permission", { get: () => permissionState });
FakeNotification.requestPermission = async () => {
  permissionRequests += 1;
  // Firefox >= 72: a gesture-less request is ignored and resolves to the
  // current state; only a request inside a user gesture may prompt/grant.
  if (inGesture) permissionState = "granted";
  return permissionState;
};

const listeners = new Map();
const remote = {
  $on(event, listener) {
    listeners.set(event, listener);
    return () => {
      listeners.delete(event);
    };
  },
};

// The sessions service as DSH actually exposes it: scope resolution plus the
// running snapshot the plugin seeds from. Navigation is deliberately NOT here
// (it belongs to ui-workspace), and the list carries no `current` selection.
const seededRunning = new Map();
const openedSessions = [];
const sessionMeta = new Map();
sessionMeta.set("sess-a", { cwd: "/home/user/melon", displayTitle: "修复 dsh-ohos-notify" });
/** The ui-workspace selection the plugin reads out of localStorage. */
let storedSelection = null;
/** A snapshot-level `current` the plugin prefers when a build carries one. */
let snapshotCurrent;
/** When set, the fake session controller grows a legacy `open()` method. */
let legacyOpen = null;
/** Child ids the plugin must classify through `subagentAddress` (no list row yet). */
const subagentAddresses = new Map();
const sessions = {
  scopeOf(owner) {
    if (owner !== null && typeof owner === "object" && typeof owner.id === "string") return owner.id;
    return undefined;
  },
  subagentAddress(id) {
    return subagentAddresses.get(id);
  },
  list: {
    getSnapshot() {
      const byId = {};
      for (const [id, running] of seededRunning) byId[id] = { id, running, ...(sessionMeta.get(id) || {}) };
      return { ids: [...seededRunning.keys()], byId, current: snapshotCurrent };
    },
  },
};
/** `connection/reset` handlers the plugin registered, so a config reload is drivable. */
const resetHandlers = [];
/** Payload `GET ./api/config` answers; mutated to test a config reload. */
let configPayload = { question: true, approval: true, roundEnd: true, subagents: true, onlyWhenHidden: true, quietMs: 60000 };
// The real navigation face (`ctx.uiWorkspace`), held behind a flag so the
// legacy-fallback step can take it away.
const uiWorkspace = {
  openSession(id) {
    openedSessions.push(id);
  },
};
let uiWorkspaceAvailable = true;

const gestureHandlers = new Map();
const documentHandlers = new Map();
const documentStub = {
  hidden: true,
  visibilityState: "hidden",
  hasFocus: () => false,
  title: "",
  addEventListener(type, handler) {
    const set = documentHandlers.get(type) ?? new Set();
    set.add(handler);
    documentHandlers.set(type, set);
  },
  removeEventListener(type, handler) {
    documentHandlers.get(type)?.delete(handler);
  },
};
let clientModule = null;
const sandbox = {
  console,
  document: documentStub,
  Notification: FakeNotification,
  // The fallback's restore timer must not keep the Node process alive.
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    if (typeof timer.unref === "function") timer.unref();
    return timer;
  },
  clearTimeout,
  addEventListener(type, handler) {
    const set = gestureHandlers.get(type) ?? new Set();
    set.add(handler);
    gestureHandlers.set(type, set);
  },
  removeEventListener(type, handler) {
    gestureHandlers.get(type)?.delete(handler);
  },
  // ui-workspace persists its main selection under this key; a served Web page
  // and the Electron shell both have it.
  localStorage: {
    getItem(key) {
      return key === "dsh.sessions.current" ? storedSelection : null;
    },
    setItem() {},
    removeItem() {},
  },
  [hostMod.CONFIG_GLOBAL]: configPayload,
};
sandbox.window = sandbox;
const react = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
  useEffect: () => {},
};
sandbox.window.__ModuleLoader__ = {
  load({ id, factory }) {
    clientModule = factory((specifier) => {
      if (specifier === "react") return react;
      throw new Error("unexpected require(" + specifier + ") in dsh-ohos-notify client");
    });
  },
};

// The Plugins-panel row configuration page: capture what the client registers.
const slotInjections = [];
const registrations = [];
const localeRegistrations = [];
const fakeSlots = {
  inject(key, callback) {
    slotInjections.push(key);
    return callback();
  },
  register(options, component) {
    registrations.push({ options, component });
    return () => {};
  },
};
const fakeLocale = {
  register(ns, dictionaries) {
    localeRegistrations.push({ ns, dictionaries });
    return () => {};
  },
};

/** Run every armed gesture listener the way a real user interaction would. */
const fireGesture = () => {
  inGesture = true;
  try {
    for (const type of ["pointerdown", "keydown", "click"]) {
      for (const handler of gestureHandlers.get(type) ?? []) handler();
    }
  } finally {
    inGesture = false;
  }
};
/** Dispatch one window event (focus, blur) to the client's listeners. */
const fireWindow = (type) => {
  for (const handler of gestureHandlers.get(type) ?? []) handler();
};
/** Dispatch one document event (visibilitychange) to the client's listeners. */
const fireDocument = (type) => {
  for (const handler of documentHandlers.get(type) ?? []) handler();
};

vm.createContext(sandbox);
vm.runInContext(clientText, sandbox);

if (!clientModule || typeof clientModule.apply !== "function") throw new Error("client.cjs did not export apply");
if (!Array.isArray(clientModule.inject) || !clientModule.inject.includes("remote")) throw new Error("client inject does not declare \"remote\"");
for (const service of ["configForms", "slots", "locale"]) {
  if (!clientModule.inject.includes(service)) throw new Error("client inject does not declare " + service);
}

// Seed a session that is already running before the plugin attaches: its
// rising edge is invisible, so only the seed can make the falling edge notify.
seededRunning.set("sess-seed", true);
// sess-a is listed (with project/title meta) so roundEnd carries its labels.
seededRunning.set("sess-a", false);

const intervalCallbacks = [];
const fakeTimer = {
  interval(callback, ms) {
    intervalCallbacks.push(callback);
    return () => {};
  },
};

const disposers = [];
const formSubscribers = [];
const fakeConfigForms = {
  get() {
    return {
      getSnapshot: () => ({ status: "ready", value: { ...configPayload } }),
      subscribe: (listener) => {
        formSubscribers.push(listener);
        return () => {};
      },
    };
  },
};
const fakeCtx = {
  get(key) {
    if (key === "remote") return remote;
    if (key === "sessions") return legacyOpen === null ? sessions : { ...sessions, open: legacyOpen };
    if (key === "uiWorkspace") return uiWorkspaceAvailable ? uiWorkspace : undefined;
    if (key === "timer") return fakeTimer;
    if (key === "slots") return { ...fakeSlots };
    if (key === "locale") return fakeLocale;
    if (key === "configForms") return fakeConfigForms;
    return undefined;
  },
  effect(fn) {
    const disposer = fn();
    if (typeof disposer === "function") disposers.push(disposer);
  },
  on(event, handler) {
    if (event === "connection/reset") resetHandlers.push(handler);
    return () => {};
  },
  slots: { ...fakeSlots },
  locale: fakeLocale,
  configForms: fakeConfigForms,
};
clientModule.apply(fakeCtx);
await new Promise((resolve) => setTimeout(resolve, 10)); // let the config fetch settle

if (slotInjections.length !== 1 || slotInjections[0] !== "plugins.row.config") {
  throw new Error("client did not inject the plugins.row.config slot: " + JSON.stringify(slotInjections));
}
const page = registrations.find((entry) => entry.options.name === "plugins.row.config");
if (page === undefined || page.options.key !== "dsh-ohos-notify#dsh-ohos-notify") {
  throw new Error("client did not register the row configuration page: " + JSON.stringify(registrations.map((entry) => entry.options)));
}
if (page.options.locale !== "dshOhosNotify") throw new Error("the configuration page lost its locale namespace");
const dictionaries = localeRegistrations.find((entry) => entry.ns === "dshOhosNotify");
if (dictionaries === undefined || !dictionaries.dictionaries.zh || !dictionaries.dictionaries.en) {
  throw new Error("the configuration page locale dictionaries are missing");
}
const summaryText = page.component({ t: (key) => key, view: "summary", form: undefined });
if (summaryText !== "summary") throw new Error("the configuration page summary is wrong: " + String(summaryText));
const mutates = [];
const pageElement = page.component({
  t: (key) => key,
  view: "page",
  form: {
    state: { status: "ready", value: { ...configPayload }, revision: 7, writable: true },
    mutate: (ops, revision) => {
      mutates.push({ ops, revision });
      return Promise.resolve(true);
    },
  },
});
if (pageElement === null || typeof pageElement !== "object" || pageElement.type !== "div") {
  throw new Error("the configuration page did not render a form");
}
console.log("client OK: row configuration page registers on plugins.row.config and renders");

const hasListener = (event) => typeof listeners.get(event) === "function";
if (!hasListener("user-questions/request")) throw new Error("client did not subscribe user-questions/request");
if (!hasListener("approval/request")) throw new Error("client did not subscribe approval/request");
if (!hasListener("api-session/status")) throw new Error("client did not subscribe api-session/status");
if (gestureHandlers.size === 0) throw new Error("client did not arm a permission-gesture request");

// 1. permission is still "default": a round end must ask but cannot raise yet,
//    and — because this browser cannot show anything — it must mark the tab title.
sandbox.document.title = "DeepSeek Harness";
await listeners.get("api-session/status")("sess-seed", false);
if (notifications.length !== 0) throw new Error("no notification may appear before permission is granted");
if (permissionRequests !== 1) throw new Error("round end should have attempted a permission request; got " + permissionRequests);
await new Promise((resolve) => setTimeout(resolve, 0));
if (!sandbox.document.title.startsWith("● ") || !sandbox.document.title.includes("回合")) {
  throw new Error("an unraisable browser notification should mark the tab title; got " + sandbox.document.title);
}
console.log("client OK: seeded running state detects the falling edge, and the tab title fallback fires without permission");

// 2. the gesture request grants permission and confirms it once
fireGesture();
await new Promise((resolve) => setTimeout(resolve, 600));
if (permissionState !== "granted") throw new Error("gesture did not grant permission");
if (notifications.length !== 1 || !notifications[0].title.includes("通知已开启")) {
  throw new Error("granting permission should raise the confirmation: " + JSON.stringify(notifications.map((n) => n.title)));
}
console.log("client OK: permission granted from the first user gesture");

// 3. round end (running -> idle) -> notification
await listeners.get("api-session/status")("sess-a", true);
await listeners.get("api-session/status")("sess-a", false);
if (notifications.length !== 2 || !notifications[1].title.includes("回合")) {
  throw new Error("round end did not raise the expected notification: " + JSON.stringify(notifications.map((n) => n.title)));
}
if (!notifications[1].options.body.includes("melon") || !notifications[1].options.body.includes("修复")) {
  throw new Error("roundEnd body should carry project and session labels: " + JSON.stringify(notifications[1].options.body));
}
console.log("client OK: api-session/status running->idle raises a roundEnd notification (with project/session)");

// 3b. clicking the notification jumps to its session through ui-workspace
openedSessions.length = 0;
if (typeof notifications[1].onclick !== "function") throw new Error("roundEnd notification has no click handler");
notifications[1].onclick();
if (openedSessions.length !== 1 || openedSessions[0] !== "sess-a") {
  throw new Error("clicking the roundEnd notification should open sess-a through uiWorkspace: " + JSON.stringify(openedSessions));
}
console.log("client OK: clicking a notification opens its session");

// 3c. with no ui-workspace face, the legacy sessions.open() is still tried
openedSessions.length = 0;
uiWorkspaceAvailable = false;
legacyOpen = (id) => { openedSessions.push("legacy:" + id); };
notifications[1].onclick();
if (openedSessions.length !== 1 || openedSessions[0] !== "legacy:sess-a") {
  throw new Error("the legacy sessions.open() fallback should run without uiWorkspace: " + JSON.stringify(openedSessions));
}
uiWorkspaceAvailable = true;
legacyOpen = null;
// 3d. neither face present: the click stays silent instead of throwing
openedSessions.length = 0;
uiWorkspaceAvailable = false;
notifications[1].onclick();
if (openedSessions.length !== 0) throw new Error("a click without any navigation face must not navigate");
uiWorkspaceAvailable = true;
console.log("client OK: legacy sessions.open() fallback runs and a faceless click stays silent");

// 4. question event -> notification carrying the question text, keyed by the
//    listener carrier (the payload here has no agent).
const questionListener = listeners.get("user-questions/request");
await questionListener.call({ id: "sess-b" }, { questions: [{ question: "确定要删除这个文件吗？", options: [{ label: "删除" }, { label: "取消" }] }] }, async () => {});
if (notifications.length !== 3 || !notifications[2].title.includes("提问") || !notifications[2].options.body.includes("删除")) {
  throw new Error("question event did not raise the expected notification: " + JSON.stringify(notifications.map((n) => ({ title: n.title, body: n.options.body }))));
}
console.log("client OK: user-questions/request raises a question notification");

// 5. suppression: that question suppresses the roundEnd right after it
await listeners.get("api-session/status")("sess-b", true);
await listeners.get("api-session/status")("sess-b", false);
if (notifications.length !== 3) {
  throw new Error("roundEnd should be suppressed right after a question for the same session; got " + JSON.stringify(notifications.map((n) => n.title)));
}
console.log("client OK: roundEnd suppressed right after a same-session question");

// 6. approval event -> notification naming the tool
const approvalListener = listeners.get("approval/request");
await approvalListener.call({ id: "sess-e" }, { toolName: "bash", reason: "运行 pnpm build" }, async () => {});
if (notifications.length !== 4 || !notifications[3].title.includes("授权") || !notifications[3].options.body.includes("bash")) {
  throw new Error("approval event did not raise the expected notification: " + JSON.stringify(notifications.map((n) => n.options.body)));
}
console.log("client OK: approval/request raises an approval notification");

// 7. a background window (tab visible, window blurred) still counts as not watching
notifications.length = 0;
sandbox.document.hidden = false;
sandbox.document.visibilityState = "visible";
await new Promise((resolve) => setTimeout(resolve, 1100)); // past the post-visible blur guard
fireWindow("blur");
await listeners.get("api-session/status")("sess-c", true);
await listeners.get("api-session/status")("sess-c", false);
if (notifications.length !== 1) throw new Error("an unfocused window should still notify: " + JSON.stringify(notifications.map((n) => n.title)));
console.log("client OK: unfocused window notifies (onlyWhenHidden means not in the foreground)");

// 8. a focused, visible tab suppresses notifications
notifications.length = 0;
fireWindow("focus");
await listeners.get("api-session/status")("sess-d", true);
await listeners.get("api-session/status")("sess-d", false);
if (notifications.length !== 0) throw new Error("a focused tab should suppress notifications under onlyWhenHidden");
console.log("client OK: focused tab suppresses notifications (onlyWhenHidden)");

// 8b. HarmonyOS ArkWeb reports hasFocus() === false while the page is in front
//     (after a load or restore); a visible page with no observed blur is foreground.
notifications.length = 0;
storedSelection = JSON.stringify({ sessionId: "sess-d" });
sandbox.document.hasFocus = () => false;
await listeners.get("api-session/status")("sess-d", true);
await listeners.get("api-session/status")("sess-d", false);
if (notifications.length !== 0) {
  throw new Error("a visible page without an observed blur must count as foreground: " + JSON.stringify(notifications.map((n) => n.title)));
}
storedSelection = null;
sandbox.document.hasFocus = () => true;
console.log("client OK: visible page with hasFocus() false stays foreground (ArkWeb)");

// 9. viewing a DIFFERENT conversation still notifies while the tab is focused
//    (the selection is read from ui-workspace's persisted key, exactly as DSH
//    writes it — the session list snapshot has no `current`)
notifications.length = 0;
storedSelection = JSON.stringify({ sessionId: "sess-main" });
await listeners.get("api-session/status")("sess-other", true);
await listeners.get("api-session/status")("sess-other", false);
if (notifications.length !== 1 || !notifications[0].title.includes("回合")) {
  throw new Error("an event for another conversation should notify even when focused: " + JSON.stringify(notifications.map((n) => n.title)));
}
console.log("client OK: event for another conversation notifies while focused");

// 10. viewing the SAME conversation suppresses while focused
notifications.length = 0;
storedSelection = JSON.stringify({ sessionId: "sess-main" });
await listeners.get("api-session/status")("sess-main", true);
await listeners.get("api-session/status")("sess-main", false);
if (notifications.length !== 0) throw new Error("same-conversation event should stay suppressed while focused");
console.log("client OK: same-conversation event suppressed while focused");

// 10b. an unresolvable selection (a subagent address carries no sessionId)
//      stays conservative while the window is focused: no notification
notifications.length = 0;
storedSelection = JSON.stringify({ subagentAddress: "sub-1" });
await listeners.get("api-session/status")("sess-main2", true);
await listeners.get("api-session/status")("sess-main2", false);
if (notifications.length !== 0) throw new Error("an unresolvable selection should suppress while focused");
// 10c. a snapshot-level `current` wins over storage when a build carries one
notifications.length = 0;
snapshotCurrent = "sess-main2";
storedSelection = JSON.stringify({ sessionId: "elsewhere" });
await listeners.get("api-session/status")("sess-main2", true);
await listeners.get("api-session/status")("sess-main2", false);
if (notifications.length !== 0) throw new Error("snapshot.current should take precedence over the persisted selection");
snapshotCurrent = undefined;
console.log("client OK: subagent selection and snapshot.current precedence behave");

// 10d. a subagent child is told apart from the main Agent: its copy names the
//      subagent and its parent conversation, and clicking lands on the child.
notifications.length = 0;
storedSelection = JSON.stringify({ sessionId: "sess-main" });
sandbox.document.hidden = true;
sandbox.document.visibilityState = "hidden";
sessionMeta.set("sess-child", {
  cwd: "/home/user/melon",
  displayTitle: "teammate-1",
  origin: "subagent",
  parentId: "sess-a",
});
seededRunning.set("sess-child", false);
await listeners.get("api-session/status")("sess-child", true);
await listeners.get("api-session/status")("sess-child", false);
if (notifications.length !== 1) {
  throw new Error("a subagent round end should notify: " + JSON.stringify(notifications.map((n) => n.title)));
}
const childNotification = notifications[0];
if (!childNotification.title.includes("子代理")) {
  throw new Error("a subagent notification must say so in its title: " + childNotification.title);
}
if (!childNotification.options.body.includes("子代理：teammate-1")) {
  throw new Error("a subagent body must name the subagent: " + JSON.stringify(childNotification.options.body));
}
if (!childNotification.options.body.includes("父会话：修复 dsh-ohos-notify")) {
  throw new Error("a subagent body must name its parent conversation: " + JSON.stringify(childNotification.options.body));
}
openedSessions.length = 0;
childNotification.onclick();
if (openedSessions.length !== 1 || openedSessions[0] !== "sess-child") {
  throw new Error("clicking a subagent notification should open the child session: " + JSON.stringify(openedSessions));
}
console.log("client OK: a subagent child is labelled apart from the main Agent and openable");

// 10e. a child with no list row yet is still classified, through the session
//      service's subagent address; the main copy stays unchanged.
notifications.length = 0;
subagentAddresses.set("sess-child-norow", { parentSessionId: "sess-a", childSessionId: "sess-child-norow", mode: "one-shot" });
await listeners.get("api-session/status")("sess-child-norow", true);
await listeners.get("api-session/status")("sess-child-norow", false);
if (notifications.length !== 1 || !notifications[0].title.includes("子代理")) {
  throw new Error("a catalog-only subagent child should still be labelled a subagent: " + JSON.stringify(notifications.map((n) => n.title)));
}
notifications.length = 0;
await listeners.get("api-session/status")("sess-plain", true);
await listeners.get("api-session/status")("sess-plain", false);
if (notifications.length !== 1 || notifications[0].title.includes("子代理")) {
  throw new Error("a main-Agent event must not be labelled a subagent: " + JSON.stringify(notifications.map((n) => n.title)));
}
console.log("client OK: subagent classification falls back to the subagent address");

// 10f. config.subagents=false silences children only; the main Agent still notifies
sessionMeta.set("sess-child2", { cwd: "/home/user/melon", displayTitle: "teammate-2", origin: "subagent", parentId: "sess-a" });
seededRunning.set("sess-child2", false);
configPayload = { question: true, approval: true, roundEnd: true, subagents: false, onlyWhenHidden: true, quietMs: 60000 };
for (const listener of formSubscribers) listener();
await new Promise((resolve) => setTimeout(resolve, 0));
notifications.length = 0;
await listeners.get("api-session/status")("sess-child2", true);
await listeners.get("api-session/status")("sess-child2", false);
if (notifications.length !== 0) {
  throw new Error("subagents=false must silence a subagent round end: " + JSON.stringify(notifications.map((n) => n.title)));
}
await listeners.get("api-session/status")("sess-main3", true);
await listeners.get("api-session/status")("sess-main3", false);
if (notifications.length !== 1 || notifications[0].title.includes("子代理")) {
  throw new Error("subagents=false must not silence the main Agent: " + JSON.stringify(notifications.map((n) => n.title)));
}
configPayload = { question: true, approval: true, roundEnd: true, subagents: true, onlyWhenHidden: true, quietMs: 60000 };
for (const listener of formSubscribers) listener();
await new Promise((resolve) => setTimeout(resolve, 0));
console.log("client OK: subagents=false silences children, keeps the main Agent");

// 10g. permission denied -> no browser object; the tab title carries the event
permissionState = "denied";
notifications.length = 0;
sandbox.document.title = "DeepSeek Harness";
await listeners.get("api-session/status")("sess-main4", true);
await listeners.get("api-session/status")("sess-main4", false);
if (notifications.length !== 0) {
  throw new Error("a denied permission must not construct a browser notification");
}
if (!sandbox.document.title.startsWith("● ") || !sandbox.document.title.includes("回合")) {
  throw new Error("a denied permission should fall back to the tab-title marker: " + sandbox.document.title);
}
permissionState = "granted";
sandbox.document.hidden = false;
sandbox.document.visibilityState = "visible";
fireWindow("focus");
console.log("client OK: denied permission falls back to the tab-title marker");

// 11. re-notify: an unanswered question for another conversation re-raises
//     after the re-notify interval while the user stays away
let fakeNow = Date.now();
sandbox.Date = { now: () => fakeNow };
// clear the step-4 pending question (sess-b) by "viewing" it first
storedSelection = JSON.stringify({ sessionId: "sess-b" });
for (const cb of intervalCallbacks) cb();
notifications.length = 0;
storedSelection = JSON.stringify({ sessionId: "sess-away" }); // user is viewing another conversation
await questionListener.call({ id: "sess-pending" }, { questions: [{ question: "继续？" }] }, async () => {});
if (notifications.length !== 1) throw new Error("question for another conversation should notify once: " + notifications.length);

// tick before the interval elapses: no extra raise
for (const cb of intervalCallbacks) cb();
if (notifications.length !== 1) throw new Error("no re-raise before the interval elapses: " + notifications.length);

// advance the clock past RENOTIFY_MS and tick: re-raise happens
fakeNow += 21000;
for (const cb of intervalCallbacks) cb();
if (notifications.length !== 2) throw new Error("unanswered question should re-raise after the interval: " + notifications.length);
console.log("client OK: unanswered question re-notifies while the user is away");

// 12. coming back to the conversation stops the reminders
notifications.length = 0;
storedSelection = JSON.stringify({ sessionId: "sess-pending" });
fakeNow += 21000;
for (const cb of intervalCallbacks) cb();
if (notifications.length !== 0) throw new Error("viewing the question's conversation should stop re-notify");
console.log("client OK: viewing the conversation stops re-notify");

console.log("smoke OK: host config injection + client Remote->Notification flow");
