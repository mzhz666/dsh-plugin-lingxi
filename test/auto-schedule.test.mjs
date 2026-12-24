/**
 * 排程/浮动逻辑离线测试（`lib/auto-schedule.js`）。
 *
 * 覆盖：
 * 1. 不开浮动：严格到点（行为与老版一致）
 * 2. 开浮动：目标时刻落在基准 ± jitterSec 内；默认 ±90s、1~2 分钟夹取
 * 3. 最早时刻：任何随机结果都 ≥ 当天 00:02:00（不会串到前一天）；基准太早时窗口抬到最早时刻之后
 * 4. evaluateDue：同一天抽好一次后固定不变；跨天重抽；配置变化（窗口不包含旧目标）时重抽
 * 5. nextRunInfo：今天还没到 → 今天；今天已完成 → 明天窗口
 * 6. 极端情况：随机值 0 / 0.999999 落在窗口两端
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  clampJitterSec,
  secondsOfDay,
  localDateOf,
  targetWindowSec,
  pickTargetSec,
  dateAtSec,
  evaluateDue,
  nextRunInfo,
  formatHMS,
  DEFAULT_EARLIEST_MINUTE,
  JITTER_MIN_SEC,
  JITTER_MAX_SEC,
} from '../lib/auto-schedule.js'

/** 造一个本地时间戳（年、月、日、时、分、秒） */
const L = (y, mo, d, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s, 0).getTime()

test('clampJitterSec：0/负数 → 0；60~120 原样；越界夹到边界', () => {
  assert.equal(clampJitterSec(0), 0)
  assert.equal(clampJitterSec(-5), 0)
  assert.equal(clampJitterSec(60), 60)
  assert.equal(clampJitterSec(90), 90)
  assert.equal(clampJitterSec(120), 120)
  assert.equal(clampJitterSec(30), JITTER_MIN_SEC)
  assert.equal(clampJitterSec(999), JITTER_MAX_SEC)
  assert.equal(clampJitterSec('abc'), 0)
})

test('targetWindowSec：不开浮动 → 窗口就是基准点', () => {
  const w = targetWindowSec(300, { jitterEnabled: false, jitterSec: 90 })
  assert.deepEqual(w, { lo: 300, hi: 300, jitterApplied: false })
})

test('targetWindowSec：开浮动 → [基准-j, 基准+j]（基准不被最早时刻截断时）', () => {
  const w = targetWindowSec(10 * 60, { jitterEnabled: true, jitterSec: 90 }) // 00:10:00
  assert.equal(w.jitterApplied, true)
  assert.equal(w.lo, 10 * 60 - 90)
  assert.equal(w.hi, 10 * 60 + 90)
})

test('targetWindowSec：最早时刻 00:02:00 红线——基准 00:03:00、jitter 90s 时下界被抬到 00:02:00', () => {
  const w = targetWindowSec(180, { jitterEnabled: true, jitterSec: 90, earliestMinute: DEFAULT_EARLIEST_MINUTE })
  assert.equal(w.lo, 120) // 00:02:00
  assert.equal(w.hi, 270) // 00:04:30
})

test('targetWindowSec：基准太早（00:01:00 + 90s 仍早于 00:02:00）→ 窗口从 00:02:00 起，且仍有随机宽度', () => {
  const w = targetWindowSec(60, { jitterEnabled: true, jitterSec: 90, earliestMinute: 2 })
  assert.equal(w.lo, 120)
  assert.ok(w.hi > w.lo, '应有随机宽度')
  assert.ok(w.hi <= 120 + 2 * 90 + 1)
  // 任何取值都 ≥ 最早时刻
  for (const r of [0, 0.0001, 0.5, 0.999999]) {
    const s = pickTargetSec(w, () => r)
    assert.ok(s >= 120, `r=${r} → ${s} 早于 00:02:00`)
  }
})

test('targetWindowSec：基准 00:00:00 → 下界 00:02:00，绝不落回前一天', () => {
  const w = targetWindowSec(0, { jitterEnabled: true, jitterSec: 120, earliestMinute: 2 })
  assert.equal(w.lo, 120)
  for (let i = 0; i < 50; i++) {
    const s = pickTargetSec(w)
    assert.ok(s >= 120, `抽到 ${s} 早于 00:02:00`)
    assert.ok(s <= 86399)
  }
})

