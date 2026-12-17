# 开发说明

面向想改这个插件、修 bug 或发版的人。只想知道怎么装、怎么用，看根目录的 [README](../README.md)。

## 结构

```
package.json         dsh.bundle.patch + dsh.client（inject: @deepseek-ai/dsh-api-gateway，platform: web）
cordis.patch.yml     向 profile 插入一行 { id: dsh-ohos-notify, name: dsh-ohos-notify }
src/host.js          Host 半：Config（6 个 volatile 字段）+ webserver/index-inject 注入配置快照
src/client.js        Client 半：通知逻辑 + plugins.row.config 配置页（React 只用在这一页）
lib/                 构建产物，提交进仓库（GitHub 安装不会构建）
build.mjs            esbuild 把 src/client.js 打成 window.__ModuleLoader__.load 工厂，host 照抄
scripts/smoke.mjs    假 window / 假 remote 下的端到端 smoke（host + client）
locale/zh.json, en.json  插件列表里的标题/一句话说明（meta.title / meta.description）
icon.svg             插件图标
```

## 构建与测试

```bash
npm install          # devDependencies：esbuild、@deepseek-ai/schemastery（smoke 用）
npm run build        # src/ → lib/
npm run smoke        # 会先 build；运行 scripts/smoke.mjs
```

改代码只改 `src/`，然后 `npm run build` 并**把 `lib/` 一起提交**；`lib/` 不要手改。鸿蒙 PC 上构建需要 `esbuild >= 0.25.6`（`@esbuild/openharmony-arm64` 从 0.25.6 才发布，catalog 已按此设置下限）。

## Host 半

- `Config`：6 个字段全部 `.volatile()`。DSH 的 settings 服务只把「schema 里带 volatile 字段」的行暴露成可编辑 namespace（ns = 行 id `dsh-ohos-notify`），插件管理器的行页才有 `form` 可用。
- `apply` 里 `ctx.inject(["settings"], scope => scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber)))`：声明配置页由本插件自己渲染，不需要 schema 自动生成的页面。
- 配置通过 `ctx.on("webserver/index-inject", table => table.push({ kind: "global", name: "__DSH_OHOS_NOTIFY_CONFIG__", value: snapshot(config) }))` 注入页面；`snapshot()` 在每次页面渲染时对各 volatile 字段调用 `.get()`。**不注册 HTTP 路由**（历史上用 `/plugins/dsh-ohos-notify/api/config`，在热重载时出现两个实例争同一路由的问题）。
- 本插件没有宿主侧通知器：鸿蒙没有 DBus/libnotify，`anm` 仅 eng 版，Notification Kit 只能由签名的 `.hap` 调用；Host 的 Node 进程发不出通知。上游的 Linux/macOS 原生通道（gdbus/notify-send/osascript）已删除。

## Client 半

`export const inject = ["remote", "configForms", "slots", "locale"]` —— 这四个服务缺一不可：

- `remote`：`ctx.remote.$on` 订阅 `user-questions/request`（waterfall，通知后 `next()`）、`approval/request`（同上）、`api-session/status`（running→idle 通知）。
- `configForms`：`ctx.configForms.get("dsh-ohos-notify")` 订阅该行 settings namespace，**配置页保存后立即生效**，不用刷新页面。曾经用 `ctx.get("configForms")` 探测，但该服务由 `ui-settings` 注册、比第三方插件晚，探测到 `undefined` 后订阅被跳过——所以放进了 `inject`。
- `slots` / `locale`：注册行配置页，并注册配置页的中英文文案。

### 配置页

`plugins.row.config` 槽，key `dsh-ohos-notify#dsh-ohos-notify`（`<包名>#<行 id>`），component 收到 `{ t, view, form }`：

- `form.state`：`{ status, value, revision, writable }`；`form.mutate([{ op: "set", path: [字段], value }], revision)` 保存。
- 本地 draft，只提交改动；`quietMs` 表单显示秒、保存乘 1000（字段名与 YAML 保持毫秒）。
- `view: "summary"` 返回一行摘要。
- 行详情页的「配置」按钮由 DSH 按槽注册自动出现（`plugins.row.config` ledger）。bundle 详情页行上两行同名的 `dsh-ohos-notify`：第一行是行 id、第二行是模块名，不是重复。

### 事件与通知

- 三个触发事件；`subagents` 控制子代理；`quietMs` 按「类型+会话」静默（`lastAt`）；提问/授权后的回合结束用 `attentionAt` 抑制一次；未回答提问 20s 重提醒（`RENOTIFY_MS`，绕过 quietMs），5 分钟 TTL；`seedRunning` 处理重连丢边沿。
- 通知：`new Notification(title, { body, tag, icon: "/favicon.svg", requireInteraction: true, renotify: true })`，`onclick` → `window.focus()` + `ctx.uiWorkspace.openSession(sessionId)`。
- 浏览器弹不了（无 API / `denied` / 请求未授予）→ 标签页标题 `● 标题 · 原标题` 10 秒（`announceFallback`），因为鸿蒙没有宿主原生兜底。

### 前台判定（鸿蒙特殊）

