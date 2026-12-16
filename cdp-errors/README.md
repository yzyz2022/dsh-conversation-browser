# CDP 报错记录

使用说明见 [README.zh.md](../README.zh.md)，英文概览见 [README.md](../README.md)。

这个目录由 `dsh-conversation-browser` 自动写入，每次 `cdp_*` 工具报错时生成/追加一份 JSON。没有报错时不会生成文件。

## 文件怎么分组

- 每个文件叫 `incident-<时间>.json`，代表一次“事故”。
- **从第一条报错开始，24 小时以内的报错都追加到同一个文件**；超过 24 小时后的下一条报错会新建一个文件。
- 旧文件不会自动删除。需要清理时直接删 `incident-*.json` 即可。

## 文件里有什么

每条 `errors[]` 记录包含：

- `tool`：工具名、调用 ID、turn/step、调用参数（`arguments`）。
- `result` 和 `error`：工具返回的原始文本/结构化结果、报错类型与消息。
- `session`、`userRequest`：所在对话、标题，以及报错前最近一条真实用户请求。
- `thoughtBefore`：发起这次调用的那一步模型输出——包括推理内容（`reasoning`）、可见回复（`text`）和同一步的工具调用。
- `thoughtAfter`：收到报错后，同一 turn 内下一步模型输出；通常会在下一条助手消息产生后自动补上。如果那个 turn 直接结束，会标为 `unavailable` 并说明原因。
- `browser`：解析到的调试主机/端口。

会记录的情况包括：工具抛出的错误、`cdp_batch` 返回 `ok:false`、`cdp_start` 返回 `running:false`、`cdp_close` 有标签页关闭失败。`cdp_assert` / `assert` 步骤中正常的断言失败不算工具报错，不记录。

长文本会截断，并带 `…[truncated ...]` 标记，避免文件无限膨胀。截断上限为每段 40000 字符，可在 `dsh/error-log.js` 的 `DEFAULT_MAX_CHARS` 调整。

## 提交给 AI 分析

把最新的 `incident-*.json` 整个文件（或其中 `errors[]`）交给 AI 即可，建议附上：

> 这是 DSH 的 dsh-conversation-browser 插件的 CDP 报错记录。请分析每次报错的根因、是否由插件实现问题导致，并给出可落地的修复建议。

注意：文件里包含工具调用参数、报错文本、当前对话的用户请求和模型推理内容；分享前请自行检查是否需要删减敏感信息。