test('pickTargetSec：随机值落在窗口闭区间两端', () => {
  const win = { lo: 100, hi: 110 }
  assert.equal(pickTargetSec(win, () => 0), 100)
  assert.equal(pickTargetSec(win, () => 0.9999999), 110)
  assert.equal(pickTargetSec({ lo: 100, hi: 100 }, () => 0.5), 100)
})

test('evaluateDue：不开浮动 → 到点前 false、到点后 true，且不需要抽签', () => {
  const base = { hour: 0, minute: 5 }
  const early = evaluateDue({ nowMs: L(2026, 12, 25, 0, 4, 59), base, jitter: { jitterEnabled: false } })
  assert.equal(early.due, false)
  assert.equal(early.fresh, false)
  assert.equal(early.targetAt, L(2026, 12, 25, 0, 5, 0))
  const onTime = evaluateDue({ nowMs: L(2026, 12, 25, 0, 5, 0), base, jitter: { jitterEnabled: false } })
  assert.equal(onTime.due, true)
})

test('evaluateDue：开浮动 → 第一次抽签（fresh），落点在窗口内；再调用沿用不重抽', () => {
  const base = { hour: 0, minute: 5 }
  const jitter = { jitterEnabled: true, jitterSec: 90, earliestMinute: 2 }
  const now = L(2026, 12, 25, 0, 0, 10)
  // 固定随机值 0.5 → 窗口 [210, 390] 中点 300 = 00:05:00
  const ev = evaluateDue({ nowMs: now, base, jitter, saved: undefined, rand: () => 0.5 })
  assert.equal(ev.fresh, true)
  assert.equal(ev.date, '2026-12-25')
  assert.equal(secondsOfDay(ev.targetAt), 300)
  assert.equal(ev.due, false)
  // 用 saved 再评：不重抽（fresh=false），即使随机函数给了不同的值
  const ev2 = evaluateDue({ nowMs: now + 5000, base, jitter, saved: { date: ev.date, targetAt: ev.targetAt }, rand: () => 0.1 })
  assert.equal(ev2.fresh, false)
  assert.equal(ev2.targetAt, ev.targetAt)
  // 到点：due=true
  const ev3 = evaluateDue({ nowMs: ev.targetAt, base, jitter, saved: { date: ev.date, targetAt: ev.targetAt }, rand: () => 0.1 })
  assert.equal(ev3.due, true)
})

test('evaluateDue：跨到次日 → 重抽一个新日期（date 变了，fresh=true）', () => {
  const base = { hour: 0, minute: 10 }
  const jitter = { jitterEnabled: true, jitterSec: 60, earliestMinute: 2 }
  const saved = { date: '2026-12-25', targetAt: L(2026, 12, 25, 0, 10, 30) }
  const ev = evaluateDue({ nowMs: L(2026, 12, 26, 0, 0, 5), base, jitter, saved, rand: () => 0.5 })
  assert.equal(ev.date, '2026-12-26')
  assert.equal(ev.fresh, true)
  assert.equal(localDateOf(ev.targetAt), '2026-12-26')
  assert.equal(ev.due, false)
})

test('evaluateDue：配置改了（基准变远）→ 旧的 saved 不在新窗口内 → 重抽', () => {
  const jitter = { jitterEnabled: true, jitterSec: 60, earliestMinute: 2 }
  const saved = { date: '2026-12-25', targetAt: L(2026, 12, 25, 0, 5, 30) }
  const ev = evaluateDue({ nowMs: L(2026, 12, 25, 0, 0, 5), base: { hour: 0, minute: 30 }, jitter, saved, rand: () => 0.5 })
  assert.equal(ev.fresh, true)
  assert.equal(secondsOfDay(ev.targetAt), 30 * 60) // 00:30:00 窗口中点
})

