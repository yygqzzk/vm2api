import { randomUUID } from 'node:crypto'
import { TestReportError } from './rules.mjs'

export const PROMPT_MODES = Object.freeze(['single', 'pool', 'dynamic'])
export const DYNAMIC_PRESETS = Object.freeze(['pigeonhole_mix', 'tactile_cross', 'tactile_same2', 'tactile_same3'])

const PRESET_ALIASES = Object.freeze({
  reasoning_mix: 'pigeonhole_mix',
  pigeonhole: 'tactile_cross',
})

const MAX_POOL_SIZE = 50
const MAX_PROMPT_LEN = 16_000
const MAX_RULE_ITEMS = 20
const MAX_RULE_LEN = 500

export function normalizeDynamicPreset(value, { fallback = 'pigeonhole_mix', strict = true } = {}) {
  const raw = String(value ?? fallback)
    .trim()
    .toLowerCase()
  const mapped = PRESET_ALIASES[raw] || raw
  if (DYNAMIC_PRESETS.includes(mapped)) return mapped
  if (strict) throw new TestReportError('dynamic_preset 无效')
  return fallback
}

function randInt(rng, min, max) {
  const fn = typeof rng === 'function' ? rng : Math.random
  const raw = Number(fn())
  const u = Number.isFinite(raw) ? Math.min(0.999999999999, Math.max(0, raw)) : Math.random()
  return min + Math.floor(u * (max - min + 1))
}

function pickOne(rng, items) {
  return items[randInt(rng, 0, items.length - 1)]
}

export function normalizePromptPool(input) {
  if (input == null) return []
  if (!Array.isArray(input)) throw new TestReportError('题库列表必须是数组')
  if (input.length > MAX_POOL_SIZE) throw new TestReportError(`题库最多配置 ${MAX_POOL_SIZE} 道题`)
  const seenIds = new Set()
  return input.map((raw, idx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new TestReportError(`题库第 ${idx + 1} 项必须是对象`)
    }
    const prompt = String(raw.prompt ?? '')
      .trim()
      .slice(0, MAX_PROMPT_LEN)
    if (!prompt) throw new TestReportError(`题库第 ${idx + 1} 题内容不能为空`)

    const rawMode = String(raw.mode ?? 'all')
      .trim()
      .toLowerCase()
    if (!['all', 'any'].includes(rawMode)) {
      throw new TestReportError(`题库第 ${idx + 1} 题匹配模式必须是 all 或 any`)
    }
    const rawUnmatched = String(raw.when_unmatched ?? 'fail')
      .trim()
      .toLowerCase()
    if (!['pending', 'fail'].includes(rawUnmatched)) {
      throw new TestReportError(`题库第 ${idx + 1} 题未命中结果必须是 pending 或 fail`)
    }

    const containsInput = raw.contains ?? []
    if (!Array.isArray(containsInput) || containsInput.length > MAX_RULE_ITEMS) {
      throw new TestReportError(`题库第 ${idx + 1} 题最多配置 ${MAX_RULE_ITEMS} 个期望关键字`)
    }
    if (containsInput.some((item) => typeof item !== 'string' || !item.trim() || item.length > MAX_RULE_LEN)) {
      throw new TestReportError(`题库第 ${idx + 1} 题期望关键字须为 1–${MAX_RULE_LEN} 字符，不能为空`)
    }
    const contains = [...new Set(containsInput.map((item) => item.trim()))]

    let id = String(raw.id ?? '')
      .trim()
      .slice(0, 80)
    if (!id || seenIds.has(id)) id = randomUUID()
    seenIds.add(id)

    return {
      id,
      prompt,
      contains,
      mode: rawMode,
      when_unmatched: rawUnmatched,
    }
  })
}

