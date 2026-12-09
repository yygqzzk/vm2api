import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { policyFormError } from './auto-schedule-editor'
import {
  AutoScheduleProgress,
  ScheduleBadge,
  slotScheduleStatus,
} from './schedule-status'
import type { SlotHistory } from './types'

const row: SlotHistory = {
  vm_id: 'vm-01',
  vm_name: 'One',
  platform: 'anthropic',
  latest: null,
  history: [],
  scheduling: {
    schedule_state: 'on',
    restriction_reason: null,
    restriction_text: null,
    restriction_until: null,
    unschedulable_text: null,
    schedule_off: false,
    schedulable: true,
    status: 'running',
  },
  automatic: {
    policy: {
      action_mode: 'pause',
      degraded_pool_id: null,
      enabled: true,
      pause_on: ['pending'],
      pause_after: 3,
      resume_enabled: true,
      resume_after: 2,
      revision: 'one',
    },
    pause_streak: 2,
    resume_streak: 0,
    paused: false,
    transferred: false,
    pool_transfer: null,
    degraded_pool_name: null,
    current_pools: [],
    pending_action: null,
    hold: null,
    blocked_reason: null,
    last_action: null,
    action_error: null,
  },
  test_schedule: { enabled: true, next_run_at: '2026-11-02T10:00:00Z' },
}

describe('test scheduling presentation', () => {
  it('shows exact remaining pause and recovery counts, separate from the 30 history blocks', () => {
    const watching = renderToStaticMarkup(<AutoScheduleProgress row={row} />)
    expect(watching).toContain('连续待定 2/3')
    expect(watching).toContain('再出现 1 次将停调')
    expect(watching).toContain('下次测试')
    expect(watching).toContain('aria-valuenow="2"')
    const paused = {
      ...row,
      automatic: {
        ...row.automatic,
        paused: true,
        hold: { at: '2026-11-02T09:00:00Z', threshold: 3, outcome: 'pending' },
        resume_streak: 1,
      },
    }
    const recovery = renderToStaticMarkup(<AutoScheduleProgress row={paused} />)
    expect(recovery).toContain('连续成功 1/2')
    expect(recovery).toContain('再成功 1 次解除测试停调')
    expect(renderToStaticMarkup(<ScheduleBadge row={paused} />)).toContain(
      '自动停调'
    )
  })
  it('does not present manual disable, dead credentials, quota, or a stopped runtime as ready', () => {
    const manual = {
      ...row,
      scheduling: { ...row.scheduling, schedule_off: true },
    }
    expect(slotScheduleStatus(manual).key).toBe('manual')
    expect(
      renderToStaticMarkup(<AutoScheduleProgress row={manual} />)
    ).toContain('人工关闭优先')
    expect(
      slotScheduleStatus({
        ...row,
        scheduling: {
          ...row.scheduling,
          schedule_state: 'unschedulable',
          unschedulable_text: '凭证失效',
        },
      }).label
    ).toBe('凭证失效')
    expect(
      slotScheduleStatus({
        ...row,
        scheduling: {
          ...row.scheduling,
          schedule_state: 'restricted',
          restriction_text: '5h 限制',
        },
      }).label
    ).toBe('5h 限制')
    expect(
      slotScheduleStatus({
        ...row,
        scheduling: { ...row.scheduling, status: 'stopped' },
      }).key
    ).toBe('offline')
  })
  it('shows blocked testing and action failures instead of a false recovery promise', () => {
    const html = renderToStaticMarkup(
      <AutoScheduleProgress
        row={{
          ...row,
          automatic: {
            ...row.automatic,
            blocked_reason: '请先启用定时测试',
            action_error: '调度动作未完成',
            last_action: {
              kind: 'pause',
              at: '2026-11-02T09:00:00Z',
              status: 'failed',
            },
          },
        }}
      />
    )
    expect(html).toContain('请先启用定时测试')
    expect(html).toContain('调度动作未完成')
    expect(html).toContain('执行失败')
    expect(html).not.toContain('role="progressbar"')
  })
  it('validates empty targets, thresholds, stop outcomes, and testing prerequisites', () => {
    const p = row.automatic.policy
    expect(policyFormError(p, 1, true)).toBeNull()
    expect(policyFormError(p, 0, true)).toContain('槽位')
    expect(policyFormError({ ...p, pause_after: 0 }, 1, true)).toContain(
      '正整数'
    )
    expect(policyFormError({ ...p, resume_after: NaN }, 1, true)).toContain(
      '正整数'
    )
    expect(policyFormError({ ...p, pause_on: [] }, 1, true)).toContain('条件')
    expect(policyFormError(p, 1, false)).toContain('定时测试')
    expect(policyFormError({ ...p, enabled: false }, 1, false)).toBeNull()
  })
  it('renders stagger schedule badge, deferred retest, and cooldown skip notice', () => {
    const html = renderToStaticMarkup(
      <AutoScheduleProgress
        row={{
          ...row,
          test_schedule: {
            enabled: true,
            managed_by: 'stagger',
            next_run_at: '2026-11-02T11:00:00Z',
          },
          stagger: {
            managed: true,
            platform: 'anthropic',
            window_minutes: 60,
            slots_per_minute: 1,
            next_run_at: '2026-11-02T11:00:00Z',
            last_tested_at: null,
            deferred_retest_at: '2026-11-02T10:05:12Z',
            deferred_reason: 'node_cooldown',
            last_skipped_at: '2026-11-02T10:04:00Z',
            last_skipped_reason: 'node_cooldown',
            last_skipped_text: '节点冷却中',
            running: false,
          },
        }}
      />
    )
    expect(html).toContain('错峰 60m / 1槽')
    expect(html).toContain('恢复补测：')
  })
})

it('validates the target and shows transfer and recovery progress', () => {
  const policy = {
    ...row.automatic.policy,
    action_mode: 'move_pool' as const,
    degraded_pool_id: 'd',
  }
  const pool = {
    id: 'd',
    name: '质量观察',
    slug: 'degraded',
    provider_scope: 'mixed' as const,
    pool_role: 'downgrade' as const,
    enabled: true,
    exclusive_members: false,
  }
  expect(policyFormError(policy, 1, true)).toMatch(/目标分组/)
  expect(
    policyFormError(policy, 1, true, [{ ...pool, enabled: false }])
  ).toMatch(/目标分组/)
  expect(policyFormError(policy, 1, true, [pool])).toBeNull()
  const watching = {
    ...row,
    automatic: { ...row.automatic, policy, degraded_pool_name: pool.name },
  }
  expect(
    renderToStaticMarkup(<AutoScheduleProgress row={watching} />)
  ).toContain('再出现 1 次将移入「质量观察」')
  const moved = {
    ...watching,
    automatic: {
      ...watching.automatic,
      transferred: true,
      resume_streak: 1,
      pool_transfer: {
        target_pool_id: 'd',
        target_pool_name: pool.name,
        original_pools: [{ id: 'a', name: '主池', exists: true }],
      },
    },
  }
  expect(slotScheduleStatus(moved).key).toBe('degraded_pool')
  expect(renderToStaticMarkup(<ScheduleBadge row={moved} />)).toContain(
    '降智分组'
  )
  const progress = renderToStaticMarkup(<AutoScheduleProgress row={moved} />)
  expect(progress).toContain('已移入「质量观察」')
  expect(progress).toContain('主池')
  expect(progress).toContain('再成功 1 次移回原分组')
})
