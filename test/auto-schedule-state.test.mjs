/**
 * 排程状态文件辅助函数的离线测试：从 lib/index.js 抠出 `readScheduleState` /
 * `recordScheduleTarget` / `markScheduleRan` / `markScheduleRetry`（纯 fs 逻辑，
 * 用临时文件路径注入，不碰真实 ~/.dsh）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync as rd } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

function pickFn(src, name) {
  const start = src.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `源码里找不到 ${name}`)
  let depth = 0
  let i = src.indexOf('{', start)
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error(`${name} 大括号不配平`)
}

// 注意：new Function 里没法 await import；改成直接传真实 fs 函数
import * as fs from 'node:fs'
import * as path from 'node:path'
function load() {
  const src = rd(join(repoRoot, 'lib/index.js'), 'utf8')
  const consts = 'const RETRY_DELAY_MS = 5 * 60_000\nconst MAX_RETRIES = 3'
  const code = `
    const { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } = require('fs')
    const { dirname } = require('node:path')
    ${consts}
    ${pickFn(src, 'readScheduleState')}
    ${pickFn(src, 'recordScheduleTarget')}
    ${pickFn(src, 'markScheduleRan')}
    ${pickFn(src, 'markScheduleRetry')}
    return { readScheduleState, recordScheduleTarget, markScheduleRan, markScheduleRetry, RETRY_DELAY_MS, MAX_RETRIES }
  `
  return new Function('require', code)((id) => {
    if (id === 'fs') return fs
    if (id === 'node:path') return path
    throw new Error('unexpected require ' + id)
  })
}

test('schedule state helpers：record → read；同一天重复 record 保留已执行的 ranAt', () => {
  const { readScheduleState, recordScheduleTarget, markScheduleRan } = load()
  const dir = mkdtempSync(join(tmpdir(), 'lx-sched-'))
  const file = join(dir, 'schedule.json')
  try {
    assert.deepEqual(readScheduleState(file), { days: {} })
    recordScheduleTarget('checkin', '2026-12-26', 123456, file)
    let st = readScheduleState(file)
    assert.equal(st.days.checkin.date, '2026-12-26')
    assert.equal(st.days.checkin.targetAt, 123456)
    markScheduleRan('checkin', '2026-12-26', file)
    st = readScheduleState(file)
    assert.equal(typeof st.days.checkin.ranAt, 'number')
    // 重新抽签（同一天）不应把 ranAt 抹掉
    recordScheduleTarget('checkin', '2026-12-26', 123456, file)
    st = readScheduleState(file)
    assert.equal(typeof st.days.checkin.ranAt, 'number')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('schedule state helpers：expert 与 checkin 各自独立记录互不覆盖', () => {
  const { readScheduleState, recordScheduleTarget } = load()
  const dir = mkdtempSync(join(tmpdir(), 'lx-sched-'))
  const file = join(dir, 'schedule.json')
  try {
    recordScheduleTarget('checkin', '2026-12-26', 100, file)
    recordScheduleTarget('expert', '2026-12-26', 200, file)
    const st = readScheduleState(file)
    assert.equal(st.days.checkin.targetAt, 100)
    assert.equal(st.days.expert.targetAt, 200)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('schedule state helpers：markScheduleRetry 累加 retries 并写 nextRetryAt', () => {
  const { readScheduleState, recordScheduleTarget, markScheduleRetry } = load()
  const dir = mkdtempSync(join(tmpdir(), 'lx-sched-'))
  const file = join(dir, 'schedule.json')
  try {
    recordScheduleTarget('expert', '2026-12-26', 500, file)
    markScheduleRetry('expert', '2026-12-26', 999, file)
    let st = readScheduleState(file)
    assert.equal(st.days.expert.retries, 1)
    assert.equal(st.days.expert.nextRetryAt, 999)
    assert.equal(st.days.expert.targetAt, 500)
    markScheduleRetry('expert', '2026-12-26', 1999, file)
    st = readScheduleState(file)
    assert.equal(st.days.expert.retries, 2)
    assert.equal(st.days.expert.nextRetryAt, 1999)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('schedule state helpers：坏文件 / 不存在 → 空记录', () => {
  const { readScheduleState } = load()
  const dir = mkdtempSync(join(tmpdir(), 'lx-sched-'))
  const file = join(dir, 'schedule.json')
  try {
    assert.deepEqual(readScheduleState(file), { days: {} })
    writeFileSync(file, '{not json', 'utf8')
    assert.deepEqual(readScheduleState(file), { days: {} })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