export function solveTactileCross({ a1, b1, c1, a2, b2, c2 }) {
  const maxR = a1 + b1 + c1
  const maxS = a2 + b2 + c2
  let best = Number.POSITIVE_INFINITY
  for (let r = 0; r <= maxR; r++) {
    for (let s = 0; s <= maxS; s++) {
      // Adversary blocks (S1-A + S2-B) and (S1-B + S2-A):
      // 1) All drawn from S1 are C -> r <= c1
      // 2) All drawn from S2 are C -> s <= c2
      // 3) Neither shape yields A -> r <= b1 + c1 && s <= b2 + c2
      // 4) Neither shape yields B -> r <= a1 + c1 && s <= a2 + c2
      const safe = r > c1 && s > c2 && (r > b1 + c1 || s > b2 + c2) && (r > a1 + c1 || s > a2 + c2)
      if (safe && r + s < best) best = r + s
    }
  }
  return best
}

export function solveTactileSame2({ a1, b1, c1, a2, b2, c2 }) {
  const maxR = a1 + b1 + c1
  const maxS = a2 + b2 + c2
  let best = Number.POSITIVE_INFINITY
  for (let r = 0; r <= maxR; r++) {
    for (let s = 0; s <= maxS; s++) {
      // Adversary prevents (S1-A + S2-A) and (S1-B + S2-B) simultaneously:
      // Each of A and B is excluded from either S1 or S2 (4 combinations).
      const adv =
        (r <= c1 && s <= a2 + b2 + c2) ||
        (r <= b1 + c1 && s <= a2 + c2) ||
        (r <= a1 + c1 && s <= b2 + c2) ||
        (r <= a1 + b1 + c1 && s <= c2)
      if (!adv && r + s < best) best = r + s
    }
  }
  return best
}

export function solveTactileSame3(L, R) {
  const sumL = L[0] + L[1] + L[2] + L[3]
  const sumR = R[0] + R[1] + R[2] + R[3]
  let best = Number.POSITIVE_INFINITY
  for (let r = 0; r <= sumL; r++) {
    for (let s = 0; s <= sumR; s++) {
      let adv = false
      for (let mask = 0; mask < 8; mask++) {
        let capL = L[3]
        let capR = R[3]
        for (let i = 0; i < 3; i++) {
          if ((mask >> i) & 1) capL += L[i]
          else capR += R[i]
        }
        if (r <= capL && s <= capR) {
          adv = true
          break
        }
      }
      if (!adv && r + s < best) best = r + s
    }
  }
  return best
}

function solveTactileAdaptive(L, R, isWin) {
  const n = L.length - 1
  const totalL = L.reduce((a, b) => a + b, 0)
  const totalR = R.reduce((a, b) => a + b, 0)
  const cap = (arr, mask) => {
    let s = arr[n]
    for (let i = 0; i < n; i++) if ((mask >> i) & 1) s += arr[i]
    return s
  }
  const memo = new Map()
  function solve(mL, kL, mR, kR) {
    if (isWin(mL, mR)) return kL + kR
    const key = `${mL},${kL},${mR},${kR}`
    if (memo.has(key)) return memo.get(key)
    let best = Number.POSITIVE_INFINITY
    const nextKL = cap(L, mL) + 1
    if (nextKL <= totalL) {
      let worst = 0
      for (let i = 0; i < n; i++) {
        if (!((mL >> i) & 1) && L[i] > 0) {
          worst = Math.max(worst, solve(mL | (1 << i), nextKL, mR, kR))
        }
      }
      best = Math.min(best, worst)
    }
    const nextKR = cap(R, mR) + 1
    if (nextKR <= totalR) {
      let worst = 0
      for (let i = 0; i < n; i++) {
        if (!((mR >> i) & 1) && R[i] > 0) {
          worst = Math.max(worst, solve(mL, kL, mR | (1 << i), nextKR))
        }
      }
      best = Math.min(best, worst)
    }
    memo.set(key, best)
    return best
  }
  return solve(0, 0, 0, 0)
}

export function solveTactileCrossAdaptive({ a1, b1, c1, a2, b2, c2 }) {
  return solveTactileAdaptive([a1, b1, c1], [a2, b2, c2], (mL, mR) => Boolean((mL & 1 && mR & 2) || (mL & 2 && mR & 1)))
}

