# dsh-ohos-notify

DeepSeek Harness（DSH）的系统通知插件，面向 **鸿蒙 PC**：Agent 结束回合、向你提问或请求工具授权时弹出系统通知，点一下回到对应会话。

已在 HarmonyOS 7 / MateBook Fold 的华为浏览器上实测通过；只要浏览器支持 Web Notification API，其他平台也能用。

> **给谁用的**：在鸿蒙 PC 上用 [HarmonyBrew](https://harmonybrew.atomgit.com/packages/#formula/deepseek-harness) 安装的 DSH（`brew install deepseek-harness`）。这个发行方式目前只提供 `dsh web`——浏览器里打开 Web GUI，没有桌面客户端，也就没有系统通知；本插件就是给它补上系统通知的。

## 功能

- **回合结束**、**Agent 提问**、**工具请求授权**三类通知，点通知回到对应会话
- 区分主 Agent 和子代理（子代理的通知会写明是哪个子代理、属于哪个父会话）
- 默认只在页面不在前台时通知（可关）
- 在插件页里图形化配置：5 个开关 + 同会话同类通知的静默窗口（秒）
- 同一个浏览器开了多个 DSH 标签页时，只由其中一个发通知，不会重复
- 浏览器弹不出通知时，用标签页标题上的 `●` 提醒兜底，不会静默丢掉

## 安装

需要 DSH **0.3.x**（`engines.dsh: ^0.3.0-rc.1`）和一个支持系统通知的浏览器。`dsh plugin` 会调用 `pnpm`，没有的话先装：鸿蒙 PC 上可 `brew install pnpm`，或用 `npm install -g pnpm`。

从 GitHub 安装（安装时会直接使用仓库里已构建好的 `lib/`，无需再构建）：

```bash
dsh plugin --profile web add github:vaple/dsh-ohos-notify
```

也可以装本地目录：

```bash
dsh plugin --profile web add /path/to/dsh-ohos-notify
```

装完**重启 `dsh web`**，在侧栏「插件」里看到「鸿蒙系统通知」即安装成功。

卸载：`dsh plugin --profile web remove dsh-ohos-notify`。

## 配置

侧栏「插件」→「已安装插件」→「鸿蒙系统通知」→ 组件行里的**配置**按钮。保存后立即生效，不需要刷新页面。

| 选项 | 默认 | 说明 |
|---|---|---|
| Agent 提问时通知 | 开 | 提问时弹一条，带问题文本和前三个选项 |
| 工具请求授权时通知 | 开 | 带工具名和授权原因 |
| 回合结束时通知 | 开 | 回合跑完、等你输入时弹 |
| 子代理也通知 | 开 | 关掉后只通知主对话 |
| 仅当页面不在前台时通知 | 开 | 关掉后无论焦点在哪都会弹 |
| 同会话同类通知的静默窗口（秒） | 15 | 同一个会话、同一类通知在这段时间内只弹一次 |

也可以用 profile 的 `cordis.patch.yml` 覆盖：

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- id: dsh-ohos-notify
  config:
    onlyWhenHidden: false   # 不管焦点在哪都弹
    quietMs: 15000          # 静默窗口，单位毫秒
```

## 使用提示与限制

- **通知由页面发出**：DSH 的网页得开着（标签页、窗口或应用被关掉就不会有通知）；也正因如此，鸿蒙上没有「页面关了还能弹」的原生兜底。
- **通知权限**：鸿蒙「浏览器」默认已允许，不弹授权框；其他浏览器第一次会询问，拒绝后收不到通知（可用上面的标签页标题兜底看到提醒）。
- **什么算「不在前台」**：切到别的标签页、最小化浏览器窗口、或切到别的应用。只是被别的窗口盖住、而页面内容从未获得过焦点时，会被当成在前台。切回标签页后要再点一下页面内容，才算恢复「有焦点」。
- **提问/授权优先**：同一会话刚通知过提问或授权，紧随的「回合结束」不再重复弹；未回答的提问每 20 秒会再提醒一次（5 分钟内），你回到该会话即停。
- **多个标签页**：只有其中一个会发通知；全部最小化时也只弹一次。

## 反馈

遇到问题或有建议，请开 [Issue](https://github.com/vaple/dsh-ohos-notify/issues)（附上 DSH 版本、浏览器与操作步骤）。

## 开发与许可证

构建、测试、架构说明见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

MIT，见 [LICENSE](LICENSE)。Fork 自 [mtaech/melon](https://github.com/mtaech/melon) 的 `packages/dsh-browser-notify`（作者 画野 / mtaech）。
