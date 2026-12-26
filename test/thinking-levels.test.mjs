/**
 * 思考档位映射离线测试（`lib/thinking-levels.js`）。
 *
 * 依据（2026-12-26 实测）：
 * - 上游 HTTP `/api/aioffice/v1/sessions/plans` 与 RPC `model/list` 给内置模型的
 *   `reasoning_efforts` 只有 `["low","high","max"]` 或没有该字段；
 * - DSH 的 `getSupportedThinkingLevels` 只把 `thinkingLevelMap` 中值为 `null` 的档位隐藏，
 *   未写的键（`undefined`）会被当成支持。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { thinkingLevelMetaFor, TWO_STATE_THINKING_LEVEL_MAP, DSH_THINKING_LEVELS } from '../lib/thinking-levels.js'

/** 与 DSH 0.3.0-rc.5 / 0.4.0-alpha.1 `getSupportedThinkingLevels` 相同的实现。 */
function dshSupportedLevels(model) {
  if (!model.reasoning) return ['off']
  return DSH_THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return mapped !== undefined
    return true
  })
}

test('上游声明 low/high/max：只保留这三档，其余档位显式为 null', () => {
  const meta = thinkingLevelMetaFor(['low', 'high', 'max'])
  assert.equal(meta.reasoning, true)
  assert.deepEqual(meta.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: 'low',
    medium: null,
    high: 'high',
    xhigh: null,
    max: 'max',
  })
  assert.deepEqual(dshSupportedLevels(meta), ['low', 'high', 'max'])
})

test('上游没有 reasoning_efforts：reasoning=false，不提供任何档位', () => {
  for (const input of [undefined, null, [], 'low', 42]) {
    const meta = thinkingLevelMetaFor(input)
    assert.equal(meta.reasoning, false, `input=${JSON.stringify(input)}`)
    for (const level of DSH_THINKING_LEVELS) assert.equal(meta.thinkingLevelMap[level], null, level)
  }
})

test('模拟旧实现（只写 off + 上游档位）会漏出 minimal/medium 假档位', () => {
  const oldMap = { off: 'off', low: 'low', high: 'high', max: 'max' }
  assert.deepEqual(dshSupportedLevels({ reasoning: true, thinkingLevelMap: oldMap }), ['off', 'minimal', 'low', 'medium', 'high', 'max'])
  const oldNoEfforts = { off: 'off', high: 'high' }
  assert.deepEqual(dshSupportedLevels({ reasoning: true, thinkingLevelMap: oldNoEfforts }), ['off', 'minimal', 'low', 'medium', 'high'])
})

test('免费通道两态映射：只有 off / high 可见', () => {
  const model = { reasoning: true, thinkingLevelMap: { ...TWO_STATE_THINKING_LEVEL_MAP } }
  assert.deepEqual(dshSupportedLevels(model), ['off', 'high'])
})

test('上游将来新增 DSH 认识的档位（xhigh）时会跟随；DSH 不认识的值被忽略', () => {
  const meta = thinkingLevelMetaFor(['low', 'xhigh', 'max'])
  assert.equal(meta.reasoning, true)
  assert.deepEqual(dshSupportedLevels(meta), ['low', 'xhigh', 'max'])

  const unknownOnly = thinkingLevelMetaFor(['ultra'])
  assert.equal(unknownOnly.reasoning, false)
  assert.deepEqual(dshSupportedLevels(unknownOnly), ['off'])
})

test('重复或非字符串项不会破坏映射', () => {
  const meta = thinkingLevelMetaFor(['high', null, 7, 'high', 'low'])
  assert.equal(meta.reasoning, true)
  assert.deepEqual(dshSupportedLevels(meta), ['low', 'high'])
})
