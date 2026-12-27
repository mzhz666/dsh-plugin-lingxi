/**
 * 成长计划后端映射（lib/index.js 的 growthToTasks）+ 领奖路由的离线测试（2026-12-27 审计新增）。
 *
 * 和 autocheckin-multi.test.mjs 一个思路：从 lib/index.js 里抠出纯函数源码，在 new Function 里跑同一份源码。
 * 覆盖：
 *   1) login_reward / tasks(daily、one_time) / milestones(nodes、pendingRewards) 全部映射到界面消费的形状
 *   2) 节点自带 taskKey 时优先节点自己的，否则继承所属里程碑 taskKey
 *   3) 上游出现未知 frequency 的任务不丢失（兜底进 oneTime 列表）
 *   4) claimAny 对 milestone：带 kind+periodKey 直接走领奖；不带 kind 时能从里程碑待领节点反查 periodKey
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = readFileSync(join(repoRoot, 'lib/index.js'), 'utf8')

function pick(name) {
  let start = src.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `源码里找不到 ${name}`)
  if (src.slice(start - 6, start) === 'async ') start -= 6 // 保留 async 前缀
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

/** 载入 growthToTasks（注入 TASK_DAILY_CHECK_IN）与 claimAny（注入 fetchGrowthPlan / claimGrowth / claimTask 桩） */
function load() {
  const growthToTasks = new Function('TASK_DAILY_CHECK_IN', `${pick('growthToTasks')}\nreturn growthToTasks`)('daily_check_in')
  const calls = []
  const claimAny = new Function(
    'fetchGrowthPlan',
    'claimGrowth',
    'claimTask',
    `${pick('claimAny')}\nreturn claimAny`,
  )(
    async () => currentPlan,
    async (_cred, target) => {
      calls.push(target)
      return { taskKey: target.taskKey, rewardAmount: 200, status: 'claimed', periodKey: target.periodKey }
    },
    async () => ({ taskKey: 'legacy' }),
  )
  let currentPlan = null
  return { growthToTasks, claimAny, calls, setPlan: (p) => (currentPlan = p) }
}

const node = (day, status, periodKey, extra = {}) => ({
  taskKey: extra.taskKey ?? '',
  day,
  rewardAmount: extra.rewardAmount ?? [100, 200, 300, 500][Math.floor(day / 7)] ?? 0,
  freeAmount: 100,
  subscriberAmount: 200,
  status,
  periodKey,
  claimDeadline: null,
  expiresAt: null,
})

const mkPlan = (over = {}) => ({
  userId: 'u1',
  loginReward: [{ taskKey: 'daily_check_in', title: '每日登录奖励', status: 'claimable', periodKey: '20261227', rewardAmount: 100, tier: 'free', freeAmount: 100, subscriberAmount: 200, monthlyClaimed: 500, freeMonthlyLimit: 1500, monthlyResetAt: '2027-01-01T00:00:00+08:00', expiresAt: null, claimedAt: null, rewardDurationDays: 31 }],
  tasks: [
    { taskKey: 'daily_expert_mode', title: '每日专家模式对话', status: 'claimable', frequency: 'daily', rewardAmount: 50, periodKey: '20261227', action: 'expert_mode' },
    { taskKey: 'try_memory', title: '体验记忆能力', status: 'claimable', frequency: 'one_time', rewardAmount: 100, periodKey: 'once', action: 'memory' },
  ],
  milestones: [{
    taskKey: 'expert_dialogue_milestone', title: '连续活跃奖励', description: 'd', tier: 'free', cycleDays: 28, cycleStartDate: '2026-12-21', consecutiveDays: 7, todayCompleted: true, nextRewardDay: 14, daysToNext: 7,
    nodes: [node(3, 'claimed', '20261221_d3'), node(7, 'claimable', '20261221_d7', { rewardAmount: 200 }), node(14, 'locked', ''), node(28, 'locked', '')],
    pendingRewards: [],
  }],
  ...over,
})

