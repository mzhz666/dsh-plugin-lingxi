/**
 * 自动签到（多账号）的离线测试
 *
 * > **本文件由 [@Simon404Error](https://github.com/Simon404Error) 编写**
 * > （PR #1），随 v4.0.0 采用。原样保留，未作修改。。
 *
 * ## 测试什么
 *
 * 重点不是「能不能签到」（那要真打上游），而是**多账号下最容易被写错的两处**：
 *
 * 1. **状态按账号分账** —— 甲签了不能让乙被跳过
 * 2. **老状态文件兼容** —— 升级当天不能丢历史，也不能让人重签
 *
 * 所以这里直接测 `dayRecordOf` / `setDayRecord` 的语义（它们是判定与写入的
 * 唯一入口），用一个内存里的假 state 对象，不碰真实文件。
 *
 * 跑法：`node --test test/autocheckin-multi.test.mjs`
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 从 index.js 里抠出 `dayRecordOf` / `setDayRecord` 两个纯函数来测。
 *
 * 为什么不直接 import：index.js 顶部有 `@deepseek-ai/*` 与 `@earendil-works/*`
 * 的 peer import，脱离 DSH 运行时解析不到。这两个函数是纯逻辑、不依赖任何
 * 外部符号，所以用正则把源码片段取出来，在 `new Function` 里跑 —— 测的还是
 * **同一份源码**，不是抄一份副本（抄副本会漂移）。
 */
function loadHelpers() {
  // 用模块自身的位置拼路径，而不是 process.cwd() —— 后者要求必须在仓库根目录跑，
  // 从别处 `node --test <绝对路径>` 就会找不到源码。
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
  const src = readFileSync(join(repoRoot, 'lib/index.js'), 'utf8')

  const pick = (name) => {
    const start = src.indexOf(`function ${name}(`)
    assert.ok(start >= 0, `源码里找不到 ${name}`)
    // 从函数名往后按大括号配平，找到函数结束
    let depth = 0
    let i = src.indexOf('{', start)
    const bodyStart = i
    for (; i < src.length; i++) {
      if (src[i] === '{') depth++
      else if (src[i] === '}') {
        depth--
        if (depth === 0) return src.slice(start, i + 1)
      }
    }
    throw new Error(`${name} 大括号不配平`)
  }

  // 三个函数/常量一起取出来跑（LEGACY_KEY 是它们依赖的常量）
  const code =
    `const LEGACY_ACCOUNT_KEY = '__legacy__'\n` +
    `${pick('dayRecordOf')}\n${pick('setDayRecord')}\n` +
    `return { dayRecordOf, setDayRecord, LEGACY_ACCOUNT_KEY }`
  return new Function(code)()
}

const { dayRecordOf, setDayRecord } = loadHelpers()

/** 造一条账号记录 */
const rec = (ok, extra = {}) => ({ ok, at: 1, ...extra })

test('老格式（单条记录）归给当前账号', () => {
  const legacy = { ok: true, reward: 20, at: 123 }
  // 老格式没有账号维度，只能归给传入的那个账号
  assert.deepEqual(dayRecordOf(legacy, '111'), { ...legacy, legacy: true })
  // 换个账号读到的还是同一条 —— 这正是老格式的局限，升级后写入就会分账
  assert.equal(dayRecordOf(legacy, '222')?.ok, true)
})

test('新格式按账号读取，读不到返回 null', () => {
  const bucket = { 111: rec(true, { reward: 20 }), 222: rec(false, { error: '过期' }) }
  assert.equal(dayRecordOf(bucket, '111').reward, 20)
  assert.equal(dayRecordOf(bucket, '222').error, '过期')
  assert.equal(dayRecordOf(bucket, '333'), null)
  assert.equal(dayRecordOf(bucket, null), null)
})

test('空值/坏值不炸', () => {
  assert.equal(dayRecordOf(null, '111'), null)
  assert.equal(dayRecordOf(undefined, '111'), null)
  assert.equal(dayRecordOf('字符串', '111'), null)
  assert.equal(dayRecordOf(123, '111'), null)
})

test('甲账号签成功不会让乙账号被跳过（核心回归）', () => {
  const state = { days: {} }

  // 甲签到
  setDayRecord(state, '2026-12-09', '111', rec(true, { reward: 20 }))
  assert.equal(dayRecordOf(state.days['2026-12-09'], '111').ok, true)

  // 乙查自己的记录 —— 必须是 null（还没签），不能被甲的成功带过去
  assert.equal(dayRecordOf(state.days['2026-12-09'], '222'), null)

  // 乙签到
  setDayRecord(state, '2026-12-09', '222', rec(true, { reward: 15 }))
  assert.equal(dayRecordOf(state.days['2026-12-09'], '111').reward, 20)
  assert.equal(dayRecordOf(state.days['2026-12-09'], '222').reward, 15)
})

