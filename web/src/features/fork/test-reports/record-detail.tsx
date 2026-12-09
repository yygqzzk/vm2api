import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { fmtExpiresAt, fmtMs } from '@/lib/format'
import { QueryGate } from '@/components/query-gate'
import {
  REPORT_API,
  REPORT_KEY,
  REASONS,
  VERDICTS,
  AUTO_ACTIONS,
  AUTO_REASONS,
  testOutcome,
  type Report,
} from './types'

export function ReportBody({ item }: { item: Report }) {
  const outcome = testOutcome({ ...item, rule_enabled: item.rule.enabled })
  const isSkipped = Boolean(item.skipped || item.verdict === 'skipped')
  return (
    <div className='space-y-3 rounded-md border p-3 text-sm'>
      <p className='font-medium'>
        {item.vm_name} · {item.model} · {fmtExpiresAt(item.started_at)}
      </p>
      <p className='font-medium'>
        {outcome.label}
        {isSkipped ? '' : ` · ${fmtMs(item.duration_ms)}`}
      </p>
      <p className='text-xs text-muted-foreground'>
        {isSkipped
          ? `未发送请求 · ${item.skip_text || item.skip_reason || '槽位不满足测试准入条件'}`
          : `发送${item.ok ? '成功' : '失败'}${
              item.rule.enabled
                ? ` · 测试${VERDICTS[item.verdict]} · ${REASONS[item.evaluation.reason] || item.evaluation.reason}`
                : ' · 本次未启用匹配规则，仅判断发送是否成功'
            }`}
      </p>
      {item.error ? (
        <p className='break-words text-destructive'>{item.error}</p>
      ) : null}
      {isSkipped ? (
        <p className='text-muted-foreground'>
          本次未发起实际请求（{item.skip_reason || 'skipped'}
          ），未消耗额度，也不计入自动停调计数。
        </p>
      ) : item.text ? (
        <pre className='max-h-64 overflow-auto rounded bg-muted p-3 font-sans break-words whitespace-pre-wrap'>
          {item.text}
        </pre>
      ) : (
        <p className='text-muted-foreground'>未返回可见正文</p>
      )}
      {item.text_truncated ? (
        <p className='text-xs text-muted-foreground'>
          展示正文仅留存前 2000 字符；规则已在展示截断前评估。
        </p>
      ) : null}
      {item.evaluation.matched.length ? (
        <p className='break-words'>
          命中：{item.evaluation.matched.join('、')}
        </p>
      ) : null}
      {item.evaluation.missing.length ? (
        <p className='break-words'>
          未命中：{item.evaluation.missing.join('、')}
        </p>
      ) : null}
      {item.automation ? (
        <div className='space-y-1 rounded-lg border border-dashed bg-muted/30 p-3 text-xs'>
          <p className='font-medium'>调度影响</p>
          {item.automation.participating ? (
            <>
              <p>
                本次纳入定时测试策略 · 停调连续计数{' '}
                {item.automation.pause_streak ?? 0} · 恢复连续计数{' '}
                {item.automation.resume_streak ?? 0}
              </p>
              <p>
                {item.automation.action
                  ? `${AUTO_ACTIONS[item.automation.action]}：达到连续 ${item.automation.threshold} 次`
                  : '尚未达到切换条件，保持现有调度状态'}
              </p>
              {item.automation.action ? (
                <p>
                  执行状态：
                  {item.automation.action_status === 'applied'
                    ? '已完成'
                    : item.automation.action_status === 'failed'
                      ? '执行失败'
                      : item.automation.action_status === 'skipped'
                        ? '已由人工接管'
                        : '等待执行 / 以当前槽位状态为准'}
                </p>
              ) : null}
              {item.automation.target_pool_name && (
                <p>
                  降智分组：{item.automation.target_pool_name} · 原分组：
                  {item.automation.original_pools
                    ?.map((p) => (p.exists ? p.name : `${p.name}（已删除）`))
                    .join('、') || '无'}
                </p>
              )}
              {item.automation.action_error ? (
                <p className='text-destructive'>
                  {item.automation.action_error}
                </p>
              ) : null}
              <p className='break-all text-muted-foreground'>
                策略版本：{item.automation.policy_revision}
              </p>
            </>
          ) : (
            <p className='text-muted-foreground'>
              {AUTO_REASONS[item.automation.reason] || '本次未参与自动调度'}
            </p>
          )}
        </div>
      ) : null}
      <details>
        <summary className='cursor-pointer'>
          调用指标、测试参数与规则快照
        </summary>
        <p className='mt-2 text-xs text-muted-foreground'>
          HTTP {item.status ?? '—'} · stop: {item.stop_reason || '—'} · 输入{' '}
          {item.input_tokens ?? '—'} / 输出 {item.output_tokens ?? '—'} /
          缓存读取 {item.cache_read_tokens ?? '—'}
        </p>
        <p className='mt-2 text-xs text-muted-foreground'>
          来源：{item.source === 'scheduled' ? '定时' : '手动'} · token 上限{' '}
          {item.request.max_tokens ?? '—'} · effort{' '}
          {item.request.reasoning_effort || '—'}
        </p>
        <pre className='mt-2 max-h-40 overflow-auto break-words whitespace-pre-wrap'>
          {item.request.prompt || '（使用测试默认 Prompt）'}
        </pre>
        {item.request.prompt_truncated ? (
          <p className='text-xs text-muted-foreground'>
            Prompt 快照仅留存前 16000 字符，已截断。
          </p>
        ) : null}
        <p>
          规则：
          {item.rule.enabled
            ? item.rule.mode === 'all'
              ? '全部包含'
              : '任意包含'
            : '未启用'}
          ；未满足时{VERDICTS[item.rule.when_unmatched]}
        </p>
        {item.rule.contains.length ? (
          <ul className='list-inside list-disc break-words'>
            {item.rule.contains.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        ) : null}
        <p className='text-xs text-muted-foreground'>
          规则版本：{item.rule.revision || '无'}
          。这是该次执行的快照，不随当前规则变化。
        </p>
      </details>
    </div>
  )
}

export function ReportDetail({ id }: { id: number }) {
  const query = useQuery({
    queryKey: [...REPORT_KEY, 'detail', id],
    queryFn: ({ signal }) =>
      api<{ item: Report }>(`${REPORT_API}/${id}`, { signal }),
    retry: false,
  })
  return (
    <QueryGate
      loading={query.isLoading}
      error={query.error}
      skeleton={<p>加载记录…</p>}
    >
      {query.data ? <ReportBody item={query.data.item} /> : null}
    </QueryGate>
  )
}
