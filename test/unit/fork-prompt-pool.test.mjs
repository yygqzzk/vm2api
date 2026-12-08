import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateRule } from '../../src/lib/fork/test-reports/rules.mjs'
import {
  generateDynamicPrompt,
  normalizeDynamicPreset,
  normalizePromptPool,
  resolveStaggerPrompt,
  solveTactileCross,
  solveTactileCrossAdaptive,
  solveTactileSame2,
  solveTactileSame2Adaptive,
  solveTactileSame3,
  solveTactileSame3Adaptive,
  staggerPlanHasPrompt,
  staggerPlanProvidesRule,
} from '../../src/lib/fork/test-reports/prompt-pool.mjs'

function makePrng(seed = 123456789) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 0x100000000
  }
}

function bruteForceAdversaryCross({ a1, b1, c1, a2, b2, c2 }) {
  const maxR = a1 + b1 + c1
  const maxS = a2 + b2 + c2
  let minTotal = Number.POSITIVE_INFINITY
  for (let r = 0; r <= maxR; r++) {
    for (let s = 0; s <= maxS; s++) {
      let adversaryCanFail = false
      for (let x1 = 0; x1 <= Math.min(r, a1); x1++) {
        for (let y1 = 0; y1 <= Math.min(r - x1, b1); y1++) {
          const z1 = r - x1 - y1
          if (z1 < 0 || z1 > c1) continue
          for (let x2 = 0; x2 <= Math.min(s, a2); x2++) {
            for (let y2 = 0; y2 <= Math.min(s - x2, b2); y2++) {
              const z2 = s - x2 - y2
              if (z2 < 0 || z2 > c2) continue
              const success = (x1 > 0 && y2 > 0) || (y1 > 0 && x2 > 0)
              if (!success) {
                adversaryCanFail = true
                break
              }
            }
            if (adversaryCanFail) break
          }
          if (adversaryCanFail) break
        }
        if (adversaryCanFail) break
      }
      if (!adversaryCanFail && r + s < minTotal) minTotal = r + s
    }
  }
  return minTotal
}

function bruteForceAdversarySame2({ a1, b1, c1, a2, b2, c2 }) {
  const maxR = a1 + b1 + c1
  const maxS = a2 + b2 + c2
  let minTotal = Number.POSITIVE_INFINITY
  for (let r = 0; r <= maxR; r++) {
    for (let s = 0; s <= maxS; s++) {
      let adversaryCanFail = false
      for (let x1 = 0; x1 <= Math.min(r, a1); x1++) {
        for (let y1 = 0; y1 <= Math.min(r - x1, b1); y1++) {
          const z1 = r - x1 - y1
          if (z1 < 0 || z1 > c1) continue
          for (let x2 = 0; x2 <= Math.min(s, a2); x2++) {
            for (let y2 = 0; y2 <= Math.min(s - x2, b2); y2++) {
              const z2 = s - x2 - y2
              if (z2 < 0 || z2 > c2) continue
              const success = (x1 > 0 && x2 > 0) || (y1 > 0 && y2 > 0)
              if (!success) {
                adversaryCanFail = true
                break
              }
            }
            if (adversaryCanFail) break
          }
          if (adversaryCanFail) break
        }
        if (adversaryCanFail) break
      }
      if (!adversaryCanFail && r + s < minTotal) minTotal = r + s
    }
  }
  return minTotal
}

function bruteForceAdversarySame3(L, R) {
  const maxR = L[0] + L[1] + L[2] + L[3]
  const maxS = R[0] + R[1] + R[2] + R[3]
  let minTotal = Number.POSITIVE_INFINITY
  for (let r = 0; r <= maxR; r++) {
    for (let s = 0; s <= maxS; s++) {
      let adversaryCanFail = false
      for (let x1 = 0; x1 <= Math.min(r, L[0]); x1++) {
        for (let y1 = 0; y1 <= Math.min(r - x1, L[1]); y1++) {
          for (let w1 = 0; w1 <= Math.min(r - x1 - y1, L[2]); w1++) {
            const z1 = r - x1 - y1 - w1
            if (z1 < 0 || z1 > L[3]) continue
            for (let x2 = 0; x2 <= Math.min(s, R[0]); x2++) {
              for (let y2 = 0; y2 <= Math.min(s - x2, R[1]); y2++) {
                for (let w2 = 0; w2 <= Math.min(s - x2 - y2, R[2]); w2++) {
                  const z2 = s - x2 - y2 - w2
                  if (z2 < 0 || z2 > R[3]) continue
                  const success = (x1 > 0 && x2 > 0) || (y1 > 0 && y2 > 0) || (w1 > 0 && w2 > 0)
                  if (!success) {
                    adversaryCanFail = true
                    break
                  }
                }
                if (adversaryCanFail) break
              }
              if (adversaryCanFail) break
            }
            if (adversaryCanFail) break
          }
          if (adversaryCanFail) break
        }
        if (adversaryCanFail) break
      }
      if (!adversaryCanFail && r + s < minTotal) minTotal = r + s
    }
  }
  return minTotal
}

