# 人工请求（`human-requests`）

`human-requests` 是一个通用的人工请求模块，实现 BoardLab 的 `module.request-answer@1` 契约。智能体可以在执行需要人动手的操作前，通过 MCP 工具向人发起请求（例如「按下板子上的 RESET 键后选择结果」「插上串口线后确认」），人在 BoardLab 里回答、取消或等待请求超时，答案会返回给发起的智能体。

## 前提条件

本模块需要支持 `module.request-answer@1` 契约的 BoardLab（boardd）。在不支持该契约的旧版 BoardLab 上，模块发出的 `create`、`read` 请求会被拒绝，请先升级 BoardLab。

## 使用方式

1. 在 BoardLab 中安装并启用本模块（官方源里的 `human-requests`，或本地 `boards module import`）。
2. 用 `boards mcp` 连接 MCP 后，模块会提供两个工具：
   - `human_request_action`：请人完成一个物理操作并等待回答。参数：
     - `prompt`（必填）：请人做什么。
     - `choices`（可选）：回答选项列表，人只能从中选择一个；省略时接受任意文本回答。
     - `timeoutMs`（可选）：请求过期时间，1000 到 86400000 毫秒，默认 300000。
     - `waitMs`（可选）：工具等待答案的最长时间，0 到 25000 毫秒，默认 20000（低于 boardd 的 30 秒工具调用超时）。0 表示创建后立即返回请求 id。
   - `human_request_status`：按 `id` 向 boardd 读取请求的最新状态与回答。
3. 人通过 `boards requests` 命令或 BoardLab 网页顶部的请求横幅处理请求（见下文）。

模块配置里的「默认等待时长」「最长等待时长」用于调整 `human_request_action` 的 `waitMs`；模块面板的「查看已跟踪请求」动作列出本模块当前跟踪的请求及其状态。

## 人如何回答

回答和取消只能由人类持有人（`user:<名字>`）操作，智能体不能代替人回答。

- 命令行：

  ```sh
  boards requests list
  boards requests answer <id> 已按下
  boards requests answer <id> --choice 1
  boards requests cancel <id>
  ```

  `boards requests list`（或直接 `boards requests`）列出等待回答的请求；`boards requests answer <id> [回答] [--choice <序号|选项>]` 回答请求，`--choice` 接受选项序号或选项文本，省略回答时单选项请求会自动采用该选项；`boards requests cancel <id>` 取消请求。`<id>` 可以只写能唯一匹配的前缀。

- 网页：有等待回答的请求时，BoardLab 页面顶部会显示请求横幅，列出模块名称（鼠标悬停显示模块 ID）、提示语、到期时间和可选回答；人可以直接点击选项、输入文本回答，或点击「取消请求」。

回答和取消会写入 BoardLab 的历史记录（`module-request-answer` / `module-request-cancel`），记录回答人和请求所属模块。

## 契约与消息

模块进程通过 stdin/stdout 上的 JSON-RPC 2.0 与 boardd 通信：

- 模块向 boardd 发请求：
  - `module.request-answer@1/create`，`params.input` 为 `{ prompt, choices?, timeoutMs }`，返回 `{ id, status, prompt, choices, expiresAt, ... }`。
  - `module.request-answer@1/read`，`params.input` 为 `{ id }`，返回请求当前状态（不存在时为 `null`）。
  - 契约还提供 `module.request-answer@1/cancel`，模块可以取消自己的请求。
- boardd 向模块发通知：`$/moduleRequestChanged`，`params.request` 是状态变化后的请求（`pending`、`answered`、`cancelled`、`expired`）。模块收到终态后结束等待，并更新 `human_request_status` 与「查看已跟踪请求」的结果。网页横幅通过 boardd 的请求接口显示并回答请求，不需要模块转发通知。
- 重启后，模块从 `BOARDS_MODULE_DATA_DIR/requests.json` 读回未结束的请求，逐个调用 `read` 重新同步；已经是终态的直接结束，仍在等待的重新计时。某个 `read` 失败时保留这个 id，下次落盘仍会写入，稍后可用 `human_request_status` 再次查询。

`answered` 带有 `answer` 和 `answeredBy`，`cancelled` 带有 `cancelledBy`，`expired` 表示超过 `expiresAt` 没有回答。`timeoutMs` 到期后 boardd 会发送 `expired` 通知，模块也会在本地到期时调用 `read` 确认最终状态。

模块在内存和 `requests.json` 中跟踪请求：未结束的请求一直保留，已结束（`answered`、`cancelled`、`expired`）且没有调用方在等待的请求只保留最近 64 条，更早的会从跟踪列表和 `requests.json` 中移除；被移除的请求仍保存在 boardd 中，`human_request_status` 调用 `read` 仍可查到。

## 测试

`node --test tools/human/test.mjs` 会把模块作为子进程启动，另一端扮演 boardd，检查模块发出的 `create` / `read` 参数、`answered` / `cancelled` / `expired` 通知处理、本地超时后的 `read`、重启后重新读取未结束请求（包括 `read` 失败或仍为 `pending` 时保留 id），以及已结束请求的清理与 `requests.json` 上限。
