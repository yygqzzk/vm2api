import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { QueryGate } from '@/components/query-gate'
import {
  REPORT_API,
  REPORT_KEY,
  type DynamicPreset,
  type PauseOutcome,
  type PromptMode,
  type PromptPoolItem,
  type SlotOption,
  type StaggerConfig,
} from './types'

type StaggerPayload = {
  configs: {
    anthropic: StaggerConfig
    openai: StaggerConfig
  }
  managed_counts: {
    anthropic: number
    openai: number
  }
}

type Platform = 'anthropic' | 'openai'

const DEFAULTS: Record<Platform, { model: string; prompt: string }> = {
  anthropic: { model: 'claude-sonnet-4-6', prompt: '请只回复21' },
  openai: { model: 'gpt-5.4', prompt: '请只回复21' },
}

const DYNAMIC_PRESET_LABELS: Record<DynamicPreset, string> = {
  pigeonhole_mix: '综合手感抽屉混合（推荐：3 类高区分度题型轮换）',
  tactile_cross: '异形交叉配对（A配B，原糖果题通用变体）',
  tactile_same2: '同品异形配对（2 目标类 + 干扰类）',
  tactile_same3: '三品异形配对（3 目标类 + 干扰类）',
}

function normalizePreset(raw?: string | null): DynamicPreset {
  if (raw === 'tactile_cross' || raw === 'pigeonhole') return 'tactile_cross'
  if (raw === 'tactile_same2') return 'tactile_same2'
  if (raw === 'tactile_same3') return 'tactile_same3'
  return 'pigeonhole_mix'
}

type EditablePoolItem = {
  id: string
  prompt: string
  containsText: string
  mode: 'all' | 'any'
  when_unmatched: 'pending' | 'fail'
}

function makeEmptyPoolItem(prompt = '', containsText = ''): EditablePoolItem {
  return {
    id:
      globalThis.crypto?.randomUUID?.() ||
      `pool-${Date.now()}-${Math.random()}`,
    prompt,
    containsText,
    mode: 'all',
    when_unmatched: 'fail',
  }
}

export type StaggerFormState = {
  platform: Platform
  enabled: boolean
  windowMinutes: string
  slotsPerMinute: string
  scope: 'all' | 'selected'
  selectedIds: string[]
  model: string
  promptMode: PromptMode
  prompt: string
  poolItems: EditablePoolItem[]
  dynamicPreset: DynamicPreset
  dynamicWhenUnmatched: 'pending' | 'fail'
  maxTokens: string
  reasoningEffort: string
  skipCooldown: boolean
  retestOnRecovery: boolean
  applyRule: boolean
  ruleEnabled: boolean
  ruleContains: string
  applyAuto: boolean
  autoEnabled: boolean
  pauseAfter: string
  resumeAfter: string
  clearSlotCron: boolean
}

export function validateStaggerConfigForm(
  state: StaggerFormState
): string | null {
  const win = Number.parseInt(state.windowMinutes, 10)
  const rate = Number.parseInt(state.slotsPerMinute, 10)
  if (!Number.isInteger(win) || win < 1 || win > 1440)
    return '错峰周期须为 1–1440 分钟'
  if (!Number.isInteger(rate) || rate < 1 || rate > 50)
    return '每分钟测槽数须为 1–50 个'
  if (state.enabled && !state.model.trim()) return '请填写测试模型'
  if (state.enabled && state.promptMode === 'single' && !state.prompt.trim())
    return '固定单题模式下请填写测试 Prompt'
  if (
    state.enabled &&
    state.promptMode === 'pool' &&
    state.poolItems.filter((item) => item.prompt.trim().length > 0).length === 0
  )
    return '多题库轮换模式请至少填写 1 道有效测试题'
  if (state.enabled && state.scope === 'selected' && !state.selectedIds.length)
    return '选择指定槽位时至少勾选 1 个槽位'
  if (
    state.promptMode === 'single' &&
    state.applyRule &&
    state.ruleEnabled &&
    !state.ruleContains.trim()
  )
    return '启用关键字判定规则时请填写期望关键字（例如 21）'
  return null
}