test('tactile solvers match full adversarial enumeration on candy baseline and random trials', () => {
  assert.equal(solveTactileCross({ a1: 7, b1: 9, c1: 8, a2: 7, b2: 6, c2: 4 }), 21)

  const rng = makePrng(42)
  for (let i = 0; i < 60; i++) {
    const counts = {
      a1: 4 + Math.floor(rng() * 6),
      b1: 4 + Math.floor(rng() * 6),
      c1: 4 + Math.floor(rng() * 6),
      a2: 4 + Math.floor(rng() * 6),
      b2: 4 + Math.floor(rng() * 6),
      c2: 4 + Math.floor(rng() * 6),
    }
    assert.equal(solveTactileCross(counts), bruteForceAdversaryCross(counts), `cross ${JSON.stringify(counts)}`)
    assert.equal(solveTactileSame2(counts), bruteForceAdversarySame2(counts), `same2 ${JSON.stringify(counts)}`)
  }
  for (let i = 0; i < 20; i++) {
    const L = [2, 2, 2, 2].map((b) => b + Math.floor(rng() * 3))
    const R = [2, 2, 2, 2].map((b) => b + Math.floor(rng() * 3))
    assert.equal(solveTactileSame3(L, R), bruteForceAdversarySame3(L, R), `same3 ${JSON.stringify([L, R])}`)
  }
})

test('generateDynamicPrompt produces calibrated non-spoiler prompts with last_line rule across all presets', () => {
  const rng = makePrng(98765)
  assert.equal(normalizeDynamicPreset('reasoning_mix'), 'pigeonhole_mix')
  assert.equal(normalizeDynamicPreset('pigeonhole'), 'tactile_cross')

  for (const preset of ['tactile_cross', 'tactile_same2', 'tactile_same3', 'pigeonhole_mix']) {
    const prompts = new Set()
    for (let i = 0; i < 20; i++) {
      const q = generateDynamicPrompt({ preset, whenUnmatched: 'fail', rng })
      assert.equal(Number.isInteger(q.answer), true)
      assert.ok(q.answer > 0)
      assert.equal(q.rule.enabled, true)
      assert.equal(q.rule.match_scope, 'last_line')
      assert.deepEqual(q.rule.contains, [String(q.answer)])
      assert.equal(q.rule.when_unmatched, 'fail')
      assert.equal(q.prompt.includes('分别拿取的数量'), false)
      prompts.add(q.prompt)
    }
    assert.ok(prompts.size >= 15, `expected diverse prompts for ${preset}, got ${prompts.size}`)
  }
})

test('evaluateRule enforces exact final number on last_line to prevent intermediate false positives', () => {
  const rule = {
    enabled: true,
    contains: ['23'],
    mode: 'all',
    when_unmatched: 'fail',
    match_scope: 'last_line',
  }
  const deceptiveFail = evaluateRule(
    rule,
    { complete: true, text: '先假设取 23 颗可能不够...\n因此最少需要：\n31' },
    true,
  )
  assert.equal(deceptiveFail.verdict, 'fail')
  assert.equal(deceptiveFail.reason, 'unmatched')

  const plainPass = evaluateRule(rule, { complete: true, text: '推导略...\n23' }, true)
  assert.equal(plainPass.verdict, 'pass')

  const formattedPass = evaluateRule(rule, { complete: true, text: '推导略...\n最终答案：23' }, true)
  assert.equal(formattedPass.verdict, 'pass')
})