test('growthToTasks：三类奖励都映射到界面形状，且都带可领状态与 periodKey', () => {
  const { growthToTasks } = load()
  const out = growthToTasks(mkPlan(), '2026-12-27')
  assert.equal(out.source, 'growth_plan')
  assert.equal(out.checkIn.canSignInToday, true)
  assert.equal(out.checkIn.periodKey, '20261227')
  assert.equal(out.growth.dailyTasks.length, 1)
  assert.equal(out.growth.dailyTasks[0].status, 'claimable')
  assert.equal(out.oneTime.length, 1)
  const m = out.growth.milestones[0]
  assert.equal(m.taskKey, 'expert_dialogue_milestone')
  const d7 = m.nodes.find((n) => n.day === 7)
  assert.equal(d7.status, 'claimable')
  assert.equal(d7.periodKey, '20261221_d7')
  assert.equal(d7.taskKey, 'expert_dialogue_milestone', '节点没自带 taskKey 时继承里程碑的')
})

test('growthToTasks：节点自带 taskKey 时优先节点自己的', () => {
  const { growthToTasks } = load()
  const p = mkPlan()
  p.milestones[0].nodes[1].taskKey = 'daily_other_task'
  p.milestones[0].pendingRewards = [node(14, 'claimable', '20261221_d14', { taskKey: 'pending_own_task', rewardAmount: 300 })]
  const m = growthToTasks(p, '2026-12-27').growth.milestones[0]
  assert.equal(m.nodes[1].taskKey, 'daily_other_task')
  assert.equal(m.pendingRewards[0].taskKey, 'pending_own_task')
})

test('growthToTasks：上游未知 frequency 的任务仍出现在 oneTime 里（不丢失）', () => {
  const { growthToTasks } = load()
  const p = mkPlan()
  p.tasks.push({ taskKey: 'try_new_thing', title: '新类型任务', status: 'claimable', frequency: 'weekly', rewardAmount: 80, periodKey: '2026W52', action: 'x' })
  const out = growthToTasks(p, '2026-12-27')
  assert.ok(out.oneTime.some((t) => t.taskKey === 'try_new_thing' && t.status === 'claimable' && t.reward === 80))
  assert.equal(out.oneTime.find((t) => t.taskKey === 'try_new_thing').frequency, 'weekly')
  assert.equal(out.growth.dailyTasks.length, 1)
})

test('claimAny：带 kind=milestone + periodKey 直接走 growth 领奖（带 period_key）', async () => {
  const { claimAny, calls } = load()
  const r = await claimAny({}, { taskKey: 'expert_dialogue_milestone', kind: 'milestone', periodKey: '20261221_d7' })
  assert.equal(r.status, 'claimed')
  assert.deepEqual(calls, [{ taskKey: 'expert_dialogue_milestone', kind: 'milestone', periodKey: '20261221_d7' }])
})

test('claimAny：不带 kind 时能从里程碑的 claimable 节点反查到 periodKey', async () => {
  const { claimAny, calls, setPlan } = load()
  setPlan(mkPlan())
  await claimAny({}, { taskKey: 'expert_dialogue_milestone' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'milestone')
  assert.equal(calls[0].periodKey, '20261221_d7')
})

test('claimAny：只给 periodKey 而不给 kind 时，也按该 periodKey 找到节点', async () => {
  const { claimAny, calls, setPlan } = load()
  const p = mkPlan()
  p.milestones[0].pendingRewards = [node(14, 'claimable', '20261221_d14', { taskKey: 'x', rewardAmount: 300 })]
  setPlan(p)
  await claimAny({}, { taskKey: 'expert_dialogue_milestone', periodKey: '20261221_d14' })
  assert.equal(calls[0].periodKey, '20261221_d14')
  assert.equal(calls[0].kind, 'milestone')
})

test('claimAny：daily / one_time 任务与每日登录走各自 kind', async () => {
  const { claimAny, calls, setPlan } = load()
  setPlan(mkPlan())
  await claimAny({}, { taskKey: 'daily_expert_mode' })
  await claimAny({}, { taskKey: 'try_memory' })
  await claimAny({}, { taskKey: 'daily_check_in' })
  assert.deepEqual(calls.map((c) => c.kind), ['task', 'task', 'login'])
})
