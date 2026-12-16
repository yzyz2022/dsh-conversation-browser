# DSH 对话浏览器

[English](README.md) | 中文

本仓库基于 [zaiwenJ/dsh-cdp-browser](https://github.com/zaiwenJ/dsh-cdp-browser) 大幅改写，通过 Chrome DevTools Protocol（CDP）为 **DeepSeek Harness（DSH）** 的每个对话启动并驱动独立的 Chrome/Edge 浏览器。

每个对话都可以按需拥有自己的浏览器：独立的 Chrome 配置目录、调试端口和标记页。插件提供 8 个 `cdp_*` 工具，输入框工具栏还有一个只监测当前对话的 CDP 按钮。无需审批，不需要视觉模型，没有 npm 依赖，也不需要构建。

## 主要功能

- **默认每个对话一个浏览器**：Cookie、localStorage、登录状态和窗口焦点互相隔离。旧端口如果已经被别的浏览器占用，会因为找不到当前对话的标记页而被拒绝。
- **工具栏按钮就是状态入口**：按钮显示当前对话的状态（`启动 CDP` / `CDP 已开` 或英文 `Start CDP` / `CDP on`），点击即可启动当前对话的浏览器。没有启动弹窗。
- **浏览器工具**：打开页面、执行页面 JS、截图、点击/填写、读取页面文本、抓取可访问性树，以及像素/CSS/DOM/JS 断言。
- **省 token 的工作流**：`cdp_batch` 一次调用在一个标签页上执行多步操作；`cdp_eval { file, args }` 可以运行保存好的 JS 脚本。
- **标签页按对话隔离**：同一个浏览器里，标签页归属于打开或接管它的对话；其他对话的标签页默认隐藏，只有显式传 `allSessions:true` 才会出现。
- **默认窗口标题跟随对话标题**：内部标记页会使用当前对话的标题，并在对话改名或生成新标题后同步更新，所以刚启动的浏览器窗口会显示对话名，而不是通用的标记标题。
- **CDP 报错记录**：报错会连同调用参数、返回结果、最近的用户请求和报错前后的模型步骤写入 `cdp-errors/incident-*.json`；24 小时内的报错归为同一份文件，方便提交给 AI 分析。
- **适合 Harness 沙箱**：工具本身只是 Node 内置的 HTTP + WebSocket I/O；插件唯一启动的进程是 `start-cdp.bat`，且只会在明确点击按钮或调用 `cdp_start` 时启动。

## 环境要求

- 支持插件/Bundle 的 DeepSeek Harness。
- Node.js 22 或更高版本。
- Chrome 或 Edge。
- **Windows**：插件自带的 `start-cdp.bat` 启动器是 Windows 专用的。CDP 工具仍然可以通过显式 `port` 连接手动启动的浏览器，但独立浏览器的自动启动只支持 Windows。
- 无 npm 依赖，无构建步骤。

## 安装

从 GitHub 安装：

```sh
dsh plugin --profile <profile> add github:yzyz2022/dsh-conversation-browser
```

把 `<profile>` 换成你的 DSH profile 名称（例如 `web`、`desktop` 或自定义 profile）。安装后在插件页确认 `dsh-conversation-browser` 已启用；DSH 可能会要求重新组合或重启 profile。

在 DSH Web/桌面界面中，也可以使用 **Plugins → Add plugin** 安装本地目录。本地安装会链接该目录，修改文件后重新组合 profile 即可生效。

安装完成后，对话中会多出 `cdp_*` 工具，输入框工具栏会多一个只属于当前对话的 CDP 按钮。

## 快速开始

1. 打开一个对话，点击 **启动 CDP**，或者调用 `cdp_start`。当前对话会拥有自己的浏览器；浏览器在屏幕外启动，只打开一个内部标记页。
   标记页默认使用当前对话的标题。
2. 调用 `cdp_status`，确认 `ready: true`。
3. 打开页面并操作：

```text
cdp_open   { "url": "http://localhost:5173/" }
cdp_eval   { "expression": "document.title" }
cdp_assert { "checks": [{ "name": "title", "type": "dom", "selector": "h1", "text": "Dashboard" }] }
```

浏览器故意停在屏幕外，不会打开 DSH GUI，也不会弹到前台；读取、点击和截图都不需要先让它获得焦点。

## 工具

| 工具           | 用途                                                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `cdp_status` | 从这里开始。列出当前对话的标签页和浏览器版本；`ready:true` 表示浏览器已经启动，即使当前只有内部标记页。                              |
| `cdp_open`   | 打开或复用当前对话拥有的标签页；遇到 DSH 登录页时会注入浏览器会话 Cookie。                                                             |
| `cdp_batch`  | 一次调用在一个标签页上执行多步操作：eval、click、fill、type、press、hover、goto、reload、wait、waitFor、read、snapshot、assert、shot。 |
| `cdp_eval`   | 按控制台语义执行 JavaScript；也可以用`file` + `args` 运行保存好的 JS 脚本。                                                        |
| `cdp_shot`   | 保存视口或整页 PNG，返回`{path,width,height,bytes}`。                                                                                |
| `cdp_assert` | 执行像素、CSS、DOM、JS 断言，支持点击和等待步骤。                                                                                      |
| `cdp_close`  | 按 URL 或 target id 关闭当前对话的标签页，支持`keep` 和 `dryRun`。                                                                 |
| `cdp_start`  | 通过`start-cdp.bat` 启动当前对话的浏览器，并等待通过标记页验证的端口。                                                               |

每个工具的完整参数说明都写在其工具描述中，模型可以直接看到。批量示例、断言格式、脚本 API 和开发调试流程见[详细使用文档](docs/USAGE.md)（目前为英文）。

## 省 token 吗？

插件是工具式的，不是通用 CLI；`cdp_eval` 只是其中一个工具。它返回紧凑的 `{value,type}`，表达式只挑需要的字段而不是输出整段 HTML/DOM，这是最直接的省 token 方式。`cdp_batch` 可以合并多步操作，保存好的 JS 文件避免重复发送代码，`read`/`snapshot` 比原始页面转储小，`maxChars` 会限制大值。8 个工具的 schema 本身仍有固定的上下文成本。和 `chrome-devtools-cli` 的区别、具体示例见 [docs/TOKEN_EFFICIENCY.md](docs/TOKEN_EFFICIENCY.md)（英文）。

## 对话隔离

- 浏览器身份由 Session id 确定性地派生。Chrome 配置目录位于
  `%LOCALAPPDATA%\dsh-cdp-browser\profiles\<session-hash>`（可以用 `DSH_CDP_STATE_DIR` 修改状态根目录）。状态根目录保留旧的 `dsh-cdp-browser` 名称，这样改名后已有的配置目录和正在运行的浏览器仍能识别。
- Host 每次启动时向系统申请一个空闲的本地端口。端口记录在该配置目录的 `cdp-port.txt` 中，并通过 URL 里带对话令牌的标记页来验证。如果这个端口已经被别的浏览器占用，工具会拒绝它，并提示重启当前对话的浏览器。
- 内部标记页不会出现在 `cdp_status`、目标选择和 `cdp_close` 中。
- 子代理会解析到它所属的顶层对话，共用该对话的浏览器。旁支对话、fork 和 rewind 属于独立 Session，会拥有自己的浏览器。
- 标签页归属保存在 `%LOCALAPPDATA%\dsh-cdp-browser\owners\<host>-<port>.json`，按浏览器端口存放。
- 输入框按钮只轮询当前对话。其他正在运行的 DSH Host/profile 需要各自重载或更新插件。

## 报错日志

每次 `cdp_*` 工具报错时，插件都会把记录追加到插件目录下的 `cdp-errors/`：

```text
<插件目录>/cdp-errors/incident-<UTC 时间>.json
```

- 从一次事故的**第一条报错**开始，24 小时内的报错都会写进同一个文件；超过 `expiresAt` 后的下一条报错会新建文件。旧文件不会自动删除。
- 每条记录包含：工具调用及参数、原始返回/错误、Session 和最近一条用户请求、`thoughtBefore`（发起这次调用的模型步骤）和 `thoughtAfter`（收到报错后同一 turn 内的下一步模型输出）。
- 会记录：工具抛出的错误，以及 `cdp_batch` 的 `ok:false`、`cdp_start` 的 `running:false`、`cdp_close` 的关闭失败。`cdp_assert` 或 batch 中 `assert` 步骤的正常断言失败属于测试结果，不记录。
- 日志包含用户请求和模型推理内容，提交给 AI 前请检查是否需要删减。过长字段会在 40000 字符处截断并留下标记。

更完整的字段说明和提交给 AI 的方法见 [cdp-errors/README.md](cdp-errors/README.md)。

## 配置项

- `config.launcher` 或 `DSH_CDP_LAUNCHER`：启动器路径，默认使用包旁边的 `start-cdp.bat`。
- `DSH_CDP_STATE_DIR`：浏览器状态根目录，默认 `%LOCALAPPDATA%\dsh-cdp-browser`。
- `DSH_CDP_ERROR_DIR`：报错记录目录，默认是插件目录下的 `cdp-errors/`。
- 旧的共享浏览器：不带会话上下文双击 `start-cdp.bat` 仍会在 `127.0.0.1:7311` 启动/复用共享浏览器并打开 DSH GUI。新对话工具默认不使用它；需要时显式传 `port: 7311`。

## 文档

- [使用与参考](docs/USAGE.md)（英文）— 所有工具、批量/脚本细节、断言、定时器、页面导航和开发调试流程。
- [Token 效率与 CLI](docs/TOKEN_EFFICIENCY.md)（英文）— 哪些设计省 token、哪些不省，以及标签页管理 CLI。
- [架构](docs/ARCHITECTURE.md)（英文）— 对话浏览器身份、启动器流程、标签页归属、锁和报错管道。
- [故障排查](docs/TROUBLESHOOTING.md)（英文）— 浏览器、登录、沙箱和定时器常见问题。
- [贡献指南](CONTRIBUTING.md)（英文）— 开发、测试和发布步骤。
- [更新日志](CHANGELOG.md)（英文）— 重要版本变化。
- [报错记录说明](cdp-errors/README.md) — 中文。
- [English README](README.md)。

## 开发

```sh
npm test
# 如果沙箱里的 Node test runner 无法启动子进程：
node test/run-tests.mjs
```

单元测试覆盖浏览器身份/状态、对话标题同步、标签页隔离、归属、文件锁和 CDP 报错分组/捕获。仓库没有构建步骤。

## 许可证

[MIT](LICENSE)