鸿蒙浏览器（ArkWeb）的 `document.hasFocus()` 在页面可见且窗口在前台时也可能返回 `false`（刚加载、切回标签页或窗口恢复后要点了页面内容才变 `true`），所以不能用它做前台判断。实现：

- `document.hidden` / `document.visibilityState`（Page Visibility API）：切标签页、最小化窗口会触发 `visibilitychange`；恢复标签页/窗口同样触发。
- `window` 的 `focus` / `blur` 事件：切到别的应用时触发 `blur`。
- 切回标签页时浏览器把焦点交给自身 chrome 会产生 `focus`→`blur`（约 100–300ms），所以**页面变为可见后的 1 秒内忽略 blur**；`visibleAt` 初始化为 `Date.now()`，刚加载时的一次 focus→blur 也被忽略。
- 局限：浏览器窗口仅被别的窗口盖住、且页面内容从未获得过焦点时，`hidden` 仍为 `false`、也不会收到 blur，无法区分「可见且在前台」。

`isForeground() = 未 hidden && visible && windowFocused`。

### 多标签页协调

同一 origin 的多个 DSH 标签页都会收到同一批 Remote 事件，因此用 `BroadcastChannel("dsh-ohos-notify")` 同步：

- 每个标签页每 2 秒广播 `{ id, visible, at }`；`visibilitychange` 时立即广播；6 秒过期。
- `show()` 里 `deferToOtherTab()`：本页不可见且存在可见的其他标签页 → 不弹（交给可见页决定）；全都不可见时只有 id 最小的标签页弹，避免一条事件弹多条通知。

## 安装与发布

- GitHub 安装：`dsh plugin --profile web add github:vaple/dsh-ohos-notify`。要求仓库根目录即包根（本仓库结构即是），`lib/` 已提交且没有 `prepare` 脚本，所以 pnpm 不会要求批准构建脚本。
- 发布到 npm：`npm publish`（`files` 会带上 `lib`、`src`、`cordis.patch.yml`、`locale`、`icon.svg`、`docs`、`build.mjs`、`scripts`、README、LICENSE）。
- `engines.dsh: "^0.3.0-rc.1"`：只声明验证过的范围；DSH 用运行版本做匹配（`includePrerelease`），0.3.0-rc.1/0.3.0/0.3.x 通过，0.2.x 拒绝。
- **不要**加回 `@deepseek-ai/dsh-*` 的 peerDependencies：DSH 的兼容检查会逐个校验它们（optional 也查），`^0.2.x` 的 peer 会把插件在 0.3 上拒掉。`@deepseek-ai/schemastery` 作为 optional peer 由 DSH 提供，开发时在 devDependencies 里方便 smoke。
- 插件元数据：`locale/*.json` 的 `meta.title/description` 决定插件列表里的文字；详情页没有 `meta.detail` 时回退到根目录 `README.md`。DSH 的 `meta.detail` 只适用于「一张功能预览图」的文档（`docs/DETAIL.md` 里只有一行图片），不放长文本，所以本插件不配。
- 发布前检查：`npm pack --dry-run` 看包内容；`npm run smoke` 必过；改完 `src/` 记得 `npm run build` 并提交 `lib/`。

## 与上游的差异

Fork 自 [mtaech/melon](https://github.com/mtaech/melon) 的 `packages/dsh-browser-notify`（MIT）。差异：

- 删除 Host 原生通知（gdbus/notify-send/osascript、`POST /api/notify`、`child_process`）与 DSH Desktop（Electron）窗口抬升桥接。
- 配置从 Host HTTP 路由改为 `webserver/index-inject` 的页面 global；配置字段改为 volatile 并增加 `plugins.row.config` 图形配置页。
- 浏览器弹不出时用标签页标题兜底，替代已删除的宿主原生兜底。
- 前台判定针对鸿蒙 `hasFocus()` 不可靠的问题改用 visibility + focus/blur；多标签页用 BroadcastChannel 协调。
- 去掉 `catalog:` 依赖写法，独立成包；`engines.dsh`；提交 `lib/`；新增 locale、icon、README 与 docs。
- 其它（子代理区分、提问重提醒、running 种子、quietMs、waterfall 不拦路、点击跳转）保持上游行为。

## 验证记录

- HarmonyOS 7 / MateBook Fold、node v26.x（`process.platform === "openharmony"`）：`npm install` + `npm run build`（esbuild 0.25.12 的 openharmony 二进制）、`npm run smoke` 全过。
- 探针页实测（华为浏览器）：切标签页/最小化 → `visibilitychange` + `hidden:true`；恢复 → `visible`；切到别的应用 → `window blur` 且 `hidden` 仍为 `false`；`document.hasFocus()` 在页面可见且窗口聚焦时仍可能为 `false`，点击页面内容后才变 `true`。
- 全新 DSH 0.3.0-rc.2 profile：`dsh plugin --profile web add`（本地目录与 git URL 两条路径）、启动后 index HTML 含注入的 `__DSH_OHOS_NOTIFY_CONFIG__` 与 `dsh-ohos-notify/client.js` 模块。
- 真机验证：勾选「仅当页面不在前台时通知」后，留在页面不弹、切标签页弹；配置页保存即生效；多标签页只弹一条。
