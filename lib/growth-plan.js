/**
 * 灵犀「成长计划」（2026-12-22 灵犀 2.0 起）接口客户端。
 *
 * ## 与老的「每日签到」什么关系
 *
 * 老接口 `GET /api/public/v1/tasks?date=` 仍返回 `daily_check_in`，但 2.0 的
 * 成长计划才是官方的签到/任务中心：
 *
 * - 老的 `daily_check_in` 在 2.0 里对应成长计划的 **每日登录奖励**
 *   (`GET /api/public/v1/growth_plan` → `login_reward` / `daily_check_in`)：
 *   体验版每天 100 智点、每月上限 1500；订阅用户每天 200、无月度上限；
 *   领取后 31 天有效。
 * - 领奖接口从 `/api/public/v1/tasks/{key}/claim?date=` 换成了
 *   `POST /api/public/v1/growth_plan/tasks/{taskKey}/claim`
 *   （里程碑额外带 `{ period_key }` body）。
 * - 老接口的 `extra.check_in_days`（7 天周期）已经过时，成长计划里没有
 *   7 天签到格；换成了 **连续活跃奖励**（里程碑：连续专家模式对话 3/7/14/28 天）
 *   + 每日任务（每日专家模式对话 +50）+ 成长任务（一次性）。
 *
 * ## 接口清单（均实测 2026-12-22）
 *
 * | 用途 | 方法与路径 |
 * |---|---|
 * | 入口判定 | `GET /api/public/v1/growth_plan/entry` → `{ target: 'growth_plan' | 'legacy_task_center' | 'blocked' }` |
 * | 总览 | `GET /api/public/v1/growth_plan` → `{ login_reward, tasks, milestones }` |
 * | 领奖 | `POST /api/public/v1/growth_plan/tasks/{taskKey}/claim`；里程碑带 `{ period_key }` |
 *
 * 只读时用 GET。**领取仍然走老接口的 claimTask 会失败**——必须走这里。
 *
 * @module growth-plan
 */

const BASE = 'https://lingxi.wps.cn'
const GROWTH_PATH = '/api/public/v1/growth_plan'

/** 成长计划在某个账号上是否启用。返回 `{ target, reason }` 或 null（失败）。 */
export async function fetchGrowthEntry(cred) {
  const r = await growthFetch(cred, `${GROWTH_PATH}/entry`)
  if (!r.ok || r.json?.result !== 'ok') return null
  const d = r.json.data ?? {}
  return { target: d.target ?? '', reason: d.reason ?? '' }
}

/**
 * 拉成长计划总览。
 *
 * @returns {Promise<object|null>} 失败返回 null（调用方降级到老 `/tasks`）
 */
export async function fetchGrowthPlan(cred) {
  const r = await growthFetch(cred, GROWTH_PATH)
  if (!r.ok || r.json?.result !== 'ok' || r.json?.v7code !== 0) return null
  const d = r.json.data ?? {}
  if (!Array.isArray(d.login_reward) || !Array.isArray(d.tasks) || !Array.isArray(d.milestones)) return null
  return normalizePlan(d)
}

/**
 * 领一个成长计划奖励。
 *
 * @param {object} cred
 * @param {{taskKey:string, kind:'login'|'task'|'milestone', periodKey?:string|null}} target
 * @returns {Promise<{ok:boolean, taskKey:string, status?:string, rewardAmount?:number, error?:string, raw?:object}>}
 */
export async function claimGrowthReward(cred, target) {
  const taskKey = String(target?.taskKey ?? '')
  if (!/^[A-Za-z0-9_-]+$/.test(taskKey)) {
    return { ok: false, taskKey, error: 'invalid task_key' }
  }
  const body = target?.kind === 'milestone' && target?.periodKey ? { period_key: target.periodKey } : undefined
  const r = await growthFetch(cred, `${GROWTH_PATH}/tasks/${encodeURIComponent(taskKey)}/claim`, {
    method: 'POST',
    body,
  })
  if (!r.ok) {
    const msg = r.json?.hint || r.json?.msg || `claim -> HTTP ${r.status}`
    return { ok: false, taskKey, error: msg }
  }
  const d = r.json?.data ?? {}
  return {
    ok: true,
    taskKey,
    periodKey: d.period_key ?? null,
    status: d.status ?? 'claimed',
    rewardAmount: Number(d.reward_amount ?? 0),
    baseAmount: d.base_reward_amount ?? null,
    subscriptionBonusAmount: d.subscription_bonus_amount ?? null,
    claimedAt: d.claimed_at ?? null,
    expiresAt: d.expires_at ?? null,
    raw: d,
  }
}