export function buildStaggerConfigPayload(
  state: StaggerFormState
): Record<string, unknown> {
  const winMin = Number.parseInt(state.windowMinutes, 10)
  const perMin = Number.parseInt(state.slotsPerMinute, 10)
  const tokensNum = state.maxTokens.trim()
    ? Number.parseInt(state.maxTokens, 10)
    : null
  const keywords = state.ruleContains
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)

  const normalizedPool: PromptPoolItem[] = state.poolItems
    .filter((item) => item.prompt.trim().length > 0)
    .map((item) => ({
      id: item.id,
      prompt: item.prompt.trim(),
      contains: item.containsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
      mode: item.mode,
      when_unmatched: item.when_unmatched,
    }))

  const payload: Record<string, unknown> = {
    platform: state.platform,
    config: {
      enabled: state.enabled,
      platform: state.platform,
      window_minutes: Number.isFinite(winMin) ? winMin : 60,
      slots_per_minute: Number.isFinite(perMin) ? perMin : 1,
      scope: state.scope,
      vm_ids: state.scope === 'selected' ? state.selectedIds : [],
      model: state.model.trim(),
      prompt_mode: state.promptMode,
      prompt: state.prompt.trim(),
      prompt_pool: normalizedPool,
      dynamic_preset: state.dynamicPreset,
      dynamic_when_unmatched: state.dynamicWhenUnmatched,
      max_tokens: tokensNum,
      reasoning_effort:
        state.platform === 'openai' ? state.reasoningEffort : null,
      skip_cooldown: state.skipCooldown,
      retest_on_recovery: state.retestOnRecovery,
    },
    clear_slot_cron: state.clearSlotCron,
  }

  if (state.promptMode === 'single' && state.applyRule) {
    payload.rule = {
      enabled: state.ruleEnabled,
      mode: 'all',
      when_unmatched: 'pending',
      contains: keywords,
    }
  }

  if (state.applyAuto) {
    const pAfter = Number.parseInt(state.pauseAfter, 10)
    const rAfter = Number.parseInt(state.resumeAfter, 10)
    payload.policy = {
      enabled: state.autoEnabled,
      pause_on: ['fail'] as PauseOutcome[],
      pause_after: Number.isFinite(pAfter) && pAfter > 0 ? pAfter : 1,
      resume_enabled: true,
      resume_after: Number.isFinite(rAfter) && rAfter > 0 ? rAfter : 2,
    }
  }

  return payload
}

