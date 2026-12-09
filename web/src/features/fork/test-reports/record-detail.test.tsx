import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ReportBody } from './record-detail'
import type { Report } from './types'

const report: Report = {
  id: 1,
  vm_id: 'vm-01',
  vm_name: 'GPT 测试槽',
  platform: 'openai',
  source: 'manual',
  started_at: '2026-10-29T00:00:00.000Z',
  model: 'gpt-test',
  ok: true,
  status: 200,
  duration_ms: 20,
  verdict: 'pass',
  text: '<script>not executed</script>',
  text_truncated: true,
  sample_complete: true,
  error: null,
  stop_reason: 'completed',
  input_tokens: 0,
  output_tokens: 3,
  cache_read_tokens: null,
  request: {
    prompt: 'original question',
    prompt_truncated: true,
    max_tokens: null,
    reasoning_effort: 'high',
  },
  rule: {
    enabled: true,
    contains: ['expected answer'],
    mode: 'all',
    when_unmatched: 'pending',
    revision: 'original-rule-version',
  },
  evaluation: {
    verdict: 'pass',
    reason: 'matched',
    matched: ['expected answer'],
    missing: [],
  },
}

describe('test report detail', () => {
  it('renders escaped output and immutable request/rule evidence separately from execution success', () => {
    const html = renderToStaticMarkup(<ReportBody item={report} />)
    expect(html).toContain('&lt;script&gt;')
    expect(html).not.toContain('<script>')
    expect(html).toContain('发送成功')
    expect(html).toContain('测试通过')
    expect(html).toContain('original question')
    expect(html).toContain('original-rule-version')
    expect(html).toContain('命中：expected answer')
    expect(html).toContain('展示截断前评估')
    expect(html).toContain('Prompt 快照仅留存前 16000 字符，已截断')
    expect(html).toContain('输入 0 / 输出 3 / 缓存读取 —')
  })
  it('displays a failed content assertion without falsely showing a transport error', () => {
    const html = renderToStaticMarkup(
      <ReportBody
        item={{
          ...report,
          verdict: 'fail',
          evaluation: {
            verdict: 'fail',
            reason: 'unmatched',
            matched: [],
            missing: ['expected answer'],
          },
        }}
      />
    )
    expect(html).toContain('发送成功')
    expect(html).toContain('测试不通过')
    expect(html).toContain('未命中：expected answer')
  })
  it('shows invocation success, not pending content, when the captured rule was disabled', () => {
    const html = renderToStaticMarkup(
      <ReportBody
        item={{
          ...report,
          verdict: 'pending',
          rule: { ...report.rule, enabled: false },
        }}
      />
    )
    expect(html).toContain('调用成功')
    expect(html).toContain('本次未启用匹配规则')
    expect(html).not.toContain('测试待定')
  })
  it('shows automation evidence separately and never claims an unsuccessful action was applied', () => {
    const html = renderToStaticMarkup(
      <ReportBody
        item={{
          ...report,
          automation: {
            participating: true,
            reason: 'counted',
            outcome: 'pending',
            pause_streak: 3,
            resume_streak: 0,
            policy_revision: 'policy-one',
            action: 'pause',
            threshold: 3,
            action_status: 'failed',
            action_error: '写入失败',
          },
        }}
      />
    )
    expect(html).toContain('调度影响')
    expect(html).toContain('达到连续 3 次')
    expect(html).toContain('执行失败')
    expect(html).toContain('写入失败')
    expect(html).toContain('policy-one')
    const ignored = renderToStaticMarkup(
      <ReportBody
        item={{
          ...report,
          automation: {
            participating: false,
            reason: 'manual_test',
            action: null,
          },
        }}
      />
    )
    expect(ignored).toContain('手动测试不参与自动调度')
    expect(renderToStaticMarkup(<ReportBody item={report} />)).not.toContain(
      '调度影响'
    )
  })
  it('does not equate incomplete output or network errors with degraded account ability', () => {
    const html = renderToStaticMarkup(
      <ReportBody
        item={{
          ...report,
          ok: false,
          status: 0,
          verdict: 'pending',
          text: null,
          text_truncated: false,
          sample_complete: false,
          error: 'timeout',
          evaluation: {
            verdict: 'pending',
            reason: 'execution_error',
            matched: [],
            missing: [],
          },
        }}
      />
    )
    expect(html).toContain('发送失败')
    expect(html).toContain('测试待定')
    expect(html).toContain('不能判断回答质量')
    expect(html).toContain('timeout')
    expect(html).not.toContain('确认降智')
  })
  it('renders pre-flight skipped records cleanly', () => {
    const html = renderToStaticMarkup(
      <ReportBody
        item={{
          ...report,
          ok: false,
          skipped: true,
          skip_reason: 'oauth_invalid:oauth_revoked',
          skip_text: 'OAuth 凭证失效（oauth_revoked）',
          status: null,
          duration_ms: 0,
          verdict: 'skipped',
          text: null,
          text_truncated: false,
          sample_complete: false,
          evaluation: {
            verdict: 'skipped',
            reason: 'skipped',
            matched: [],
            missing: [],
          },
        }}
      />
    )
    expect(html).toContain('OAuth 凭证失效（oauth_revoked）')
    expect(html).toContain('未发送请求')
    expect(html).toContain('未消耗额度')
  })
})

it('shows the target and the surviving and deleted original pools from this report', () => {
  const html = renderToStaticMarkup(
    <ReportBody
      item={{
        ...report,
        automation: {
          participating: true,
          reason: 'counted',
          action: 'restore_pool',
          action_status: 'applied',
          threshold: 2,
          target_pool_name: '降智组',
          original_pools: [
            { id: 'a', name: '主池', exists: true },
            { id: 'b', name: '备池', exists: false },
          ],
        },
      }}
    />
  )
  for (const label of [
    '自动移回原分组',
    '降智组',
    '主池',
    '备池（已删除）',
    '已完成',
  ])
    expect(html).toContain(label)
})
