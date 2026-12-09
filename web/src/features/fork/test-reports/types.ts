import type { SchedulerPool } from '@/types/panel-pools'

export const REPORT_KEY = ['panel', 'fork-test-reports'] as const
export const REPORT_API = '/api/panel/fork/test-reports'
export type Verdict = 'pass' | 'pending' | 'fail' | 'skipped'
export type OutcomeTone = 'pass' | 'warn' | 'error' | 'skipped'
export type PauseOutcome = 'pending' | 'fail' | 'error'
export type PoolOption = Pick<
  SchedulerPool,
  | 'id'
  | 'name'
  | 'slug'
  | 'provider_scope'
  | 'pool_role'
  | 'enabled'
  | 'exclusive_members'
>
type OriginalPool = { id: string; name: string; exists: boolean }
export type PoolTransferState = {
  target_pool_id: string
  target_pool_name: string
  original_pools: OriginalPool[]
}
export type AutoPolicy = {
  action_mode: 'pause' | 'move_pool'
  degraded_pool_id: string | null
  enabled: boolean
  pause_on: PauseOutcome[]
  pause_after: number
  resume_enabled: boolean
  resume_after: number
  revision: string | null
}
export type AutoAction = {
  kind: string
  at: string
  report_id?: number
  threshold?: number
  outcome?: string
  missing_pools?: string[]
  status: 'pending' | 'applied' | 'failed'
}
export type AutoSchedule = {
  policy: AutoPolicy
  pause_streak: number
  resume_streak: number
  paused: boolean
  transferred: boolean
  pool_transfer: PoolTransferState | null
  current_pools: { id: string; name: string }[]
  degraded_pool_name: string | null
  pending_action:
    'hold' | 'release' | 'manual' | 'transfer_pool' | 'restore_pool' | null
  hold: { at: string; threshold: number; outcome: string } | null
  blocked_reason: string | null
  last_action: AutoAction | null
  action_error: string | null
}
export type TestScheduleSummary = {
  enabled: boolean
  managed_by?: 'stagger' | null
  next_run_at: string | null
  parse_error?: boolean
}
export type PromptMode = 'single' | 'pool' | 'dynamic'
export type DynamicPreset =
  'pigeonhole_mix' | 'tactile_cross' | 'tactile_same2' | 'tactile_same3'