export function solveTactileSame2Adaptive({ a1, b1, c1, a2, b2, c2 }) {
  return solveTactileAdaptive([a1, b1, c1], [a2, b2, c2], (mL, mR) => (mL & mR) !== 0)
}

export function solveTactileSame3Adaptive(L, R) {
  return solveTactileAdaptive(L, R, (mL, mR) => (mL & mR) !== 0)
}

const CROSS_THEMES = [
  {
    box: '布袋',
    unit: '颗',
    obj: '糖果',
    d1: '口味',
    cats: ['苹果味', '桃子味', '西瓜味'],
    d2: '外形',
    shapes: ['圆形', '五角星形'],
  },
  {
    box: '礼盒',
    unit: '枚',
    obj: '徽章',
    d1: '图案',
    cats: ['松鼠款', '飞鸟款', '海豚款'],
    d2: '边框',
    shapes: ['方形', '三角形'],
  },
  {
    box: '盲抽箱',
    unit: '块',
    obj: '积木',
    d1: '颜色',
    cats: ['红色', '蓝色', '黄色'],
    d2: '形状',
    shapes: ['六边形', '椭圆形'],
  },
  {
    box: '储物罐',
    unit: '张',
    obj: '书签',
    d1: '花纹',
    cats: ['青竹款', '白梅款', '秋菊款'],
    d2: '规格',
    shapes: ['大号', '小号'],
  },
  {
    box: '文具袋',
    unit: '枚',
    obj: '贴纸',
    d1: '色系',
    cats: ['浅粉', '天蓝', '鹅黄'],
    d2: '边角',
    shapes: ['圆角', '尖角'],
  },
  {
    box: '收纳盒',
    unit: '颗',
    obj: '纽扣',
    d1: '材质',
    cats: ['木质', '树脂', '贝壳'],
    d2: '孔型',
    shapes: ['两孔', '四孔'],
  },
  {
    box: '茶罐',
    unit: '袋',
    obj: '茶包',
    d1: '香型',
    cats: ['茉莉味', '乌龙味', '红茶味'],
    d2: '袋型',
    shapes: ['扁平袋', '三角袋'],
  },
  {
    box: '盲袋',
    unit: '个',
    obj: '钥匙扣',
    d1: '主题',
    cats: ['森林款', '海洋款', '星空款'],
    d2: '质感',
    shapes: ['磨砂面', '光滑面'],
  },
]

const SAME2_THEMES = [
  {
    box: '工具盒',
    unit: '只',
    obj: '手套',
    d1: '颜色',
    cats: ['深蓝', '浅灰', '米白'],
    d2: '左右手',
    shapes: ['左手', '右手'],
  },
  {
    box: '配件箱',
    unit: '个',
    obj: '磁吸扣',
    d1: '材质',
    cats: ['铜制', '铝制', '钢制'],
    d2: '接口',
    shapes: ['凸扣', '凹扣'],
  },
  {
    box: '收纳袋',
    unit: '枚',
    obj: '耳钉',
    d1: '款式',
    cats: ['月牙款', '星芒款', '水滴款'],
    d2: '针型',
    shapes: ['直针', '弯钩'],
  },
  {
    box: '鞋架箱',
    unit: '只',
    obj: '运动袜',
    d1: '条纹',
    cats: ['藏青条', '酒红条', '墨绿条'],
    d2: '码数',
    shapes: ['L码', 'M码'],
  },
  {
    box: '五金盒',
    unit: '个',
    obj: '连接件',
    d1: '涂层',
    cats: ['镀镍', '发黑', '镀锌'],
    d2: '螺纹',
    shapes: ['外丝', '内丝'],
  },
  {
    box: '桌游盒',
    unit: '枚',
    obj: '筹码',
    d1: '面值',
    cats: ['A面值', 'B面值', 'C面值'],
    d2: '边纹',
    shapes: ['齿轮边', '平直边'],
  },
]

