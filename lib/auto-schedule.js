/**
 * 每日自动任务的「排程 + 随机浮动」纯逻辑（不依赖任何运行时、可单测）。
 *
 * ## 为什么需要浮动
 *
 * 每天 00:05:00 整、精确到秒地去打签到接口，看起来就像机器人。灵犀侧
 * 有风控前科；把每次执行时间在 **1~2 分钟范围内随机平移** 能避开整点特征。
 *
 * ## 关键约束：浮动后的时间必须是「新的一天」
 *
 * 签到按自然日结算（00:00 切日）。如果把时间设成 00:01 又开了浮动，负向浮动
 * 可能把执行推到前一天 23:59 之后 —— 那就变成补签「昨天」，今天反而没签。
 * 所以开了浮动后有一个**最早允许时刻**（默认 00:02:00）：
 *   - 基准时间早于「最早时刻 + 最大浮动」时，基准被抬到「最早时刻 + 最大浮动」
 *     （00:02 + 00:01:59 ≈ 00:03:59），这样减去最大负向浮动也不会早于 00:02；
 *   - 更一般地：实际执行时间 = 基准 + offset，offset ∈ [-maxJitterSec, +maxJitterSec]，
 *     但结果绝不允许早于 **当天 00:00:00 + 最早时刻**（默认 00:02:00）。
 * 也就是无论怎么随机，落点都 ≥ 新一天的 00:02:00，绝不会串到前一天。
 *
 * ## 两次随机：一次决定「今天几点做」，不反复抖动
 *
 * 若每次 tick 都重新随机一个时刻，会出现「抖动到未来又回去」的闪烁。做法：
 * 每个「任务 + 日期」第一次进入评估时，随机抽一个当天的固定目标时刻，存进
 * 持久化状态文件；之后所有 tick 都只跟这个固定时刻比较，跨重启也不变。
 *
 * @module auto-schedule
 */

/** 最早允许的时刻：开了浮动后实际执行时间不得早于当天的这个点（分钟数） */
export const DEFAULT_EARLIEST_MINUTE = 2

/** 浮动范围：±1~2 分钟（秒） */
export const JITTER_MIN_SEC = 60
export const JITTER_MAX_SEC = 120

/** 把任意输入夹成合法的浮动秒数（0 表示不开浮动，否则落在 60..120） */
export function clampJitterSec(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  if (n <= 0) return 0
  return Math.min(JITTER_MAX_SEC, Math.max(JITTER_MIN_SEC, Math.trunc(n)))
}

/**
 * 时间 → 「当天秒数」。
 * @param {Date|number} d
 * @returns {number} 0..86399
 */
export function secondsOfDay(d) {
  const t = d instanceof Date ? d : new Date(d)
  return t.getHours() * 3600 + t.getMinutes() * 60 + t.getSeconds()
}

/**
 * 本地日期字符串 YYYY-MM-DD。
 * @param {Date|number} [d]
 */