test('evaluateDue：关掉浮动后 saved 不再受「落在 ±jitter 窗口」约束（窗口=基准点，旧 saved 不在其中 → 按基准点）', () => {
  const saved = { date: '2026-12-25', targetAt: L(2026, 12, 25, 0, 5, 40) }
  const ev = evaluateDue({ nowMs: L(2026, 12, 25, 0, 0, 5), base: { hour: 0, minute: 5 }, jitter: { jitterEnabled: false }, saved })
  assert.equal(ev.targetAt, L(2026, 12, 25, 0, 5, 0))
})

test('evaluateDue：随机值 0 / 0.999999 时目标落在窗口两端（都为当天新日子，不串前一天）', () => {
  const base = { hour: 0, minute: 2 }
  const jitter = { jitterEnabled: true, jitterSec: 120, earliestMinute: 2 }
  const now = L(2026, 12, 25, 0, 0, 1)
  const evLo = evaluateDue({ nowMs: now, base, jitter, rand: () => 0 })
  const evHi = evaluateDue({ nowMs: now, base, jitter, rand: () => 0.9999999 })
  assert.equal(localDateOf(evLo.targetAt), '2026-12-25')
  assert.equal(localDateOf(evHi.targetAt), '2026-12-25')
  assert.ok(evLo.targetAt >= L(2026, 12, 25, 0, 2, 0))
  assert.ok(evHi.targetAt >= evLo.targetAt)
  assert.ok(secondsOfDay(evHi.targetAt) <= 120 + 2 * 120)
})

test('nextRunInfo：今天目标还没到 → 返回今天的目标（不标约）；今天已完成 → 明天窗口（标约）', () => {
  const base = { hour: 0, minute: 5 }
  const jitter = { jitterEnabled: true, jitterSec: 90, earliestMinute: 2 }
  const now = L(2026, 12, 25, 0, 1, 0)
  const saved = { date: '2026-12-25', targetAt: L(2026, 12, 25, 0, 5, 20) }
  const info = nextRunInfo(now, base, jitter, saved, false, () => 0.5)
  assert.equal(info.at, saved.targetAt)
  assert.equal(info.approximate, false)
  const done = nextRunInfo(now, base, jitter, saved, true, () => 0.5)
  assert.equal(localDateOf(done.at), '2026-12-26')
  assert.equal(done.approximate, true)
  assert.equal(secondsOfDay(done.at), 300)
})

test('nextRunInfo：今天还没抽过 → 今天窗口里的目标（标约）；到点已过 → 明天', () => {
  const base = { hour: 0, minute: 5 }
  const jitter = { jitterEnabled: true, jitterSec: 90, earliestMinute: 2 }
  const early = nextRunInfo(L(2026, 12, 25, 0, 0, 30), base, jitter, undefined, false, () => 0.5)
  assert.equal(localDateOf(early.at), '2026-12-25')
  assert.equal(early.approximate, true)
  const late = nextRunInfo(L(2026, 12, 25, 1, 0, 0), base, jitter, undefined, false, () => 0.5)
  assert.equal(localDateOf(late.at), '2026-12-26')
})

test('nextRunInfo：不开浮动时今天已过 → 明天的基准时刻', () => {
  const base = { hour: 0, minute: 5 }
  const late = nextRunInfo(L(2026, 12, 25, 1, 0, 0), base, { jitterEnabled: false }, undefined, false)
  assert.equal(late.at, L(2026, 12, 26, 0, 5, 0))
})

test('formatHMS 本地时间格式', () => {
  assert.equal(formatHMS(L(2026, 12, 25, 0, 5, 7)), '00:05:07')
  assert.equal(formatHMS(L(2026, 12, 25, 23, 59, 59)), '23:59:59')
})

// ── 2026-12-24：独立定时器 + 随机浮动（planTick）──

const { planTick } = await import('../lib/auto-schedule.js')


test('planTick：今天已成功（ranAt）→ done，不再触发（即使已过目标时刻）', () => {
  const base = { hour: 0, minute: 5 }
  const jitter = { jitterEnabled: true, jitterSec: 90 }
  const saved = { date: '2026-12-25', targetAt: L(2026, 12, 25, 0, 5, 30), ranAt: L(2026, 12, 25, 0, 5, 40) }
  const p = planTick({ nowMs: L(2026, 12, 25, 12, 0, 0), base, jitter, saved })
  assert.equal(p.action, 'done')
})

