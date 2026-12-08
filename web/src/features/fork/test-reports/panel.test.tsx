import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { HistoryBlocks } from './panel'
import { testOutcome, type HistoryEntry } from './types'

const entry: HistoryEntry = {
  id: 1,
  started_at: '2026-10-29T00:00:00Z',
  ok: true,
  verdict: 'pending',
  rule_enabled: false,
}

describe('test history colors', () => {
  it('uses invocation success without a rule, regardless of content verdict', () => {
    expect(testOutcome(entry)).toEqual({ tone: 'pass', label: '调用成功' })
    expect(testOutcome({ ...entry, verdict: 'fail' }).tone).toBe('pass')
    expect(testOutcome({ ...entry, ok: false })).toEqual({
      tone: 'error',
      label: '发送失败',
    })
    expect(
      testOutcome({
        ...entry,
        ok: false,
        skipped: true,
        verdict: 'skipped',
        skip_text: 'OAuth 凭证失效',
      })
    ).toEqual({
      tone: 'skipped',
      label: 'OAuth 凭证失效',
    })
  })
  it('maps pass=green, fail/pending=yellow(warn), !ok=red(error), skipped=gray', () => {
    expect(
      testOutcome({ ...entry, rule_enabled: true, verdict: 'pass' }).tone
    ).toBe('pass')
    for (const verdict of ['pending', 'fail'] as const) {
      expect(testOutcome({ ...entry, rule_enabled: true, verdict }).tone).toBe(
        'warn'
      )
      expect(
        testOutcome({ ...entry, rule_enabled: true, ok: false, verdict }).tone
      ).toBe('error')
    }
  })
  it('renders newest-first accessible blocks without inventing empty records', () => {
    const html = renderToStaticMarkup(
      <HistoryBlocks
        items={[
          {
            ...entry,
            id: 4,
            started_at: '2026-10-29T03:00:00Z',
            source: 'manual',
          },
          {
            ...entry,
            id: 3,
            started_at: '2026-10-29T02:00:00Z',
            verdict: 'fail',
            rule_enabled: true,
            source: 'scheduled',
            participating: true,
          },
          { ...entry, id: 2, ok: false },
          {
            ...entry,
            id: 1,
            ok: false,
            skipped: true,
            verdict: 'skipped',
            skip_reason: 'oauth_invalid:oauth_revoked',
            skip_text: 'OAuth 凭证失效（oauth_revoked）',
          },
        ]}
        onSelect={() => {}}
      />
    )
    expect(html.match(/<button/g)).toHaveLength(4)
    expect(html).toContain('bg-emerald-600')
    expect(html).toContain('bg-amber-400')
    expect(html).toContain('bg-rose-600')
    expect(html).toContain('bg-muted text-muted-foreground')
    expect(html.indexOf('调用成功')).toBeLessThan(html.indexOf('测试不通过'))
    expect(html.indexOf('测试不通过')).toBeLessThan(html.indexOf('发送失败'))
    expect(html.indexOf('发送失败')).toBeLessThan(
      html.indexOf('OAuth 凭证失效')
    )
    expect(html).toContain('aria-label=')
    expect(html).toContain('左新右旧')
    expect(html).toContain('手动 · 不参与自动调度')
    expect(html).toContain('定时 · 参与策略计数')
    expect(html).toContain('跳过 · 不参与自动调度')
    const empty = renderToStaticMarkup(
      <HistoryBlocks items={[]} onSelect={() => {}} />
    )
    expect(empty).toContain('尚无测试记录')
    expect(empty).not.toContain('<button')
  })
})