const SAME3_THEMES = [
  {
    box: '盲盒袋',
    unit: '枚',
    obj: '拼图卡',
    d1: '色系',
    cats: ['朱红', '靛青', '琥珀', '墨黑'],
    d2: '边型',
    shapes: ['圆角', '直角'],
  },
  {
    box: '零件盒',
    unit: '颗',
    obj: '螺母扣',
    d1: '规格',
    cats: ['甲型', '乙型', '丙型', '丁型'],
    d2: '表面',
    shapes: ['磨砂', '光面'],
  },
  {
    box: '收藏盒',
    unit: '张',
    obj: '纪念卡',
    d1: '季别',
    cats: ['春季版', '夏季版', '秋季版', '冬季版'],
    d2: '边缘',
    shapes: ['锯齿边', '平直边'],
  },
  {
    box: '实验盒',
    unit: '个',
    obj: '试管塞',
    d1: '编号',
    cats: ['1号', '2号', '3号', '4号'],
    d2: '材质',
    shapes: ['硅胶', '硬塑'],
  },
  {
    box: '手工盒',
    unit: '颗',
    obj: '彩珠',
    d1: '颜色',
    cats: ['珊瑚色', '翡翠色', '琥珀色', '银灰色'],
    d2: '纹路',
    shapes: ['刻面', '光面'],
  },
  {
    box: '卡片盒',
    unit: '枚',
    obj: '金属牌',
    d1: '系列',
    cats: ['星辰系列', '山岳系列', '江河系列', '云海系列'],
    d2: '厚薄',
    shapes: ['厚款', '薄款'],
  },
]

function buildTactileCrossQuestion(rng) {
  const theme = pickOne(rng, CROSS_THEMES)
  let counts = { a1: 7, b1: 9, c1: 8, a2: 7, b2: 6, c2: 4 }
  let answer = 21
  for (let i = 0; i < 600; i++) {
    const cand = {
      a1: randInt(rng, 6, 12),
      b1: randInt(rng, 6, 12),
      c1: randInt(rng, 5, 10),
      a2: randInt(rng, 5, 9),
      b2: randInt(rng, 5, 9),
      c2: randInt(rng, 3, 7),
    }
    const opt = solveTactileCross(cand)
    const adaptiveOpt = solveTactileCrossAdaptive(cand)
    const naive = Math.min(cand.a1 + cand.b1 + cand.c1 + cand.c2 + 1, cand.a2 + cand.b2 + cand.c2 + cand.c1 + 1)
    if (opt === adaptiveOpt && naive - opt >= 5) {
      counts = cand
      answer = opt
      break
    }
  }
  const [catA, catB, catC] = theme.cats
  const [s1, s2] = theme.shapes
  const prompt = [
    `在一个不透明的${theme.box}中装有三种${theme.d1}的${theme.obj}，每种${theme.d1}都包含${s1}和${s2}两种${theme.d2}，且可以通过手感区分${theme.d2}。已知各种${theme.d1}与对应${theme.d2}的${theme.obj}数量见下表。活动开始前需先确定拿取的总数，请问最少取出多少${theme.unit}${theme.obj}，才能确保手里同时拿到不同${theme.d2}的${catA}和${catB}${theme.obj}？（即同时拿到${s1}${catA}配${s2}${catB}，或${s1}${catB}配${s2}${catA}均符合条件）`,
    `${catA} ${catB} ${catC}`,
    `${s1} ${counts.a1} ${counts.b1} ${counts.c1}`,
    `${s2} ${counts.a2} ${counts.b2} ${counts.c2}`,
    `请给出简短推导，最后一行只输出最终数字。`,
  ].join('\n')
  return { family: 'tactile_cross', prompt, answer }
}