test('planTick：失败后等重试 → wait；重试到点 → run；重试用尽 → exhausted', () => {
  const base = { hour: 0, minute: 5 }
  const jitter = { jitterEnabled: true, jitterSec: 90 }
  const saved = { date: '2026-12-25', targetAt: L(2026, 12, 25, 0, 5, 30), nextRetryAt: L(2026, 12, 25, 0, 10, 30), retries: 1 }
  const wait = planTick({ nowMs: L(2026, 12, 25, 0, 7, 0), base, jitter, saved })
  assert.equal(wait.action, 'wait')
  const run = planTick({ nowMs: L(2026, 12, 25, 0, 10, 31), base, jitter, saved })
  assert.equal(run.action, 'run')
  const ex = planTick({ nowMs: L(2026, 12, 25, 0, 15, 0), base, jitter, saved: { ...saved, retries: 3 }, maxRetries: 3 })
  assert.equal(ex.action, 'exhausted')
})

test('planTick：跨天（saved 是昨天）→ 重新评估，不会误判 done/wait', () => {
  const base = { hour: 0, minute: 5 }
  const jitter = { jitterEnabled: true, jitterSec: 90 }
  const saved = { date: '2026-12-25', targetAt: L(2026, 12, 25, 0, 5, 30), ranAt: L(2026, 12, 25, 0, 5, 40) }
  const p = planTick({ nowMs: L(2026, 12, 26, 0, 0, 10), base, jitter, saved, rand: () => 0.5 })
  assert.notEqual(p.action, 'done')
  assert.equal(p.fresh, true)
  assert.equal(p.ev.date, '2026-12-26')
  assert.equal(p.action, 'idle')
})

test('planTick：开着浮动且当天目标已抽、需要到点才 run：早 1 秒 idle、到点 run', () => {
  const base = { hour: 0, minute: 5 }
  const jitter = { jitterEnabled: true, jitterSec: 90, earliestMinute: 2 }
  const target = L(2026, 12, 25, 0, 5, 50)
  const saved = { date: '2026-12-25', targetAt: target }
  assert.equal(planTick({ nowMs: target - 1000, base, jitter, saved }).action, 'idle')
  assert.equal(planTick({ nowMs: target - 1, base, jitter, saved }).action, 'idle')
  assert.equal(planTick({ nowMs: target, base, jitter, saved }).action, 'run')
})

test('planTick：新的一天第一次评估给出 fresh=true 与目标（调用方落盘后下一次沿用不变）', () => {
  const base = { hour: 0, minute: 2 }
  const jitter = { jitterEnabled: true, jitterSec: 120, earliestMinute: 2 }
  const now = L(2026, 12, 26, 0, 0, 5)
  let calls = 0
  const first = planTick({ nowMs: now, base, jitter, saved: undefined, rand: () => { calls++; return 0.0 } })
  assert.equal(first.fresh, true)
  assert.equal(first.action, 'idle')
  assert.equal(calls, 1, '只应抽一次随机')
  assert.ok(first.ev.targetAt >= L(2026, 12, 26, 0, 2, 0), '目标不早于 00:02:00')
  // 落盘后第二个 tick 不再抽随机
  const savedNow = { date: first.ev.date, targetAt: first.ev.targetAt }
  const second = planTick({ nowMs: now + 15000, base, jitter, saved: savedNow, rand: () => { throw new Error('不应再抽随机') } })
  assert.equal(second.fresh, false)
  assert.equal(second.ev.targetAt, first.ev.targetAt)
  assert.equal(second.action, 'idle')
})

test('planTick：不开浮动 → 到点 run，不到点 idle，fresh 永远 false', () => {
  const base = { hour: 0, minute: 5 }
  const jitter = { jitterEnabled: false, jitterSec: 90 }
  const idle = planTick({ nowMs: L(2026, 12, 26, 0, 4, 59), base, jitter, saved: undefined })
  assert.equal(idle.action, 'idle')
  assert.equal(idle.fresh, false)
  const run = planTick({ nowMs: L(2026, 12, 26, 0, 5, 0), base, jitter, saved: undefined })
  assert.equal(run.action, 'run')
  assert.equal(run.fresh, false)
})
