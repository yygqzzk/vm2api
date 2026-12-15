# Codex 账号额度故障转移与 400/429 重试策略

## 背景与线上现象

1. **WS 首帧额度/限流/5xx 被包装为 HTTP 400**：Codex kernel 将上游 WebSocket 首个错误事件包装成 HTTP `400` + `upstream_status`，原始回执保留 `stage=websocket_first_event` 与真实 `type`/`code`。此外旧版 `quotaReplayBlocked` / `stateBound` 将携带 `x-codex-turn-state` 或 `reasoning.encrypted_content` 的多轮全量请求一律判为不可迁移，导致账号额度耗尽时跳过池内换号且向 `new-api` 返回 `X-Vm2api-Retry: never`。
2. **`websocket_connection_limit_reached`（400）**：上游 WebSocket 连接达 60 分钟上限时返回 HTTP 400，原逻辑直接报 400 给客户端，既不在池内换号，也会触发 `new-api` 遇到 400 停止外层重试。
3. **同会话 FIFO 排队超时（`session_queue_timeout`）与池准入拒绝**：未触发上游执行即返回 429，原 `POOL_ADMISSION_ERRORS` 未包含 `session_queue_timeout` / `session_queue_full` / `session_node_busy`，导致 `new-api` 收到 `never`。

## Responses 历史回放中的 ID

遇到 `400 invalid_id_prefix` 且提示 `input[n].id` 应以 `fc` 开头时，先查看该项的 `type`、`id` 前缀及配对的 `call_id`。这是请求格式问题，切换账号不会纠正历史内容。

HTTP 和 WebSocket 续聊共用 [handle-codex.mjs](../../src/lib/protocol/handle-codex.mjs) 的出站处理。`function_call` 和 `function_call_output` 中的字符串 `id` 若不以 `fc` 开头，网关在第一次发往内核前省略该字段。调用与结果仍通过原来的 `call_id` 配对。合法的 `fc` 前缀、`item_reference` 和自定义工具项保持原有处理方式，原始输入不变。

回归覆盖 [HTTP 长历史](../../test/unit/handle-codex-reliability.test.mjs)、[WebSocket 续聊](../../test/unit/responses-ws.test.mjs) 和[真实内核回环](../../test/unit/codex-kernel-loopback.test.mjs)。

## HTTP 完整历史被自动改写为增量请求

即使客户端提交了完整的 Responses 历史，Codex 内核也可能复用 WebSocket 前缀，只发送 `previous_response_id` 和新增输入。上游无法回放已保存的推理、压缩或工具状态时，可能在首帧返回 HTTP 400 和 `unsupported_persisted_item_context`。排查时核对内核的 `request_mode` 和 `first_event_type`，仅凭模型和思考档位无法判断原因。

Rust 网关和 Node 在首次请求遇到这个错误时，只有确认 WebSocket 增量请求在首帧遭拒、没有生成或交付内容、客户端提供了可独立重放的历史且重试预算充足，才会在同一槽位用完整请求重试一次。重试显式设置 `options.ws_replay = {}`，沿用原模型、思考档位和工具配对。省略这个字段仍会允许内核自动选择前缀。客户端显式续接、单独的历史引用、找不到调用的工具结果、取消及执行状态未知的请求均不走这条恢复路径。

在 Node 日志中查找 `hop_meta.codex_persisted_context_retried`，再对照 `codex_vm_timing.attempts` 的两次请求。Rust 开启请求日志时，首次失败的尝试记录同一错误码和 `retry_same_slot`。回归见[内核回环](../../test/unit/codex-kernel-loopback.test.mjs)和 [Rust 网关集成测试](../../scheduler/crates/gateway-bin/tests/e2e_gateway_integration.rs)。

## 额度与故障转移

- **HTTP Responses 提交与重试**：延迟释放 `response.created`，到首个 `response.output_*` 或正常终态才交付。输出前收到 `server_is_overloaded` 可在预算内重试同号或改选账号。普通调用方在号池耗尽时收到 HTTP 429，允许外层切换时带 `X-Vm2api-Retry: next-channel`。已受理后断线或发生传输超时的请求返回 `outcome-unknown`，显式续接 ID 只发往原账号。
- **计时与原生 WS**：`first_byte_ms` 记录首个上游协议事件，`first_token_ms` 记录首个实际生成输出分片；原生 WS 提前交付有效 response ID 以支持软中断和续接。
- **WS 首帧结构化错误归一**：`normalizeCodexWsFirstEventError` 在 `classifyCodexFailure` 与 `ingestCodexHop` 之前运行，仅依据结构化错误码和 `upstreamError.stage === 'websocket_first_event'` 识别（不匹配普通 400 文案）：
  - `usage_limit_reached` / `insufficient_quota` → 归一为 `429`（标记 `accountQuotaRejected: true`），记录账号冷却并传递 `retry_after_sec`，随后由 `classifyCodexFailure` + `switchCodexNode` 在当前请求内自动换号。
  - `rate_limit_exceeded` / `too_many_requests`（或 WS `status === 429`）→ 归一为 `429` 并自动冷却换号。
  - WS 首帧 `server_error` / `internal_error` / `overloaded` / `service_unavailable` / `service_unavailable_error` / `server_is_overloaded` 或 `status >= 500` → 归一为 `500–599`（默认 `503`），触发同账号重试与跨号故障转移。
  - `websocket_connection_limit_reached` → 在 `classifyCodexFailure` 中视为可跨号转移的 `transport` 错误（不冷却原账号）；若所有可用槽位均失败且未向客户端输出，对外按 `503`（非诊断用户按 `rewriteClient503To429` 重写为 `429`）并携带 `X-Vm2api-Retry: next-channel`。
- **跨槽切换剥离 `x-codex-turn-state`**：在 `switches > 0 || activeStoodIn` 时从出站请求头删除 `x-codex-turn-state`，避免新槽位继承旧槽位状态令牌；`stateBound` 仅包含 `previous_response_id` 与管理员 pin，不再因 `x-codex-turn-state` 或 `reasoning.encrypted_content` 阻塞池内换号或外层重试。
- **准入阶段外层重试**：`POOL_ADMISSION_ERRORS` 新增 `session_queue_timeout`、`session_queue_full`、`session_node_busy`、`pool_overloaded`、`no_capacity`，在未锁定 `previous_response_id` / `pin` 时向 `new-api` 发出 `X-Vm2api-Retry: next-channel`。若希望 Codex Desktop 同会话无状态子代理并发请求不排队，可在面板路由配置开启上游 v1.5.013 新增的 `routing.codex.skip_session_gate: true`（默认 `false`）。
- **外部非 VM 渠道回退**：若已确认账号额度拒绝且请求可迁移，但调度器在换号时返回 `scheduler_unavailable`，HTTP 429 保留 `X-Vm2api-Retry: never` 与 `X-Vm2api-Fallback: non-vm-channel`。

## 排查与验证

- 打开 **vm2api → 日志 → 请求详情 → 原始数据 → 链路元数据** 查看 `codex_vm_timing.attempts[]`（含每次尝试的槽位、`status`、`upstream_error`、`account_quota.action` 与 `client_first_write_ms`）。
- 单元测试覆盖：`test/unit/handle-codex-reliability.test.mjs`、`test/unit/codex-slot-pool.test.mjs`、`test/unit/gateway-retry.test.mjs`、`test/unit/handle-codex.test.mjs`。