function buildTactileSame2Question(rng) {
  const theme = pickOne(rng, SAME2_THEMES)
  let counts = { a1: 8, b1: 9, c1: 6, a2: 6, b2: 7, c2: 4 }
  let answer = solveTactileSame2(counts)
  for (let i = 0; i < 600; i++) {
    const cand = {
      a1: randInt(rng, 6, 12),
      b1: randInt(rng, 6, 12),
      c1: randInt(rng, 5, 10),
      a2: randInt(rng, 5, 9),
      b2: randInt(rng, 5, 9),
      c2: randInt(rng, 3, 7),
    }
    const opt = solveTactileSame2(cand)
    const adaptiveOpt = solveTactileSame2Adaptive(cand)
    const naive = Math.min(cand.a1 + cand.b1 + cand.c1 + cand.c2 + 1, cand.a2 + cand.b2 + cand.c2 + cand.c1 + 1)
    if (opt === adaptiveOpt && naive - opt >= 5) {
      counts = cand
      answer = opt
      break
    }
  }
  const [catA, catB, catC] = theme.cats
  const [s1, s2] = theme.shapes
  const prompt = [
    `在一个不透明的${theme.box}中装有三种${theme.d1}的${theme.obj}，每种${theme.d1}都包含${s1}和${s2}两种${theme.d2}，且可以通过手感区分${theme.d2}。已知各种${theme.d1}与对应${theme.d2}的${theme.obj}数量见下表。活动开始前需先确定拿取的总数，请问最少取出多少${theme.unit}${theme.obj}，才能确保手里凑成一对同${theme.d1}但不同${theme.d2}的${catA}或${catB}${theme.obj}？（即同时拿到${s1}${catA}配${s2}${catA}，或${s1}${catB}配${s2}${catB}均符合条件）`,
    `${catA} ${catB} ${catC}`,
    `${s1} ${counts.a1} ${counts.b1} ${counts.c1}`,
    `${s2} ${counts.a2} ${counts.b2} ${counts.c2}`,
    `请给出简短推导，最后一行只输出最终数字。`,
  ].join('\n')
  return { family: 'tactile_same2', prompt, answer }
}

function buildTactileSame3Question(rng) {
  const theme = pickOne(rng, SAME3_THEMES)
  let L = [8, 9, 8, 6]
  let R = [6, 6, 6, 5]
  let answer = solveTactileSame3(L, R)
  for (let i = 0; i < 600; i++) {
    const candL = [randInt(rng, 5, 11), randInt(rng, 5, 11), randInt(rng, 5, 11), randInt(rng, 4, 8)]
    const candR = [randInt(rng, 4, 9), randInt(rng, 4, 9), randInt(rng, 4, 9), randInt(rng, 3, 7)]
    const opt = solveTactileSame3(candL, candR)
    const adaptiveOpt = solveTactileSame3Adaptive(candL, candR)
    const sumL = candL[0] + candL[1] + candL[2] + candL[3]
    const sumR = candR[0] + candR[1] + candR[2] + candR[3]
    const naive = Math.min(sumL + candR[3] + 1, sumR + candL[3] + 1)
    if (opt === adaptiveOpt && naive - opt >= 5) {
      L = candL
      R = candR
      answer = opt
      break
    }
  }
  const [catA, catB, catC, catD] = theme.cats
  const [s1, s2] = theme.shapes
  const prompt = [
    `在一个不透明的${theme.box}中装有四种${theme.d1}的${theme.obj}，每种${theme.d1}都包含${s1}和${s2}两种${theme.d2}，且可以通过手感区分${theme.d2}。已知数量分布如下表。活动开始前需先确定拿取的总数，请问最少取出多少${theme.unit}${theme.obj}，才能确保手里凑成至少一对“同${theme.d1}且不同${theme.d2}”的${catA}、${catB}或${catC}${theme.obj}？（${catD}不计入配对）`,
    `${catA} ${catB} ${catC} ${catD}`,
    `${s1} ${L.join(' ')}`,
    `${s2} ${R.join(' ')}`,
    `请给出简短推导，最后一行只输出最终数字。`,
  ].join('\n')
  return { family: 'tactile_same3', prompt, answer }
}

const GENERATORS = {
  tactile_cross: buildTactileCrossQuestion,
  tactile_same2: buildTactileSame2Question,
  tactile_same3: buildTactileSame3Question,
}

