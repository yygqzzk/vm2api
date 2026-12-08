import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  StaggerConfigDialog,
  buildStaggerConfigPayload,
  validateStaggerConfigForm,
  type StaggerFormState,
} from './stagger-config-dialog'

const baseForm: StaggerFormState = {
  platform: 'openai',
  enabled: true,
  windowMinutes: '60',
  slotsPerMinute: '1',
  scope: 'all',
  selectedIds: [],
  model: 'gpt-6.1-sol',
  promptMode: 'dynamic',
  prompt: '',
  poolItems: [],
  dynamicPreset: 'pigeonhole_mix',
  dynamicWhenUnmatched: 'fail',
  maxTokens: '',
  reasoningEffort: 'low',
  skipCooldown: true,
  retestOnRecovery: true,
  applyRule: true,
  ruleEnabled: true,
  ruleContains: '21',
  applyAuto: false,
  autoEnabled: true,
  pauseAfter: '3',
  resumeAfter: '2',
  clearSlotCron: true,
}

describe('StaggerConfigDialog helpers & presentation', () => {
  it('validates dynamic, pool, and single prompt modes accurately', () => {
    expect(validateStaggerConfigForm(baseForm)).toBeNull()
    expect(
      validateStaggerConfigForm({
        ...baseForm,
        promptMode: 'single',
        prompt: '  ',
      })
    ).toBe('固定单题模式下请填写测试 Prompt')
    expect(
      validateStaggerConfigForm({
        ...baseForm,
        promptMode: 'pool',
        poolItems: [],
      })
    ).toBe('多题库轮换模式请至少填写 1 道有效测试题')
    expect(
      validateStaggerConfigForm({
        ...baseForm,
        promptMode: 'pool',
        poolItems: [
          {
            id: 'q1',
            prompt: '6+7=?',
            containsText: '13',
            mode: 'all',
            when_unmatched: 'fail',
          },
        ],
      })
    ).toBeNull()
  })

  it('builds stagger payload with prompt_mode/prompt_pool/dynamic_preset and omits global fixed rule outside single mode', () => {
    const dynPayload = buildStaggerConfigPayload(baseForm)
    expect(dynPayload.rule).toBeUndefined()
    expect(dynPayload.config).toMatchObject({
      prompt_mode: 'dynamic',
      dynamic_preset: 'pigeonhole_mix',
      dynamic_when_unmatched: 'fail',
      max_tokens: null,
      reasoning_effort: 'low',
    })

    const autoPayload = buildStaggerConfigPayload({
      ...baseForm,
      applyAuto: true,
      pauseAfter: '1',
      resumeAfter: '2',
    })
    expect(autoPayload.policy).toEqual({
      enabled: true,
      pause_on: ['fail'],
      pause_after: 1,
      resume_enabled: true,
      resume_after: 2,
    })

    const poolPayload = buildStaggerConfigPayload({
      ...baseForm,
      promptMode: 'pool',
      poolItems: [
        {
          id: 'q1',
          prompt: '  2+3=?  ',
          containsText: ' 5 \n ',
          mode: 'all',
          when_unmatched: 'fail',
        },
        {
          id: 'empty',
          prompt: '   ',
          containsText: '',
          mode: 'all',
          when_unmatched: 'fail',
        },
      ],
    })
    expect(poolPayload.rule).toBeUndefined()
    expect(
      (poolPayload.config as { prompt_pool: unknown[] }).prompt_pool
    ).toEqual([
      {
        id: 'q1',
        prompt: '2+3=?',
        contains: ['5'],
        mode: 'all',
        when_unmatched: 'fail',
      },
    ])
  })

  it('renders cleanly inside QueryClientProvider when closed', () => {
    const qc = new QueryClient()
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <StaggerConfigDialog open={false} onOpenChange={() => {}} vms={[]} />
      </QueryClientProvider>
    )
    expect(html).toBe('')
  })
})