test('老格式迁移：老记录不会被算到别的账号头上（回归）', () => {
  /**
   * 这是拆分 commit 时发现的隐患：
   *
   * 老格式 `days[date] = { ok: true }` 只属于「升级前在用的那个账号」（假定 A）。
   * 如果 A 之外的账号 B 今天来签到，把老记录一并归到 B 名下，
   * A 的签到历史就被 B 的记录覆盖了 —— 表现为「A 明明签过，界面显示没签」。
   *
   * 现在的做法：老记录原样存进 LEGACY_KEY，不归属任何新账号；
   * B 写入自己的记录，A 仍能从 legacy 位读回自己的历史。
   */
  const state = { days: { '2026-12-09': { ok: true, reward: 100, at: 1 } } }

  // A 先查：应读到 legacy 记录（升级当天不会让 A 重签）
  assert.equal(dayRecordOf(state.days['2026-12-09'], 'A')?.ok, true)
  assert.equal(dayRecordOf(state.days['2026-12-09'], 'A')?.legacy, true)

  // B 也查：也读到 legacy（老格式无法区分是谁，这是最不坏的猜测，
  // 且只在「B 还没有自己记录」时生效）
  assert.equal(dayRecordOf(state.days['2026-12-09'], 'B')?.legacy, true)

  // B 写入自己的记录
  setDayRecord(state, '2026-12-09', 'B', rec(true, { reward: 10 }))

  const bucket = state.days['2026-12-09']
  // B 现在读到自己那条，不再是 legacy
  assert.equal(dayRecordOf(bucket, 'B').reward, 10)
  assert.equal(dayRecordOf(bucket, 'B').legacy, undefined)
  // 关键：A 的历史还在（legacy 位没被覆盖），而不是变成「没签」
  assert.equal(dayRecordOf(bucket, 'A')?.ok, true)
  assert.equal(dayRecordOf(bucket, 'A')?.legacy, true)
  assert.equal(bucket.__legacy__.reward, 100)
})

test('重复写同一账号同一天是覆盖，不会堆积', () => {
  const state = { days: {} }
  setDayRecord(state, '2026-12-09', '111', rec(false, { error: '网络错误' }))
  setDayRecord(state, '2026-12-09', '111', rec(true, { reward: 20 }))
  const bucket = state.days['2026-12-09']
  assert.equal(Object.keys(bucket).length, 1)
  assert.equal(bucket['111'].ok, true)
  assert.equal(bucket['111'].error, undefined)
})

test('不同日期互不影响', () => {
  const state = { days: {} }
  setDayRecord(state, '2026-12-08', '111', rec(true, { reward: 20 }))
  setDayRecord(state, '2026-12-09', '111', rec(false, { error: 'x' }))
  assert.equal(dayRecordOf(state.days['2026-12-08'], '111').ok, true)
  assert.equal(dayRecordOf(state.days['2026-12-09'], '111').ok, false)
})

test('setDayRecord 不修改传入的 days 对象（返回新引用）', () => {
  const days = { '2026-12-09': { 111: rec(true) } }
  const state = { days }
  setDayRecord(state, '2026-12-09', '222', rec(true))
  // state.days 是新对象，原对象没被就地改
  assert.notEqual(state.days, days)
  assert.equal(days['2026-12-09']['222'], undefined)
})

test('并发模拟：基于旧快照会丢记录，基于最新快照不会（commit 的修复点）', () => {
  /**
   * 复现修复前的 bug：
   *
   * 定时器和手动签到同时开始，各自读到「今天还没签」的同一份旧快照，
   * 各自写自己那条。若都基于旧快照写回，后写的会把先写的整个覆盖。
   */
  const shared = { days: {} }

  // 两个 "worker" 都先读到旧快照（模拟 runAutoCheckIn 开头的 readAutoCheckInState）
  const snapshotA = JSON.parse(JSON.stringify(shared))
  const snapshotB = JSON.parse(JSON.stringify(shared))

  // A 签字并写回（基于自己的旧快照）—— 这是**错误**的写法
  setDayRecord(snapshotA, '2026-12-09', '111', rec(true, { reward: 20 }))
  shared.days = snapshotA.days

  // B 也基于自己的旧快照写回 —— 覆盖掉 A
  setDayRecord(snapshotB, '2026-12-09', '222', rec(true, { reward: 15 }))
  shared.days = snapshotB.days

  // 结果：只有 B，A 丢了 —— 这就是修复前的表现
  assert.equal(dayRecordOf(shared.days['2026-12-09'], '111'), null, '旧快照写法会丢掉 A 的记录')
  assert.equal(dayRecordOf(shared.days['2026-12-09'], '222').reward, 15)

  /**
   * 修复后的写法：写入前重新读最新状态再合并。
   */
  const fixed = { days: {} }
  const staleA = JSON.parse(JSON.stringify(fixed))
  setDayRecord(staleA, '2026-12-09', '111', rec(true, { reward: 20 }))
  fixed.days = staleA.days

  // B 写入前重新读最新（而不是用自己开头那份旧快照）
  const latestB = JSON.parse(JSON.stringify(fixed))
  setDayRecord(latestB, '2026-12-09', '222', rec(true, { reward: 15 }))
  fixed.days = latestB.days

  // 两条都在
  assert.equal(dayRecordOf(fixed.days['2026-12-09'], '111').reward, 20)
  assert.equal(dayRecordOf(fixed.days['2026-12-09'], '222').reward, 15)
})