export function localDateOf(d = new Date()) {
  const t = d instanceof Date ? d : new Date(d)
  const p = (n) => String(n).padStart(2, '0')
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`
}

/**
 * 把「基准 时:分」解析成当天秒数，并套用浮动与最早时刻规则。
 *
 * @param {{hour:number, minute:number}} base 用户配置的基准时间（本地）
 * @param {{jitterEnabled?:boolean, jitterSec?:number, earliestMinute?:number}} [opts]
 * @returns {{baseSec:number, earliestSec:number, jitterSec:number, targetAt:number[]}}
 *   targetAt 是候选执行时刻（当天秒数，可能 2 个）：当窗口被「最早时刻」夹扁时，
 *   给出 `[earliest, earliest + 可用宽度]`；没夹扁时只有一个 `[lo, hi]` 区间语义。
 *   实际随机在 `pickTargetSec` 里做。
 */

/**
 * 给定基准时间与浮动设置，算出当天的「目标秒数」区间 [lo, hi]。
 *
 * 规则：
 * - 不开浮动（jitterEnabled=false 或 jitterSec=0）：**严格按基准时间**，
 *   `lo = hi = baseSec`（保持老行为：到点就做）。
 * - 开浮动：基准 ± jitterSec 得 `[base-j, base+j]`，再与「最早时刻」取交：
 *   `lo = max(earliestSec, base-j)`，`hi = max(lo, base+j)`。
 *   若基准太早（base+j < earliestSec），区间塌缩到 `[earliestSec, earliestSec]`；
 *   若用户把基准设得早但 jitter 很大，下界被抬到 earliestSec，上界仍是 base+j。
 * - 最早时刻本身也夹在 [0, 86399]。
 *
 * @param {number} baseSec 基准时间（当天秒数）
 * @param {{jitterEnabled?:boolean, jitterSec?:number, earliestMinute?:number}} [opts]
 * @returns {{lo:number, hi:number, jitterApplied:boolean}}
 */
export function targetWindowSec(baseSec, opts = {}) {
  const b = Math.min(86399, Math.max(0, Math.trunc(Number(baseSec) || 0)))
  const jitterEnabled = opts.jitterEnabled === true
  const jitterSec = jitterEnabled ? clampJitterSec(opts.jitterSec) : 0
  if (jitterSec <= 0) return { lo: b, hi: b, jitterApplied: false }
  const earliestMinute =
    Number.isFinite(Number(opts.earliestMinute)) && Number(opts.earliestMinute) >= 0
      ? Math.trunc(Number(opts.earliestMinute))
      : DEFAULT_EARLIEST_MINUTE
  const earliestSec = Math.min(86399, Math.max(0, earliestMinute * 60))
  let lo = Math.max(earliestSec, b - jitterSec)
  let hi = b + jitterSec
  if (hi < lo) {
    // 基准时间本身太早（基准 + 浮动 仍早于最早时刻）→ 整个窗口被最早时刻截断。
    // 这时给出 [earliest, earliest + 2*jitter] 的随机窗，既有随机性又绝不早于最早时刻。
    hi = Math.min(86399, lo + 2 * jitterSec)
  }
  return { lo, hi, jitterApplied: true }
}

/**
 * 抽一个落在窗口 [lo, hi] 的整数秒。
 * @param {{lo:number, hi:number}} win
 * @param {() => number} [rand] 返回 [0,1) 的函数（默认 Math.random）
 */
export function pickTargetSec(win, rand = Math.random) {
  const { lo, hi } = win
  if (hi <= lo) return lo
  const r = Math.max(0, Math.min(0.999999999, Number(rand()) || 0))
  return lo + Math.floor(r * (hi - lo + 1))
}

/**
 * 当天「目标时刻」→ 毫秒时间戳。
 * @param {string} date `YYYY-MM-DD`
 * @param {number} sec 当天秒数
 */
export function dateAtSec(date, sec) {
  const [y, m, d] = String(date).split('-').map(Number)
  const t = new Date(y, (m || 1) - 1, d || 1, 0, 0, 0, 0)
  t.setSeconds(Math.max(0, Math.trunc(sec)))
  return t.getTime()
}

/**
 * 判断「此刻是否该执行」并给出（必要时新抽取的）当天目标时刻。
 *
 * @param {object} input
 * @param {number} input.nowMs           当前时刻（毫秒）
 * @param {{hour:number, minute:number}} input.base 基准时间（本地时区）
 * @param {{jitterEnabled?:boolean, jitterSec?:number, earliestMinute?:number}} [input.jitter]
 * @param {{date:string, targetAt:number}} [input.saved] 之前抽好的当天目标（持久化读回）
 * @param {() => number} [input.rand]
 * @returns {{date:string, due:boolean, targetAt:number, rawTargetAt:number, win:{lo:number,hi:number}, fresh:boolean}}
 *   `due` = nowMs ≥ 当天目标时刻；`fresh` = 这个目标时刻是这次新抽的（调用方应立刻持久化）。
 *   `rawTargetAt` = 不套浮动/最早时刻的基准时刻（用于日志/界面参考）。
 */
export function evaluateDue({ nowMs, base, jitter, saved, rand = Math.random }) {
  const date = localDateOf(nowMs)
  const baseSec = (Math.max(0, Math.min(23, Math.trunc(Number(base?.hour) || 0))) * 3600) +
    Math.max(0, Math.min(59, Math.trunc(Number(base?.minute) || 0))) * 60
  const j = {
    jitterEnabled: jitter?.jitterEnabled === true,
    jitterSec: Number(jitter?.jitterSec) || 0,
    earliestMinute: jitter?.earliestMinute,
  }
  const win = targetWindowSec(baseSec, j)
  const rawTargetAt = dateAtSec(date, baseSec)

  // 已有当天的目标且仍落在今天有效窗口内 → 沿用（不重复抖动）
  if (saved && saved.date === date && Number.isFinite(saved.targetAt)) {
    const sec = secondsOfDay(saved.targetAt)
    // saved 必须确实属于当天，且在窗口内（配置改了 → 重抽）
    if (localDateOf(saved.targetAt) === date && sec >= win.lo && sec <= win.hi) {
      return { date, due: nowMs >= saved.targetAt, targetAt: saved.targetAt, rawTargetAt, win, fresh: false }
    }
  }
  // 不开浮动：目标就是基准时刻，没有「随机抽签」这回事（fresh=false）
  if (!win.jitterApplied) {
    return { date, due: nowMs >= rawTargetAt, targetAt: rawTargetAt, rawTargetAt, win, fresh: false }
  }
  const targetSec = pickTargetSec(win, rand)
  const targetAt = dateAtSec(date, targetSec)
  return { date, due: nowMs >= targetAt, targetAt, rawTargetAt, win, fresh: true }
}

/**
 * 下一次（或今天尚未到点时）的展示用时间戳，供界面「下次执行：…」使用。
 * 不开浮动时就是明天的基准时刻；开浮动且今天目标还没到则给今天的目标，否则给明日的
 * 预期最早时刻（明天目标要明天才抽，这里给窗口下界，标注「约」）。
 *
 * @returns {number|null}
 */
export function nextPreviewAt(nowMs, base, jitter, saved) {
  const date = localDateOf(nowMs)
  const baseSec = (Math.max(0, Math.min(23, Math.trunc(Number(base?.hour) || 0))) * 3600) +
    Math.max(0, Math.min(59, Math.trunc(Number(base?.minute) || 0))) * 60
  const j = {
    jitterEnabled: jitter?.jitterEnabled === true,
    jitterSec: Number(jitter?.jitterSec) || 0,
    earliestMinute: jitter?.earliestMinute,
  }
  const win = targetWindowSec(baseSec, j)
  if (saved && saved.date === date && Number.isFinite(saved.targetAt) && saved.targetAt > nowMs) return saved.targetAt
  // 今天窗口还没到 → 今天窗口下界/目标
  const todayAt = dateAtSec(date, pickTargetSec(win, Math.random))
  const tomorrowAt = todayAt + 24 * 3600 * 1000
  if (!j.jitterEnabled || !(Number(j.jitterSec) > 0)) {
    // 不开浮动：下一个基准时刻
    const todayBase = dateAtSec(date, baseSec)
    return todayBase > nowMs ? todayBase : todayBase + 24 * 3600 * 1000
  }
  return todayAt > nowMs ? todayAt : tomorrowAt
}

/** 格式化为本地 `HH:MM:SS`（日志/界面提示用） */
export function formatHMS(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/**
 * 一个 tick 的决策（纯逻辑，索引侧只负责按 action 执行）。
 *
 * @param {object} input
 * @param {number} input.nowMs
 * @param {{hour:number, minute:number}} input.base
 * @param {{jitterEnabled?:boolean, jitterSec?:number, earliestMinute?:number}} input.jitter
 * @param {{date:string, targetAt?:number, ranAt?:number, nextRetryAt?:number, retries?:number}|undefined} input.saved
 * @param {number} [input.maxRetries]
 * @param {() => number} [input.rand]
 * @returns {{action:'done'|'exhausted'|'wait'|'idle'|'run', fresh:boolean, ev?:object}}
 *   - `done`：今天已经成功执行过
 *   - `exhausted`：今天失败重试次数已用尽
 *   - `wait`：失败后等重试时间还没到
 *   - `idle`：目标时刻还没到（fresh=true 时调用方应把 ev.targetAt 落盘）
 *   - `run`：到点，该执行了
 */
export function planTick({ nowMs, base, jitter, saved, maxRetries = 3, rand = Math.random }) {
  const today = localDateOf(nowMs)
  if (saved && saved.date === today) {
    if (typeof saved.ranAt === 'number') return { action: 'done', fresh: false }
    if (typeof saved.retries === 'number' && saved.retries >= maxRetries) return { action: 'exhausted', fresh: false }
    if (typeof saved.nextRetryAt === 'number' && nowMs < saved.nextRetryAt) return { action: 'wait', fresh: false }
  }
  const ev = evaluateDue({ nowMs, base, jitter, saved, rand })
  return { action: ev.due ? 'run' : 'idle', fresh: ev.fresh, ev }
}

/**
 * 界面展示用的「下次执行」时刻：
 * - 今天的目标已抽且还没到 → 就给它（确定值）；
 * - 今天已抽且已过 → 明天窗口里重新抽一个（展示为「约」，精确值要明天才抽）；
 * - 今天还没抽 → 先抽今天窗口（能落在未来才给），否则给明天窗口的下界。
 * 不开浮动时退化为「下一个基准时刻」。
 *
 * @param {number} nowMs
 * @param {{hour:number, minute:number}} base
 * @param {{jitterEnabled?:boolean, jitterSec?:number, earliestMinute?:number}} jitter
 * @param {{date:string, targetAt:number}|null|undefined} saved
 * @param {boolean} [doneToday] 今天是否已经完成（完成过 → 下一个就是明天）
 * @param {() => number} [rand]
 * @returns {{at:number, approximate:boolean, date:string}}
 */
export function nextRunInfo(nowMs, base, jitter, saved, doneToday = false, rand = Math.random) {
  const today = localDateOf(nowMs)
  const tomorrowMs = nowMs + 24 * 3600 * 1000
  if (!doneToday) {
    if (saved && saved.date === today && Number.isFinite(saved.targetAt) && saved.targetAt > nowMs) {
      return { at: saved.targetAt, approximate: false, date: today }
    }
    // 今天失败过、正在等重试 → 给重试时刻
    if (saved && saved.date === today && Number.isFinite(saved.nextRetryAt) && saved.nextRetryAt > nowMs) {
      return { at: saved.nextRetryAt, approximate: false, date: today }
    }
    const todayEv = evaluateDue({ nowMs, base, jitter, saved, rand })
    // 今天还没完成、目标也还没到：把今天窗口里抽到的目标给出去（还没落盘 → 标「约」）
    if (todayEv.due === false && (!saved || saved.date !== today)) {
      return { at: todayEv.targetAt, approximate: true, date: today }
    }
  }
  const ev = evaluateDue({ nowMs: tomorrowMs, base, jitter: saved, rand })
  return { at: ev.targetAt, approximate: true, date: ev.date }
}