// ─────────────────────────────────────────────────────────────
// 内部
// ─────────────────────────────────────────────────────────────

async function growthFetch(cred, path, opts = {}) {
  const method = opts.method ?? 'GET'
  const headers = {
    'Content-Type': 'application/json',
    'X-Client-Type': 'wps-pc',
    'X-Client-Channel': 'lingxiapp',
    'X-Biz-Type': 'lingxi',
    'X-Client-Product': 'lingxi',
    'X-Client-Language': 'zh-CN',
    'User-Agent': 'Lingxi/1.3.41',
    Cookie: `kso_sid=${cred.kso_sid}; wps_sid=${cred.wps_sid}; uid=${cred.uid}`,
  }
  try {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(20_000),
    })
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      /* 非 JSON */
    }
    return { ok: res.ok, status: res.status, json }
  } catch (e) {
    return { ok: false, status: 0, json: null, error: String(e?.message ?? e) }
  }
}

/**
 * 把上游成长计划响应归一化成界面好渲染的形状（camelCase，字段全部保留）。
 */
function normalizePlan(d) {
  const login = (Array.isArray(d.login_reward) ? d.login_reward : []).map((x) => ({
    taskKey: x.task_key ?? '',
    title: x.title ?? '',
    description: x.description ?? '',
    periodKey: x.period_key ?? '',
    rewardAmount: Number(x.reward_amount ?? 0),
    status: x.status ?? '', // claimable | claimed | limit_reached
    rewardDurationDays: x.reward_duration_days ?? null,
    claimedAt: x.claimed_at ?? null,
    expiresAt: x.expires_at ?? null,
    tier: x.current_reward_tier ?? 'free',
    monthlyClaimed: Number(x.monthly_free_claimed_amount ?? 0),
    freeMonthlyLimit: x.free_monthly_reward_limit ?? null,
    monthlyResetAt: x.monthly_reset_at ?? null,
    freeAmount: x.free_reward_amount ?? null,
    subscriberAmount: x.subscriber_reward_amount ?? null,
    subscriberMonthlyLimit: x.subscriber_monthly_reward_limit ?? null,
  }))

  const tasks = (Array.isArray(d.tasks) ? d.tasks : []).map((x) => ({
    taskKey: x.task_key ?? '',
    title: x.title ?? '',
    description: x.description ?? '',
    periodKey: x.period_key ?? '',
    rewardAmount: Number(x.reward_amount ?? 0),
    status: x.status ?? '', // incomplete | claimable | claimed
    frequency: x.frequency ?? '', // daily | one_time
    action: x.action ?? '',
    badge: x.badge ?? '',
    claimedAt: x.claimed_at ?? null,
    expiresAt: x.expires_at ?? null,
  }))

  const milestones = (Array.isArray(d.milestones) ? d.milestones : []).map((m) => ({
    taskKey: m.task_key ?? '',
    title: m.title ?? '',
    description: m.description ?? '',
    badge: m.badge ?? '',
    tier: m.current_reward_tier ?? 'free',
    cycleDays: m.cycle_days ?? 28,
    cycleStartDate: m.cycle_start_date ?? '',
    consecutiveDays: Number(m.consecutive_days ?? 0),
    todayCompleted: m.today_completed === true,
    cycleCompleted: m.cycle_completed === true,
    nextRewardDay: m.next_reward_day ?? null,
    daysToNext: m.days_to_next_reward ?? null,
    nodes: (Array.isArray(m.nodes) ? m.nodes : []).map(normalizeNode),
    pendingRewards: (Array.isArray(m.pending_rewards) ? m.pending_rewards : []).map(normalizeNode),
  }))

  return { userId: d.user_id ?? '', loginReward: login, tasks, milestones }
}

function normalizeNode(n) {
  return {
    taskKey: n.task_key ?? '',
    day: n.day ?? null,
    periodKey: n.period_key ?? '',
    rewardAmount: Number(n.reward_amount ?? 0),
    baseAmount: n.base_reward_amount ?? null,
    subscriptionBonusAmount: n.subscription_bonus_amount ?? null,
    freeAmount: n.free_reward_amount ?? null,
    subscriberAmount: n.subscriber_reward_amount ?? null,
    // 节点自己的档位（官方归一化字段 reward_tier：free | subscriber）；节点是发奖时锁定的档位，可能落后于账号当前档位
    tier: n.reward_tier ?? '',
    status: n.status ?? '', // locked | claimable | claimed | expired
    reachedAt: n.reached_at ?? null,
    claimDeadline: n.claim_deadline ?? null,
    claimedAt: n.claimed_at ?? null,
    expiresAt: n.expires_at ?? null,
    rewardDurationDays: n.reward_duration_days ?? null,
  }
}