test('adaptive DP reproduces record-8655 divergence and generated prompts enforce fixed === adaptive equality', () => {
  assert.equal(solveTactileSame2({ a1: 8, b1: 10, c1: 7, a2: 6, b2: 9, c2: 7 }), 25)
  assert.equal(solveTactileSame2Adaptive({ a1: 8, b1: 10, c1: 7, a2: 6, b2: 9, c2: 7 }), 24)
  assert.equal(solveTactileCrossAdaptive({ a1: 7, b1: 9, c1: 8, a2: 7, b2: 6, c2: 4 }), 21)

  const rng = makePrng(20261208)
  for (const preset of ['tactile_cross', 'tactile_same2', 'tactile_same3']) {
    for (let i = 0; i < 100; i++) {
      const q = generateDynamicPrompt({ preset, whenUnmatched: 'fail', rng })
      const lines = q.prompt.split('\n')
      const row1 = lines[2].match(/\d+/g).map(Number)
      const row2 = lines[3].match(/\d+/g).map(Number)
      if (preset === 'tactile_cross') {
        const c = { a1: row1[0], b1: row1[1], c1: row1[2], a2: row2[0], b2: row2[1], c2: row2[2] }
        assert.equal(solveTactileCross(c), q.answer)
        assert.equal(solveTactileCrossAdaptive(c), q.answer)
        const naive = Math.min(c.a1 + c.b1 + c.c1 + c.c2 + 1, c.a2 + c.b2 + c.c2 + c.c1 + 1)
        assert.ok(naive - q.answer >= 5, `cross naive-opt < 5: ${naive} - ${q.answer}`)
      } else if (preset === 'tactile_same2') {
        const c = { a1: row1[0], b1: row1[1], c1: row1[2], a2: row2[0], b2: row2[1], c2: row2[2] }
        assert.equal(solveTactileSame2(c), q.answer)
        assert.equal(solveTactileSame2Adaptive(c), q.answer)
        const naive = Math.min(c.a1 + c.b1 + c.c1 + c.c2 + 1, c.a2 + c.b2 + c.c2 + c.c1 + 1)
        assert.ok(naive - q.answer >= 5, `same2 naive-opt < 5: ${naive} - ${q.answer}`)
      } else {
        assert.equal(solveTactileSame3(row1, row2), q.answer)
        assert.equal(solveTactileSame3Adaptive(row1, row2), q.answer)
        const sumL = row1[0] + row1[1] + row1[2] + row1[3]
        const sumR = row2[0] + row2[1] + row2[2] + row2[3]
        const naive = Math.min(sumL + row2[3] + 1, sumR + row1[3] + 1)
        assert.ok(naive - q.answer >= 5, `same3 naive-opt < 5: ${naive} - ${q.answer}`)
      }
    }
  }
})

test('normalizePromptPool validates items and resolveStaggerPrompt avoids consecutive repeats per VM', () => {
  assert.throws(() => normalizePromptPool('not-an-array'), /数组/)
  assert.throws(() => normalizePromptPool([{ prompt: '   ' }]), /不能为空/)
  assert.throws(() => normalizePromptPool([{ prompt: 'ok', mode: 'bad' }]), /匹配模式/)

  const pool = normalizePromptPool([
    { prompt: 'Q1', contains: ['A1'], mode: 'all', when_unmatched: 'fail' },
    { prompt: 'Q2', contains: ['A2'], mode: 'any', when_unmatched: 'pending' },
  ])
  assert.equal(pool.length, 2)
  assert.ok(pool[0].id && pool[1].id)

  const lastByVm = new Map()
  const rng = makePrng(77)
  const seq = []
  for (let i = 0; i < 12; i++) {
    const r = resolveStaggerPrompt({ prompt_mode: 'pool', prompt_pool: pool, revision: 'rev-1' }, 'vm-1', {
      lastPoolIndexByVm: lastByVm,
      rng,
    })
    seq.push(r.prompt)
    assert.equal(r.rule_override.enabled, true)
    assert.deepEqual(r.rule_override.contains, [r.prompt === 'Q1' ? 'A1' : 'A2'])
    if (i > 0) assert.notEqual(seq[i], seq[i - 1])
  }

  assert.equal(staggerPlanHasPrompt({ prompt_mode: 'dynamic' }), true)
  assert.equal(staggerPlanProvidesRule({ prompt_mode: 'dynamic' }), true)
  assert.equal(staggerPlanHasPrompt({ prompt_mode: 'pool', prompt_pool: pool }), true)
  assert.equal(staggerPlanProvidesRule({ prompt_mode: 'pool', prompt_pool: pool }), true)
  assert.equal(staggerPlanProvidesRule({ prompt_mode: 'pool', prompt_pool: [{ prompt: 'Q', contains: [] }] }), false)
})