export type PromptPoolItem = {
  id?: string
  prompt: string
  contains: string[]
  mode?: 'all' | 'any'
  when_unmatched?: 'pending' | 'fail'
}
export type StaggerConfig = {
  enabled: boolean
  platform: 'anthropic' | 'openai'
  window_minutes: number
  slots_per_minute: number
  scope: 'all' | 'selected'
  vm_ids: string[]
  model: string
  prompt_mode?: PromptMode
  prompt: string
  prompt_pool?: PromptPoolItem[]
  dynamic_preset?: DynamicPreset
  dynamic_when_unmatched?: 'pending' | 'fail'
  max_tokens: number | null
  reasoning_effort: string | null
  skip_cooldown: boolean
  retest_on_recovery: boolean
  retest_jitter_min_sec: number
  retest_jitter_max_sec: number
  timezone: string
  updated_at?: string | null
  revision?: string | null
}
export type StaggerSlotStatus = {
  managed: boolean
  platform: string | null
  window_minutes: number | null
  slots_per_minute: number | null
  next_run_at: string | null
  last_tested_at: string | null
  deferred_retest_at: string | null
  deferred_reason: string | null
  last_skipped_at: string | null
  last_skipped_reason: string | null
  last_skipped_text: string | null
  running: boolean
}
export type AutoDecision = {
  participating: boolean
  reason: string
  outcome?: string
  pause_streak?: number
  resume_streak?: number
  policy_revision?: string
  action: 'pause' | 'resume' | 'transfer_pool' | 'restore_pool' | null
  target_pool_name?: string
  original_pools?: OriginalPool[]
  missing_pools?: string[]
  action_status?: 'pending' | 'applied' | 'failed' | 'skipped'
  action_error?: string | null
  threshold?: number | null
}
export const PAUSE_OUTCOMES: Record<PauseOutcome, string> = {
  pending: '待定',
  fail: '测试不通过',
  error: '发送失败',
}
export const AUTO_ACTIONS: Record<string, string> = {
  transfer_pool: '移入降智分组',
  cancel_pool_transfer: '策略已变更，取消待执行移组',
  restore_pool: '自动移回原分组',
  manual_restore_pool: '人工移回原分组',
  keep_degraded_pool: '留在降智分组，转人工管理',
  manual_pool_change: '分组已被人工修改，重新观察',
  pause: '触发测试停调',
  resume: '解除测试停调',
  release: '人工解除测试停调',
  manual_off: '人工关闭调度',
  manual_on: '人工开启调度，重新观察',
  disable_manual: '停用策略并转人工关闭',
  owner_changed: '归属变更，策略已停用',
}
export const AUTO_REASONS: Record<string, string> = {
  manual_test: '手动测试不参与自动调度',
  skipped: '槽位冷却或不可用，已跳过本次测试',
  disabled: '自动策略未启用',
  stale_test: '测试开始后配置或槽位状态已变化，不参与新策略',
  action_pending: '上一次调度动作尚未完成',
  manual_off: '人工关闭优先，不参与自动开关计数',
  not_ready: '定时测试或判定规则尚未就绪',
  duplicate: '重复结果，不重复计数',
}
export type Rule = {
  enabled: boolean
  contains: string[]
  mode: 'all' | 'any'
  when_unmatched: 'pending' | 'fail'
  revision: string | null
}
export type ReportSummary = {
  id: number
  vm_id: string
  vm_name: string
  platform: string
  source: 'manual' | 'scheduled'
  started_at: string
  model: string
  ok: boolean
  skipped?: boolean
  skip_reason?: string | null
  skip_text?: string | null
  status: number | null
  duration_ms: number
  verdict: Verdict
  reason: string
  text_preview: string | null
  error: string | null
  text_truncated: boolean
  sample_complete: boolean
  stop_reason: string | null
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens: number | null
  automation?: AutoDecision
}
export type Report = Omit<ReportSummary, 'text_preview' | 'reason'> & {
  text: string | null
  request: {
    prompt: string
    prompt_truncated: boolean
    max_tokens: number | null
    reasoning_effort: string | null
  }
  rule: Rule
  evaluation: {
    verdict: Verdict
    reason: string
    matched: string[]
    missing: string[]
  }
}
export type ReportPage = {
  items: ReportSummary[]
  total: number
  limit: number
  offset: number
}
export type SlotOption = {
  id: string
  name?: string | null
  platform?: string | null
  auto_paused?: boolean
  auto_transferred?: boolean
  degraded_pool_id?: string | null
}
export type HistoryEntry = {
  id: number
  started_at: string
  ok: boolean
  verdict: Verdict
  rule_enabled: boolean
  source?: 'manual' | 'scheduled'
  participating?: boolean
  skipped?: boolean
  skip_reason?: string | null
  skip_text?: string | null
}
export type SlotHistory = {
  vm_id: string
  vm_name: string
  platform: string
  latest: ReportSummary | null
  history: HistoryEntry[]
  scheduling: {
    availability_state?: 'available' | 'unavailable'
    restricted?: boolean
    restrict_reasons?: string[]
    unavailable_reasons?: string[]
    schedule_state: 'on' | 'off' | 'unschedulable' | 'restricted'
    restriction_reason: string | null
    restriction_text: string | null
    restriction_until: number | null
    unschedulable_text: string | null
    schedule_off: boolean
    schedulable: boolean
    status: string | null
  }
  automatic: AutoSchedule
  test_schedule: TestScheduleSummary
  stagger?: StaggerSlotStatus | null
}

// Color semantics: green=pass, yellow=test fail/pending, red=send failure, gray=skipped.
export function testOutcome(
  item: Pick<
    HistoryEntry,
    'ok' | 'verdict' | 'rule_enabled' | 'skipped' | 'skip_text' | 'skip_reason'
  >
): { tone: OutcomeTone; label: string } {
  if (item.skipped || item.verdict === 'skipped') {
    return {
      tone: 'skipped',
      label:
        item.skip_text ||
        (item.skip_reason ? `已跳过（${item.skip_reason}）` : '已跳过'),
    }
  }
  if (!item.ok) return { tone: 'error', label: '发送失败' }
  if (!item.rule_enabled) return { tone: 'pass', label: '调用成功' }
  return {
    tone: item.verdict === 'pass' ? 'pass' : 'warn',
    label:
      item.verdict === 'pass'
        ? '测试通过'
        : item.verdict === 'fail'
          ? '测试不通过'
          : '待定',
  }
}

export const VERDICTS: Record<Verdict, string> = {
  pass: '通过',
  pending: '待定',
  fail: '不通过',
  skipped: '已跳过',
}
export const REASONS: Record<string, string> = {
  matched: '符合字符串规则',
  unmatched: '未满足字符串规则',
  no_rule: '未启用规则',
  skipped: '槽位冷却、凭证失效或不可调度，已跳过',
  execution_error: '发送失败，不能判断回答质量',
  incomplete_sample: '样本不完整，不能据此判失败',
  empty_answer: '没有可见正文',
}