export function StaggerConfigDialog({
  open,
  onOpenChange,
  vms = [],
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  vms?: SlotOption[]
}) {
  const qc = useQueryClient()
  const [platform, setPlatform] = useState<Platform>('anthropic')
  const query = useQuery({
    queryKey: [...REPORT_KEY, 'stagger'],
    queryFn: ({ signal }) =>
      api<StaggerPayload>(`${REPORT_API}/stagger`, { signal }),
    enabled: open,
    retry: false,
  })

  const [enabled, setEnabled] = useState(false)
  const [windowMinutes, setWindowMinutes] = useState('60')
  const [slotsPerMinute, setSlotsPerMinute] = useState('1')
  const [scope, setScope] = useState<'all' | 'selected'>('all')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [model, setModel] = useState(DEFAULTS.anthropic.model)
  const [promptMode, setPromptMode] = useState<PromptMode>('single')
  const [prompt, setPrompt] = useState(DEFAULTS.anthropic.prompt)
  const [poolItems, setPoolItems] = useState<EditablePoolItem[]>([])
  const [dynamicPreset, setDynamicPreset] =
    useState<DynamicPreset>('pigeonhole_mix')
  const [dynamicWhenUnmatched, setDynamicWhenUnmatched] = useState<
    'pending' | 'fail'
  >('fail')
  const [maxTokens, setMaxTokens] = useState('64')
  const [reasoningEffort, setReasoningEffort] = useState('medium')
  const [skipCooldown, setSkipCooldown] = useState(true)
  const [retestOnRecovery, setRetestOnRecovery] = useState(true)

  const [applyRule, setApplyRule] = useState(true)
  const [ruleEnabled, setRuleEnabled] = useState(true)
  const [ruleContains, setRuleContains] = useState('21')

  const [applyAuto, setApplyAuto] = useState(false)
  const [autoEnabled, setAutoEnabled] = useState(true)
  const [pauseAfter, setPauseAfter] = useState('1')
  const [resumeAfter, setResumeAfter] = useState('2')
  const [clearSlotCron, setClearSlotCron] = useState(true)

  const adopt = (cfg: StaggerConfig, targetPlatform: Platform) => {
    const nextMode: PromptMode =
      cfg.prompt_mode === 'pool' || cfg.prompt_mode === 'dynamic'
        ? cfg.prompt_mode
        : 'single'
    setEnabled(cfg.enabled)
    setWindowMinutes(String(cfg.window_minutes ?? 60))
    setSlotsPerMinute(String(cfg.slots_per_minute ?? 1))
    setScope(cfg.scope === 'selected' ? 'selected' : 'all')
    setSelectedIds(Array.isArray(cfg.vm_ids) ? cfg.vm_ids : [])
    setModel(cfg.model || DEFAULTS[targetPlatform].model)
    setPromptMode(nextMode)
    setPrompt(cfg.prompt || DEFAULTS[targetPlatform].prompt)
    setPoolItems(
      Array.isArray(cfg.prompt_pool)
        ? cfg.prompt_pool.map((item, idx) => ({
            id: item.id || `pool-${idx}`,
            prompt: item.prompt || '',
            containsText: Array.isArray(item.contains)
              ? item.contains.join('\n')
              : '',
            mode: item.mode === 'any' ? 'any' : 'all',
            when_unmatched:
              item.when_unmatched === 'pending' ? 'pending' : 'fail',
          }))
        : []
    )
    setDynamicPreset(normalizePreset(cfg.dynamic_preset))
    setDynamicWhenUnmatched(
      cfg.dynamic_when_unmatched === 'pending' ? 'pending' : 'fail'
    )
    setMaxTokens(String(cfg.max_tokens ?? ''))
    setReasoningEffort(cfg.reasoning_effort || 'medium')
    setSkipCooldown(cfg.skip_cooldown !== false)
    setRetestOnRecovery(cfg.retest_on_recovery !== false)
    if (nextMode !== 'single') {
      setApplyRule(false)
    }
  }

  useEffect(() => {
    if (!open || !query.data?.configs) return
    adopt(query.data.configs[platform], platform)
  }, [open, platform, query.data])

  const platformVms = vms.filter((vm) =>
    platform === 'openai' ? vm.platform === 'openai' : vm.platform !== 'openai'
  )

  const formState: StaggerFormState = {
    platform,
    enabled,
    windowMinutes,
    slotsPerMinute,
    scope,
    selectedIds,
    model,
    promptMode,
    prompt,
    poolItems,
    dynamicPreset,
    dynamicWhenUnmatched,
    maxTokens,
    reasoningEffort,
    skipCooldown,
    retestOnRecovery,
    applyRule,
    ruleEnabled,
    ruleContains,
    applyAuto,
    autoEnabled,
    pauseAfter,
    resumeAfter,
    clearSlotCron,
  }

  const save = useMutation({
    mutationFn: () => {
      const payload = buildStaggerConfigPayload(formState)
      return api<{ updated: number; cleared_slot_crons: number }>(
        `${REPORT_API}/stagger`,
        {
          method: 'PUT',
          body: JSON.stringify(payload),
        }
      )
    },
    onSuccess: (data) => {
      toast.success(
        `已保存${platform === 'openai' ? ' GPT' : ' Claude'} 错峰定时测试（覆盖 ${data.updated} 个槽${data.cleared_slot_crons ? `，已关闭 ${data.cleared_slot_crons} 个旧普通定时` : ''}）`
      )
      void qc.invalidateQueries({ queryKey: REPORT_KEY })
      onOpenChange(false)
    },
    onError: (err: Error) => toast.error(err.message),
  })

  const validationError = validateStaggerConfigForm(formState)

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!save.isPending) onOpenChange(next)
      }}
    >
      <DialogContent className='max-h-[90vh] overflow-y-auto sm:max-w-2xl'>
        <DialogHeader>
          <DialogTitle>错峰定时测试</DialogTitle>
          <DialogDescription>
            在设定周期内每分钟轮询少量槽位（如 60 分钟内每分钟测 1
            个槽），命中关键字即判绿通过：正常槽位保持调度并清零异常计数，测试自动停调槽位累计成功次数并在达标后自动恢复；冷却或额度受限槽自动跳过，恢复后再带随机抖动补测。
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={platform}
          onValueChange={(value) => setPlatform(value as Platform)}
        >
          <TabsList className='w-full'>
            <TabsTrigger value='anthropic' disabled={save.isPending}>
              Claude 槽位
            </TabsTrigger>
            <TabsTrigger value='openai' disabled={save.isPending}>
              GPT / Codex 槽位
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <QueryGate
          loading={query.isLoading}
          error={query.error}
          skeleton={
            <p className='text-sm text-muted-foreground'>加载错峰配置…</p>
          }
        >
          <div className='space-y-4'>
            <div className='flex items-center justify-between rounded-lg border px-3 py-2.5'>
              <div>
                <Label htmlFor='stagger-enabled'>启用本平台错峰定时测试</Label>
                <p className='text-xs text-muted-foreground'>
                  启用后将接管范围内部署了普通定时测试的槽位，避免并发扎堆测试。
                </p>
              </div>
              <Switch
                id='stagger-enabled'
                checked={enabled}
                onCheckedChange={setEnabled}
              />
            </div>

            <div className='grid grid-cols-2 gap-3'>
              <div className='space-y-1.5'>
                <Label htmlFor='stagger-window'>错峰周期（分钟）</Label>
                <Input
                  id='stagger-window'
                  type='number'
                  min={1}
                  max={1440}
                  value={windowMinutes}
                  onChange={(e) => setWindowMinutes(e.target.value)}
                />
              </div>
              <div className='space-y-1.5'>
                <Label htmlFor='stagger-rate'>每分钟测试槽数</Label>
                <Input
                  id='stagger-rate'
                  type='number'
                  min={1}
                  max={50}
                  value={slotsPerMinute}
                  onChange={(e) => setSlotsPerMinute(e.target.value)}
                />
              </div>
            </div>

            <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
              <div className='space-y-1.5'>
                <Label htmlFor='stagger-model'>测试模型</Label>
                <Input
                  id='stagger-model'
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={DEFAULTS[platform].model}
                />
              </div>
              <div className='grid grid-cols-2 gap-2'>
                <div className='space-y-1.5'>
                  <Label htmlFor='stagger-tokens'>max_tokens</Label>
                  <Input
                    id='stagger-tokens'
                    type='number'
                    min={1}
                    max={16384}
                    value={maxTokens}
                    onChange={(e) => setMaxTokens(e.target.value)}
                  />
                </div>
                {platform === 'openai' ? (
                  <div className='space-y-1.5'>
                    <Label>推理强度</Label>
                    <Select
                      value={reasoningEffort}
                      onValueChange={setReasoningEffort}
                    >
                      <SelectTrigger aria-label='推理强度'>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value='low'>low</SelectItem>
                        <SelectItem value='medium'>medium</SelectItem>
                        <SelectItem value='high'>high</SelectItem>
                        <SelectItem value='xhigh'>xhigh</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                ) : null}
              </div>
            </div>

            <div className='space-y-3 rounded-lg border p-3'>
              <div className='flex items-center justify-between gap-2'>
                <Label>出题方式</Label>
                <Select
                  value={promptMode}
                  onValueChange={(val) => {
                    const next = val as PromptMode
                    setPromptMode(next)
                    if (next !== 'single') setApplyRule(false)
                    if (next === 'pool' && poolItems.length === 0) {
                      setPoolItems([
                        makeEmptyPoolItem(prompt.trim(), ruleContains.trim()),
                      ])
                    }
                  }}
                >
                  <SelectTrigger className='w-56' aria-label='出题方式'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='dynamic'>动态出题（推荐）</SelectItem>
                    <SelectItem value='pool'>多题库轮换</SelectItem>
                    <SelectItem value='single'>固定单题</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {promptMode === 'dynamic' ? (
                <div className='space-y-2.5'>
                  <div className='grid grid-cols-1 gap-2 sm:grid-cols-2'>
                    <div className='space-y-1'>
                      <Label>动态题型</Label>
                      <Select
                        value={dynamicPreset}
                        onValueChange={(val) =>
                          setDynamicPreset(val as DynamicPreset)
                        }
                      >
                        <SelectTrigger aria-label='动态题型'>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {(
                            Object.entries(DYNAMIC_PRESET_LABELS) as [
                              DynamicPreset,
                              string,
                            ][]
                          ).map(([key, label]) => (
                            <SelectItem key={key} value={key}>
                              {label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className='space-y-1'>
                      <Label>答案未命中时判为</Label>
                      <Select
                        value={dynamicWhenUnmatched}
                        onValueChange={(val) =>
                          setDynamicWhenUnmatched(val as 'pending' | 'fail')
                        }
                      >
                        <SelectTrigger aria-label='答案未命中结果'>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value='fail'>
                            测试不通过（黄色）
                          </SelectItem>
                          <SelectItem value='pending'>待定（黄色）</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <p className='text-xs text-muted-foreground'>
                    每次定时测试都会随机参数化生成不重复的手感抽屉原理题（已针对
                    5.6-luna / 6.1-sol
                    验证降智区分度），并严格校验回复最后一行最终数字。
                  </p>
                </div>
              ) : null}

              {promptMode === 'pool' ? (
                <div className='space-y-2.5'>
                  <div className='flex flex-wrap items-center justify-between gap-2'>
                    <span className='text-xs text-muted-foreground'>
                      每轮从题库随机抽取且同槽不连续重复；每题可填独立期望关键字（留空则沿用单槽规则）。
                    </span>
                    <div className='flex gap-1.5'>
                      {prompt.trim() ? (
                        <Button
                          type='button'
                          size='sm'
                          variant='outline'
                          onClick={() =>
                            setPoolItems((prev) => [
                              ...prev,
                              makeEmptyPoolItem(
                                prompt.trim(),
                                ruleContains.trim()
                              ),
                            ])
                          }
                        >
                          导入当前单题
                        </Button>
                      ) : null}
                      <Button
                        type='button'
                        size='sm'
                        variant='outline'
                        disabled={poolItems.length >= 50}
                        onClick={() =>
                          setPoolItems((prev) => [...prev, makeEmptyPoolItem()])
                        }
                      >
                        新增题目
                      </Button>
                    </div>
                  </div>
                  <div className='max-h-60 space-y-2 overflow-y-auto pr-1'>
                    {poolItems.map((item, idx) => (
                      <div
                        key={item.id}
                        className='space-y-2 rounded border bg-muted/20 p-2.5'
                      >
                        <div className='flex items-center justify-between text-xs font-medium'>
                          <span>第 {idx + 1} 题</span>
                          <Button
                            type='button'
                            size='sm'
                            variant='ghost'
                            className='h-6 px-2 text-xs text-destructive'
                            onClick={() =>
                              setPoolItems((prev) =>
                                prev.filter((_, i) => i !== idx)
                              )
                            }
                          >
                            删除
                          </Button>
                        </div>
                        <Textarea
                          rows={2}
                          placeholder='输入测试题目 Prompt'
                          value={item.prompt}
                          onChange={(e) => {
                            const val = e.target.value
                            setPoolItems((prev) =>
                              prev.map((row, i) =>
                                i === idx ? { ...row, prompt: val } : row
                              )
                            )
                          }}
                        />
                        <div className='grid grid-cols-1 gap-2 sm:grid-cols-3'>
                          <Textarea
                            rows={2}
                            className='sm:col-span-2'
                            placeholder='期望关键字（每行一个，留空则用单槽规则）'
                            value={item.containsText}
                            onChange={(e) => {
                              const val = e.target.value
                              setPoolItems((prev) =>
                                prev.map((row, i) =>
                                  i === idx
                                    ? { ...row, containsText: val }
                                    : row
                                )
                              )
                            }}
                          />
                          <div className='space-y-1.5'>
                            <Select
                              value={item.mode}
                              onValueChange={(val) =>
                                setPoolItems((prev) =>
                                  prev.map((row, i) =>
                                    i === idx
                                      ? { ...row, mode: val as 'all' | 'any' }
                                      : row
                                  )
                                )
                              }
                            >
                              <SelectTrigger
                                aria-label={`第 ${idx + 1} 题匹配方式`}
                              >
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value='all'>全部包含</SelectItem>
                                <SelectItem value='any'>任意包含</SelectItem>
                              </SelectContent>
                            </Select>
                            <Select
                              value={item.when_unmatched}
                              onValueChange={(val) =>
                                setPoolItems((prev) =>
                                  prev.map((row, i) =>
                                    i === idx
                                      ? {
                                          ...row,
                                          when_unmatched: val as
                                            'pending' | 'fail',
                                        }
                                      : row
                                  )
                                )
                              }
                            >
                              <SelectTrigger
                                aria-label={`第 ${idx + 1} 题未命中结果`}
                              >
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value='fail'>不通过</SelectItem>
                                <SelectItem value='pending'>待定</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {promptMode === 'single' ? (
                <div className='space-y-1.5'>
                  <Label htmlFor='stagger-prompt'>测试题目（Prompt）</Label>
                  <Textarea
                    id='stagger-prompt'
                    rows={2}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                  />
                </div>
              ) : null}
            </div>

            <div className='space-y-2 rounded-lg border p-3'>
              <div className='flex items-center justify-between'>
                <Label>
                  生效槽位范围（{platformVms.length} 个可见同平台槽）
                </Label>
                <Select
                  value={scope}
                  onValueChange={(val) => setScope(val as 'all' | 'selected')}
                >
                  <SelectTrigger className='w-40' aria-label='生效范围'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='all'>全部同平台槽</SelectItem>
                    <SelectItem value='selected'>仅指定槽位</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {scope === 'selected' ? (
                <div className='grid max-h-36 grid-cols-2 gap-2 overflow-y-auto pt-1 sm:grid-cols-3'>
                  {platformVms.map((vm) => (
                    <label
                      key={vm.id}
                      className='flex items-center gap-2 truncate text-xs'
                    >
                      <Checkbox
                        checked={selectedIds.includes(vm.id)}
                        onCheckedChange={(checked) =>
                          setSelectedIds((prev) =>
                            checked === true
                              ? [...new Set([...prev, vm.id])]
                              : prev.filter((id) => id !== vm.id)
                          )
                        }
                      />
                      <span className='truncate'>{vm.name || vm.id}</span>
                    </label>
                  ))}
                </div>
              ) : null}
            </div>

            <div className='space-y-2 rounded-lg border p-3'>
              <label className='flex items-center justify-between text-sm'>
                <span>冷却与额度受限时跳过测试（不计失败、不耗额度）</span>
                <Switch
                  checked={skipCooldown}
                  onCheckedChange={setSkipCooldown}
                />
              </label>
              <label className='flex items-center justify-between text-sm'>
                <span>
                  冷却恢复后自动补测（5–30s 错峰抖动，Codex 优先零 Token 查额）
                </span>
                <Switch
                  checked={retestOnRecovery}
                  onCheckedChange={setRetestOnRecovery}
                />
              </label>
            </div>

            {promptMode === 'single' ? (
              <div className='space-y-2 rounded-lg border p-3'>
                <label className='flex items-center justify-between text-sm font-medium'>
                  <span>同步下发关键字判定规则（如 21）</span>
                  <Switch checked={applyRule} onCheckedChange={setApplyRule} />
                </label>
                {applyRule ? (
                  <div className='space-y-2 pt-1'>
                    <div className='flex items-center justify-between text-xs'>
                      <span className='text-muted-foreground'>
                        正常槽位命中关键字即通过且清零异常计数；自动停调槽位命中后累计成功以触发自动恢复
                      </span>
                      <Switch
                        checked={ruleEnabled}
                        onCheckedChange={setRuleEnabled}
                      />
                    </div>
                    {ruleEnabled ? (
                      <Input
                        aria-label='期望关键字'
                        value={ruleContains}
                        onChange={(e) => setRuleContains(e.target.value)}
                        placeholder='21'
                      />
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className='rounded-lg border px-3 py-2 text-xs text-muted-foreground'>
                当前使用{promptMode === 'dynamic' ? '动态出题' : '多题库轮换'}
                ，每次定时测试会按当次题目自带的预期答案自动校验，不会覆盖各槽手动测试的固定规则。
              </div>
            )}

            <div className='space-y-2 rounded-lg border p-3'>
              <label className='flex items-center justify-between text-sm font-medium'>
                <span>同步更新自动调度策略</span>
                <Switch checked={applyAuto} onCheckedChange={setApplyAuto} />
              </label>
              {applyAuto ? (
                <div className='grid grid-cols-3 gap-2 pt-1 text-xs'>
                  <div className='flex items-center justify-between'>
                    <span>启用自动停调</span>
                    <Switch
                      checked={autoEnabled}
                      onCheckedChange={setAutoEnabled}
                    />
                  </div>
                  <div className='space-y-1'>
                    <Label htmlFor='stagger-pause-after'>连续不通过停调</Label>
                    <Input
                      id='stagger-pause-after'
                      type='number'
                      min={1}
                      value={pauseAfter}
                      onChange={(e) => setPauseAfter(e.target.value)}
                    />
                  </div>
                  <div className='space-y-1'>
                    <Label htmlFor='stagger-resume-after'>连续成功恢复</Label>
                    <Input
                      id='stagger-resume-after'
                      type='number'
                      min={1}
                      value={resumeAfter}
                      onChange={(e) => setResumeAfter(e.target.value)}
                    />
                  </div>
                </div>
              ) : null}
              <label className='flex items-center gap-2 pt-1 text-xs text-muted-foreground'>
                <Checkbox
                  checked={clearSlotCron}
                  onCheckedChange={(v) => setClearSlotCron(v === true)}
                />
                <span>
                  同时关闭范围内部署的旧单槽普通定时测试（保留 preheat
                  续热与自动续窗）
                </span>
              </label>
            </div>

            {validationError ? (
              <p className='text-sm text-destructive' role='alert'>
                {validationError}
              </p>
            ) : null}
          </div>
        </QueryGate>

        <DialogFooter>
          <Button
            variant='outline'
            onClick={() => onOpenChange(false)}
            disabled={save.isPending}
          >
            取消
          </Button>
          <Button
            onClick={() => save.mutate()}
            disabled={!query.data || !!validationError || save.isPending}
            loading={save.isPending}
          >
            保存错峰配置
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
