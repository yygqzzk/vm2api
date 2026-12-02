# Codex 账号额度故障转移与 400/429 重试策略

## 背景与线上现象

1. **WS 首帧额度/限流/5xx 被包装为 HTTP 400**：Codex kernel 将上游 WebSocket 首个错误事件包装成 HTTP `400` + `upstream_status`，原始回执保留 `stage=websocket_first_event` 与真实 `type`/`code`。此外旧版 `quotaReplayBlocked` / `stateBound` 将携带 `x-codex-turn-state` 或 `reasoning.encrypted_content` 的多轮全量请求一律判为不可迁移，导致账号额度耗尽时跳过池内换号且向 `new-api` 返回 `X-Vm2api-Retry: never`。
2. **`websocket_connection_limit_reached`（400）**：上游 WebSocket 连接达 60 分钟上限时返回 HTTP 400，原逻辑直接报 400 给客户端，既不在池内换号，也会触发 `new-api` 遇到 400 停止外层重试。
3. **同会话 FIFO 排队超时（`session_queue_timeout`）与池准入拒绝**：未触发上游执行即返回 429，原 `POOL_ADMISSION_ERRORS` 未包含 `session_queue_timeout` / `session_queue_full` / `session_node_busy`，导致 `new-api` 收到 `never`。

## 当前处理策略（v1.5.014 合并后）

- **保持上游调度核心与默认配置零改动**：`scheduler/`、`scheduler-runtime.mjs` 与 `src/config/routing.json` 完整对齐上游 `v1.5.014`，已移除 `memoryLane`（`VM2API_CODEX_MEMORY_LANE`）、`CodexHistory` 自动增量 WS 续接以及 `quotaReplayBlocked` 拦截；出站仅针对原生流式 `/v1/responses` 保留 `codex-early-sse`（`forwardLifecycle`，不加固定缓冲延时），并可通过上游已有的 `client_first_write_ms` 与 `first_release_type` 观测实际首包释放；入站保留 `stripIncompatibleCodexMessageIds`、WS 首帧结构化错误归一、切槽剥离 `x-codex-turn-state`、`websocket_connection_limit_reached` 传输层跨号转移与外层 `new-api` 网关重试头。
- **WS 首帧结构化错误归一**：`normalizeCodexWsFirstEventError` 在 `classifyCodexFailure` 与 `ingestCodexHop` 之前运行，仅依据结构化错误码和 `upstreamError.stage === 'websocket_first_event'` 识别（不匹配普通 400 文案）：
  - `usage_limit_reached` / `insufficient_quota` → 归一为 `429`（标记 `accountQuotaRejected: true`），记录账号冷却并传递 `retry_after_sec`，随后由 `classifyCodexFailure` + `switchCodexNode` 在当前请求内自动换号。
  - `rate_limit_exceeded` / `too_many_requests`（或 WS `status === 429`）→ 归一为 `429` 并自动冷却换号。
  - WS 首帧 `server_error` / `internal_error` / `overloaded` / `service_unavailable` 或 `status >= 500` → 归一为 `500–599`（默认 `503`），触发同账号重试与跨号故障转移。
  - `websocket_connection_limit_reached` → 在 `classifyCodexFailure` 中视为可跨号转移的 `transport` 错误（不冷却原账号）；若所有可用槽位均失败且未向客户端输出，对外按 `503`（非诊断用户按 `rewriteClient503To429` 重写为 `429`）并携带 `X-Vm2api-Retry: next-channel`。
- **跨槽切换剥离 `x-codex-turn-state`**：在 `switches > 0 || activeStoodIn` 时从出站请求头删除 `x-codex-turn-state`，避免新槽位继承旧槽位状态令牌；`stateBound` 仅包含 `previous_response_id` 与管理员 pin，不再因 `x-codex-turn-state` 或 `reasoning.encrypted_content` 阻塞池内换号或外层重试。
- **准入阶段外层重试**：`POOL_ADMISSION_ERRORS` 新增 `session_queue_timeout`、`session_queue_full`、`session_node_busy`、`pool_overloaded`、`no_capacity`，在未锁定 `previous_response_id` / `pin` 时向 `new-api` 发出 `X-Vm2api-Retry: next-channel`。若希望 Codex Desktop 同会话无状态子代理并发请求不排队，可在面板路由配置开启上游 v1.5.013 新增的 `routing.codex.skip_session_gate: true`（默认 `false`）。
- **外部非 VM 渠道回退**：若已确认账号额度拒绝且请求可迁移，但调度器在换号时返回 `scheduler_unavailable`，HTTP 429 保留 `X-Vm2api-Retry: never` 与 `X-Vm2api-Fallback: non-vm-channel`。

## 排查与验证

- 打开 **vm2api → 日志 → 请求详情 → 原始数据 → 链路元数据** 查看 `codex_vm_timing.attempts[]`（含每次尝试的槽位、`status`、`upstream_error`、`account_quota.action` 与 `client_first_write_ms`）。
- 单元测试覆盖：`test/unit/handle-codex-reliability.test.mjs`、`test/unit/codex-slot-pool.test.mjs`、`test/unit/gateway-retry.test.mjs`、`test/unit/handle-codex.test.mjs`。