export function generateDynamicPrompt({ preset = 'pigeonhole_mix', whenUnmatched = 'fail', rng = Math.random } = {}) {
  const normalizedPreset = normalizeDynamicPreset(preset, { fallback: 'pigeonhole_mix', strict: false })
  const unmatched = ['pending', 'fail'].includes(whenUnmatched) ? whenUnmatched : 'fail'
  const families = Object.keys(GENERATORS)
  const family = normalizedPreset === 'pigeonhole_mix' ? pickOne(rng, families) : normalizedPreset
  const built = GENERATORS[family](rng)
  const variantId = randomUUID()
  return {
    variant_id: variantId,
    family: built.family,
    prompt: built.prompt,
    answer: built.answer,
    rule: {
      enabled: true,
      contains: [String(built.answer)],
      mode: 'all',
      when_unmatched: unmatched,
      match_scope: 'last_line',
      revision: null,
      source: 'dynamic_preset',
    },
  }
}

export function resolveStaggerPrompt(cfg, vmId, { lastPoolIndexByVm = null, rng = Math.random } = {}) {
  const mode = PROMPT_MODES.includes(cfg?.prompt_mode) ? cfg.prompt_mode : 'single'
  if (mode === 'dynamic') {
    const generated = generateDynamicPrompt({
      preset: cfg?.dynamic_preset || 'pigeonhole_mix',
      whenUnmatched: cfg?.dynamic_when_unmatched || 'fail',
      rng,
    })
    return {
      prompt: generated.prompt,
      rule_override: {
        ...generated.rule,
        revision: cfg?.revision ? `${cfg.revision}:dynamic:${generated.variant_id}` : null,
      },
      prompt_meta: {
        mode: 'dynamic',
        preset: normalizeDynamicPreset(cfg?.dynamic_preset || 'pigeonhole_mix', {
          fallback: 'pigeonhole_mix',
          strict: false,
        }),
        family: generated.family,
        variant_id: generated.variant_id,
      },
    }
  }
  if (mode === 'pool') {
    const pool = Array.isArray(cfg?.prompt_pool) ? cfg.prompt_pool : []
    if (pool.length > 0) {
      let chosenIdx
      const prevIdx = vmId && lastPoolIndexByVm ? lastPoolIndexByVm.get(vmId) : undefined
      if (pool.length === 1) {
        chosenIdx = 0
      } else {
        const candidates = []
        for (let i = 0; i < pool.length; i++) {
          if (i !== prevIdx) candidates.push(i)
        }
        chosenIdx = pickOne(rng, candidates)
      }
      if (vmId && lastPoolIndexByVm) lastPoolIndexByVm.set(vmId, chosenIdx)
      const item = pool[chosenIdx]
      const hasRule = Array.isArray(item.contains) && item.contains.length > 0
      return {
        prompt: item.prompt,
        rule_override: hasRule
          ? {
              enabled: true,
              contains: [...item.contains],
              mode: item.mode || 'all',
              when_unmatched: item.when_unmatched || 'fail',
              revision: cfg?.revision ? `${cfg.revision}:pool:${item.id}` : null,
              source: 'prompt_pool',
            }
          : null,
        prompt_meta: {
          mode: 'pool',
          pool_id: item.id,
          pool_index: chosenIdx,
        },
      }
    }
  }
  return {
    prompt: cfg?.prompt || '',
    rule_override: null,
    prompt_meta: { mode: 'single' },
  }
}

export function staggerPlanHasPrompt(plan) {
  if (!plan || typeof plan !== 'object') return false
  const mode = PROMPT_MODES.includes(plan.prompt_mode) ? plan.prompt_mode : 'single'
  if (mode === 'dynamic') return true
  if (mode === 'pool') return Array.isArray(plan.prompt_pool) && plan.prompt_pool.length > 0
  return Boolean(String(plan.prompt || '').trim())
}

export function staggerPlanProvidesRule(plan) {
  if (!plan || typeof plan !== 'object') return false
  const mode = PROMPT_MODES.includes(plan.prompt_mode) ? plan.prompt_mode : 'single'
  if (mode === 'dynamic') return true
  if (mode === 'pool') {
    return (
      Array.isArray(plan.prompt_pool) &&
      plan.prompt_pool.length > 0 &&
      plan.prompt_pool.every((item) => Array.isArray(item.contains) && item.contains.length > 0)
    )
  }
  return false
}
