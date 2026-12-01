# Codex 账号额度故障转移与后台记忆调度

## 线上现象

2026-11-30 18:15 至 18:18（新加坡时间）的 7 条额度失败落在同一账号，其中 6 条带相同会话标识。失败请求只尝试了一个槽位，客户端没有收到首字节。Codex kernel 把 WebSocket 首个错误事件包装成 HTTP 400 和 `upstream_status`，原始回执保留了 `stage=websocket_first_event` 和 `type=usage_limit_reached`。旧逻辑将它当作普通 400，错过了账号冷却和本次请求的换号机会。部分历史请求体已截断，无法逐条还原其上下文是否可迁移。

另一次 `session_queue_timeout` 发生在等待显式会话锁满 60 秒后，尚未开始推理。同一会话曾混用交互和记忆整理请求。旧日志无法确定当次持锁者。

## 额度用尽时

vm2api 按 Codex 结构化错误识别账号额度拒绝，保留每次尝试的原始状态。收到明确拒绝后，立即记录该槽位的限用状态，通知 Rust 调度器。上游给出额度窗口或 `Retry-After` 时采用重置时间，并保留已有的更长冷却。没有重置时刻时，槽位先暂避 60 秒，Rust 继续使用既有冷却阶梯。

- 首个账号在输出前拒绝，且请求带有可迁移的完整输入时，调度器在原请求内排除已尝试槽位，按原有权限、模型和重试预算选择其他可用账号。新账号成功后提交会话亲和，下一轮可沿用新账号。流式客户端只收到成功尝试的事件。
- 已输出、执行结果不确定、指定槽位、依赖旧账号的响应 ID、会话状态、文件或加密历史等情况下，仍处理账号冷却，保留请求的重放边界。普通 400 文案里出现相同英文不会触发本次识别。
- 在预算内没有可用账号接手时，未提交的请求返回 `429 usage_limit_reached`。已有的跨渠道重试仍由 vm2api 的响应提示和 new-api 的渠道策略决定。

## Codex 记忆整理请求

所有处理 Codex Responses 的账号池默认启用，包括新建池和未绑定具体池时使用的虚拟池。请求须为带明确会话标识、附完整输入的 Responses 请求，且 `x-codex-turn-metadata` 同时含 `request_kind=memory` 和 `thread_source=memory_consolidation`。依赖上游状态或人工固定槽位的请求沿用原会话。分流沿用原请求的账号授权、降级目标及回退规则。

识别出的后台任务使用独立上游会话和缓存键，每个调度入口池同时最多放行 1 个后台任务。可信降级以降级目标作为入口池，回退沿用入口池的队列。不同入口池可同时处理后台任务。每个槽位为前台预留 1 个并发位置。例如槽位上限为 3，已占 2 个位置时不再接后台任务；上限为 1 的槽位只接前台。前台仍遵守原会话 FIFO。长前台请求之间仍可能相互等待，持续繁忙时后台也可能超时。

## 在哪里查

打开 **vm2api → 日志 → 请求详情 → 原始数据 → 链路元数据**。可使用 new-api 的关联请求 ID 在 vm2api 定位执行。下面的明细来自 Debug 记录，历史普通日志无法补出这些字段。

| 字段 | 用途 |
| --- | --- |
| `codex_vm_timing.attempts[]` | 按顺序查看槽位、kernel 原始状态、`upstream_error` 和客户端首次写入时间。 |
| `attempts[].account_quota`（位于 `codex_vm_timing` 下） | `limited_until` 是槽位记录的冷却时刻。`action=switched` 表示已选到替代槽位，后一次结果见下一条 attempt。`committed`、`state_bound`、`unsafe_to_replay`、`exhausted` 分别表示已提交、输入依赖原状态、缺少安全重放条件、未获替代槽位。 |
| `codex_history.work_class` | `memory` 为已分流的后台记忆，`interactive_or_unclassified` 为其他请求。 |
| `codex_history.session_gate_wait_ms` | 成功获取租约前在 FIFO 中实际等待的时间。 |
| `codex_history.acquire_elapsed_ms`、`gate_holder` | FIFO 超时时记录获取租约总耗时；若当时仍能定位持锁者，记录其工作类别、已持锁毫秒数和内部调度请求 ID。 |

排查持锁请求时，以超时记录里的 `gate_holder.scheduler_request_id` 匹配另一条 Debug 记录的 `codex_history.scheduler_request_id`。以下 PostgreSQL 查询使用窄时间段，参数依次为 UTC ISO 起止时间和持锁者调度 ID。

```sql
SELECT request_id, ts
FROM request_log_debug
WHERE ts >= $1 AND ts < $2
  AND record_json::jsonb #>> '{hop_meta,codex_history,scheduler_request_id}' = $3
ORDER BY ts;
```

上线后按相同时段和相近负载分别对比前台 FIFO 等待和首字时间的 P95、前台与后台各自的 FIFO 超时率。对额度事件同时统计成功接手、耗尽重试预算、无法重放的次数，抽查下一轮实际命中的槽位。评估后台积压时可结合调度器队列深度和等待时长。

## 验证与回退

Linux 隔离回环使用真实 Codex kernel、Rust 调度器、两个本地测试账号及模拟上游。测试先建立会话粘性，再发送真实 WebSocket 错误首帧，检查同一次客户端调用经过两个不同槽位并成功，下一轮直接命中替代槽位。后台测试持续占用一个记忆任务，验证同会话前台可完成，第二个后台请求按队列超时且没有发到上游，释放后可重新取得租约。定向测试另覆盖流式首包、已提交、悬空的工具调用、结果不确定和全池额度不足。

部署单元包含 Node 控制面及对应的 `kin-scheduler`。可在 vm2api 控制面设置 `VM2API_CODEX_MEMORY_LANE=0` 并重启以恢复原 FIFO 策略，额度修复仍生效。整批回退使用上一个已验证的镜像。本次无数据库迁移。
