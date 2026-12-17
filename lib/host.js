/**
 * dsh-ohos-notify — Host half.
 *
 * Declares the notification behaviour as a schemastery `Config` whose fields
 * are volatile, so DSH's settings service exposes the row as an editable
 * namespace (the Plugins panel renders the client half's `plugins.row.config`
 * page for it) and edits apply to this instance without a restart; it also
 * hands the current values to the page as a boot-time global: DSH's
 * `webserver/index-inject` table renders `globalThis[<name>] = value` into the
 * index before the client plugins start, so the browser half can read its
 * config without an HTTP route of its own (and without a route that two live
 * plugin instances could collide on).
 *
 * The notification decision itself lives in the browser half (foreground and
 * conversation state exist only there). This half deliberately has NO host-side
 * notifier: on HarmonyOS PC a Node process cannot publish a system notification
 * (no DBus/libnotify, `anm` is eng-only, and Notification Kit can publish only
 * from a signed .hap). The browser Notification API is the one channel there.
 *
 * @param ctx - the mounted host Cordis context.
 * @param config - the resolved plugin config (schema defaults + patch overrides).
 */
import z from "@deepseek-ai/schemastery";

export const name = "dsh-ohos-notify";
export const inject = ["webServer"];

/** Global the resolved config is injected under; mirrored by the client half. */
export const CONFIG_GLOBAL = "__DSH_OHOS_NOTIFY_CONFIG__";

/** Notification behaviour, resolved with schema defaults and overridable per profile. */
export const Config = z.object({
  /** Notify when the agent asks the user a question (`ask_user_question`). */
  question: z.boolean().default(true).volatile(),
  /** Notify when a tool call needs user approval. */
  approval: z.boolean().default(true).volatile(),
  /** Notify when an agent round ends and it is waiting for input. */
  roundEnd: z.boolean().default(true).volatile(),
  /**
   * Also notify for subagent children (a teammate, a delegated `subagent`
   * call). On by default: the notification names the subagent and its parent
   * conversation, so it is never mistaken for the main Agent. Turn it off to
   * hear only the main conversation.
   */
  subagents: z.boolean().default(true).volatile(),
  /** Only raise notifications while the GUI tab is not the visible tab. */
  onlyWhenHidden: z.boolean().default(true).volatile(),
  /** Quiet window (ms) between notifications of the same kind/session, to avoid spam. */
  quietMs: z.natural().min(0).default(15000).volatile(),
});

/** Current plain values of the volatile config fields. */
function snapshot(config) {
  return {
    question: config.question.get(),
    approval: config.approval.get(),
    roundEnd: config.roundEnd.get(),
    subagents: config.subagents.get(),
    onlyWhenHidden: config.onlyWhenHidden.get(),
    quietMs: config.quietMs.get(),
  };
}

export function apply(ctx, config) {
  // The client half renders this row's configuration page itself
  // (`plugins.row.config`); tell the settings service no schema-generated page
  // is needed. Optional: a deployment without the settings service still works.
  ctx.inject(["settings"], (scope) => {
    scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber));
  });

  ctx.on("webserver/index-inject", (table) => {
    table.push({ kind: "global", name: CONFIG_GLOBAL, value: snapshot(config) });
  });
}
