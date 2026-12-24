/**
 * 每步智点的实时计量 + 延迟对账（HTTP 通道专用）。
 *
 * ## 为什么不用账单接口实时查
 *
 * 2026-12-22 实测：上游 `credits/transaction/list/v2` 对「以 tool_calls 结束」
 * 的步骤约 10 分钟后才可见；而 `credits/balance` 的 `total_balance` 在流结束
 * 后约 100ms 就已扣减，且差值与最终账单的 `task_consumed` 一致。所以：
 *
 * 1. **实时**：每个模型请求结束（流关闭）后用 `total_balance` 的差值计量。
 *    同一处理进程里所有 HTTP 调用（主步骤、标题生成、时间线、压缩摘要、
 *    测速……）都登记成 participant，共享同一条串行采样队列：
 *    - 两次采样之间恰好只有一个请求结束 → 差值就是它的真实消耗（精确）；
 *    - 同时结束多个 → 差值按个数均分，标 `estimated`，上层显示「约」，
 *      等账单可见后按 `session_id` / `run_id` 对账改回权威值；
 *    - 没有请求在等却出现差值 → 视为外部消耗，只更新基线。
 * 2. **延迟对账**：每个正常对话步骤（display=true）结束时把
 *    `{ref, uid, sessionId, runId, live, estimated}` 写进
 *    `~/.dsh/dsh-connect-lingxi.credits.json`。约 10 分钟后后台拉一次账单
 *    （只读 GET），按 `session_id` + `action_id(=run_id)` 匹配，把
 *    `task_consumed` 记为权威值 `credits` 并标 `settled`。
 *    界面通过宿主路由读这份对账结果。
 * 3. **宿主内部调用**（标题生成、时间线报告、压缩摘要等，带 `purpose`）也真扣钱。
 *    它们同样各自建会话、领 run，所以账单同样能按 `session_id + run_id` 对上。
 *    这类记录以 `kind:'internal'` 落盘，并带上宿主会话 id（`hostSessionId`）与
 *    开始时间（`startedAt`）；界面按 `hostSessionId` 取回后，归到开始时间所在的
 *    那一轮，和主对话步骤一起显示为「本轮消耗」。
 *
 * 对账/采样失败都不影响对话，只让数字晚一点变准。
 *
 * @module credit-meter
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 对账数据文件 */
export function defaultCreditDataFile() {
  return join(homedir(), '.dsh', 'dsh-connect-lingxi.credits.json')
}

/** 账单可见延迟：实测约 10 分钟，首次检查放在 10 分 20 秒后 */
const FIRST_CHECK_DELAY_MS = 10 * 60_000 + 20_000
/** 未命中时的重试间隔（最后一次之后一直用它） */
const RETRY_DELAYS_MS = [60_000, 120_000, 120_000, 120_000, 180_000, 300_000]
/** 超过这个年龄还没对上就放弃 */
const MAX_RECONCILE_AGE_MS = 45 * 60_000
/** 已结算 / 放弃的记录保留时长 */
const PRUNE_AGE_MS = 24 * 3600_000
const MAX_RECORDS = 300
/** 余额采样：流刚结束时可能还没结算完，间隔重试 */
const BALANCE_RETRY_DELAYS_MS = [120, 150, 200, 250, 300, 400]
/** 后台 tick 间隔（只读本地文件判断有没有到期的记录，不总是打网络） */
const TICK_MS = 30_000

const isNum = (v) => typeof v === 'number' && Number.isFinite(v)

/**
 * @param {object} options
 * @param {string} [options.dataFile]          对账文件路径
 * @param {object} options.io
 * @param {() => Promise<{uid:string, balance:number}|null>} options.io.readBalance
 * @param {(sinceMs:number) => Promise<Array>}  options.io.readLedger  拉到 sinceMs 为止的账单记录
 * @param {() => string|null}                   [options.io.currentUid] 当前账号 uid（用于只对当前账号的记录对账）
 * @param {object} [options.logger]
 * @param {boolean} [options.verbose]
 * @param {() => number} [options.now]
 * @param {(ms:number) => Promise<void>} [options.sleep]
 * @param {object} [options.tuning]            测试用的节奏参数覆盖
 */
export function createCreditMeter(options = {}) {
  const io = options.io ?? {}
  const logger = options.logger ?? console
  const verbose = options.verbose === true
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  const dataFile = options.dataFile ?? defaultCreditDataFile()
  const tuning = options.tuning ?? {}
  const firstCheckDelayMs = tuning.firstCheckDelayMs ?? FIRST_CHECK_DELAY_MS
  const retryDelaysMs = tuning.retryDelaysMs ?? RETRY_DELAYS_MS
  const maxReconcileAgeMs = tuning.maxReconcileAgeMs ?? MAX_RECONCILE_AGE_MS
  const balanceRetryDelaysMs = tuning.balanceRetryDelaysMs ?? BALANCE_RETRY_DELAYS_MS
  const tickMs = tuning.tickMs ?? TICK_MS
  const autoTimer = tuning.autoTimer !== false

  // ── 持久化的对账记录 ──
  /** @type {Array<{ref:string,uid:string,sessionId:string,runId:string,at:number,live:number|null,estimated:boolean,settled:boolean,credits:number|null,tries:number,nextCheckAt:number,gaveUp?:boolean}>} */
  let records = []
  load()

  function load() {
    try {
      const raw = readFileSync(dataFile, 'utf8')
      const j = JSON.parse(raw)
      if (j && Array.isArray(j.records)) {
        records = j.records.filter(
          (r) => r && typeof r.ref === 'string' && typeof r.sessionId === 'string' && typeof r.at === 'number',
        )
      }
    } catch {
      /* 文件不存在或损坏：当成空 */
    }
  }

  let saveWarned = false
  function save() {
    try {
      mkdirSync(dirname(dataFile), { recursive: true })
      const t = now()
      // 清理：过期的已结算/已放弃记录；超量时丢最旧的
      records = records.filter((r) => {
        if (!(r.settled === true || r.gaveUp === true)) return true
        return t - r.at <= PRUNE_AGE_MS
      })
      if (records.length > MAX_RECORDS) {
        records = records.slice().sort((a, b) => a.at - b.at).slice(records.length - MAX_RECORDS)
      }
      const tmp = `${dataFile}.tmp-${process.pid}`
      writeFileSync(tmp, `${JSON.stringify({ version: 1, records }, null, 2)}\n`, 'utf8')
      renameSync(tmp, dataFile)
    } catch (e) {
      if (!saveWarned) {
        saveWarned = true
        logger?.warn?.(`credit-meter: 写对账文件失败 — ${e?.message ?? e}`)
      }
    }
  }

  // ── 实时计量 ──
  let knownUid = null
  let known = null
  /** @type {Array<any>} 已结束、等待归因的 participant */
  const pending = []
  let pumpQueued = false
  let pumpRunning = false
  /** 在途（已 begin 未 settle/discard）的请求数 */
  let active = 0
  /** 串行链：确保任何时刻只有一个采样 / 泵在跑 */
  let chain = Promise.resolve()
  function enqueue(task) {
    const p = chain.then(task, task)
    chain = p.then(
      () => undefined,
      () => undefined,
    )
    return p
  }

  async function sampleBalance() {
    try {
      const r = await io.readBalance?.()
      if (!r || !isNum(r.balance)) return null
      return r
    } catch {
      return null
    }
  }

  function schedulePump() {
    if (pumpQueued || pumpRunning) return
    pumpQueued = true
    void enqueue(async () => {
      pumpQueued = false
      pumpRunning = true
      try {
        await pumpLoop()
      } finally {
        pumpRunning = false
      }
    })
  }

  async function pumpLoop() {
    while (pending.length > 0) {
      const uid = pending[0].uid
      /** @type {{delta:number|null, error?:boolean}} */
      let outcome
      if (known == null || knownUid !== uid) {
        // 没有基线：这次采到的值无法算差分，只把基线补上
        const r = await sampleBalance()
        if (r) {
          known = r.balance
          knownUid = r.uid
        }
        outcome = { delta: null, error: true }
      } else {
        outcome = { delta: null, error: true }
        const attempts = balanceRetryDelaysMs.length + 1
        for (let i = 0; i < attempts; i++) {
          const r = await sampleBalance()
          if (!r) {
            if (i < attempts - 1) {
              await sleep(balanceRetryDelaysMs[i])
              continue
            }
            break
          }
          if (r.uid !== knownUid) {
            // 中途切了账号：本轮无法归因
            known = r.balance
            knownUid = r.uid
            break
          }
          const d = known - r.balance
          if (d > 0) {
            known = r.balance
            outcome = { delta: d }
            break
          }
          if (d < 0) {
            // 余额变多（签到/充值/别人退费……）：只更新基线，继续等扣费出现
            known = r.balance
          }
          // d === 0：可能扣费还没落到位，隔一会再采
          if (i < attempts - 1) await sleep(balanceRetryDelaysMs[i])
        }
      }

      // 采样期间可能又有请求结束 —— 同账号的全部算进这一批（它们都发生在这次采样之前）；
      // 别的账号还留在队列里，等自己的基线采样
      const batch = []
      const rest = []
      while (pending.length > 0) {
        const t = pending.shift()
        if (t.uid === uid) batch.push(t)
        else rest.push(t)
      }
      if (rest.length > 0) pending.unshift(...rest)
      const delta = outcome && isNum(outcome.delta) ? outcome.delta : null
      const share = delta != null && batch.length > 0 ? delta / batch.length : null
      const estimated = delta != null && batch.length > 1
      for (const t of batch) {
        if (!t.settled) active = Math.max(0, active - 1)
        const credits = share
        t.settled = true
        t.outcome = { credits, estimated: credits != null ? estimated : false, unresolved: credits == null }
        try {
          t.resolve?.(t.outcome)
        } catch {}
        if (t.display && t.ref && t.kind !== 'internal') recordOutcome(t, credits, estimated)
        else if (t.kind === 'internal' && t.ref) recordOutcome(t, credits, estimated)
        if (verbose) {
          const tag =
            t.kind === 'internal'
              ? `（内部调用 ${t.purpose ?? ''}，归到所属轮次）`
              : t.display
                ? ''
                : '（无归属调用，只计量不显示）'
          logger?.info?.(
            `credit-meter: 实时计量 ${credits == null ? '未知' : credits} 智点` +
              `${estimated ? `（${batch.length} 个请求同时结算，均分估算）` : ''}` +
              `${tag}`,
          )
        }
      }
    }
  }

  function recordOutcome(t, credits, estimated) {
    if (records.some((r) => r.ref === t.ref)) return
    const at = now()
    const rec = {
      ref: t.ref,
      uid: t.uid,
      sessionId: t.sessionId,
      runId: t.runId,
      at,
      live: credits,
      estimated: estimated === true && credits != null,
      settled: false,
      credits: null,
      tries: 0,
      nextCheckAt: at + firstCheckDelayMs,
    }
    if (t.kind === 'internal') {
      // 宿主内部调用：归到发起它的宿主会话/轮次（账单仍按上游 sessionId + runId 对）
      rec.kind = 'internal'
      rec.purpose = t.purpose ?? ''
      rec.hostSessionId = t.hostSessionId ?? ''
      rec.startedAt = isNum(t.startedAt) ? t.startedAt : at
    }
    records.push(rec)
    save()
    ensureTimer()
  }

  /**
   * 请求开始前登记。返回 ticket，结束时交给 settle()。
   *
   * `balance` 是领 run 时上游返回的 `data.balance` —— 一个免费的新鲜基线快照。
   * 只有当前没有待归因请求、泵也没在跑时才拿它更新基线（否则会把别人
   * 刚扣的钱吃掉）。
   */
  async function begin(meta) {
    const uid = String(meta?.uid ?? '')
    if (
      active === 0 &&
      isNum(meta?.balance) &&
      pending.length === 0 &&
      !pumpQueued &&
      !pumpRunning &&
      (known == null || knownUid !== uid || meta.balance <= known)
    ) {
      // 领 run 时上游返回的余额是新鲜快照。只有它不高于已知基线时才采信：
      // 如果它比基线高，说明快照是在上一笔扣费之前取的（startRun 与我们
      // begin 之间刚好有别的调用结算了），拿它当基线会把那笔扣费算到我们头上。
      known = meta.balance
      knownUid = uid
    }
    if (known == null || knownUid !== uid) {
      await enqueue(async () => {
        if (known != null && knownUid === uid) return
        if (pending.length > 0 || pumpRunning) return
        const r = await sampleBalance()
        if (r) {
          known = r.balance
          knownUid = r.uid
        }
      })
    }
    active++
    const purpose = typeof meta?.purpose === 'string' && meta.purpose ? meta.purpose : null
    return {
      uid,
      ref: typeof meta?.ref === 'string' ? meta.ref : null,
      sessionId: String(meta?.sessionId ?? ''),
      runId: String(meta?.runId ?? ''),
      display: meta?.display === true,
      /** 'internal' = 宿主内部调用（标题/时间线/压缩…），随所属轮次显示 */
      kind: purpose ? 'internal' : 'step',
      purpose,
      /** 宿主（DSH）会话 id，用来把内部调用归到会话 */
      hostSessionId: typeof meta?.hostSessionId === 'string' && meta.hostSessionId ? meta.hostSessionId : null,
      /** 请求开始时间（用于归到开始时刻所在的那一轮） */
      startedAt: isNum(meta?.startedAt) ? meta.startedAt : now(),
      settled: false,
      outcome: null,
    }
  }

  /**
   * 某个 participant 已结束（流关闭 / 读流异常）。返回 Promise<{credits, estimated, unresolved}>。
   * credits 为 null 表示这次没测出来（由对账兜底）。
   */
  function settle(ticket) {
    if (!ticket) return Promise.resolve({ credits: null, estimated: false, unresolved: true })
    if (ticket.settled) return Promise.resolve(ticket.outcome ?? { credits: null, estimated: false, unresolved: true })
    return new Promise((resolve) => {
      ticket.resolve = resolve
      pending.push(ticket)
      schedulePump()
    })
  }

  /** 丢弃一个 ticket（例如上游非 200，根本没计费） */
  function discard(ticket) {
    if (ticket && !ticket.settled) {
      ticket.settled = true
      active = Math.max(0, active - 1)
    }
  }

  // ── 延迟对账 ──
  let tickTimer = null
  let tickBusy = false
  let disposed = false

  function ensureTimer() {
    if (!autoTimer || disposed || tickTimer) return
    if (!records.some((r) => !r.settled && !r.gaveUp)) return
    tickTimer = setInterval(() => void tick(), tickMs)
    tickTimer.unref?.()
  }

  function nextDelay(tries) {
    return retryDelaysMs[Math.min(Math.max(0, tries - 1), retryDelaysMs.length - 1)]
  }

  function ledgerAmount(it) {
    const n = Number(it?.task_consumed ?? it?.actual_deducted ?? it?.amount)
    return Number.isFinite(n) ? Math.abs(n) : 0
  }

  function matches(it, rec) {
    if (!it || typeof it !== 'object') return false
    if (String(it.session_id ?? '') !== rec.sessionId) return false
    const action = it.action_id ?? it.group_id
    if (action != null && String(action) !== rec.runId) return false
    if (it.type && it.type !== 'expense') return false
    return true
  }

  /** 跑一次到期记录的对账（也供测试手动调用） */
  async function tick() {
    if (tickBusy || disposed) return
    const t = now()
    let changed = false
    let activeUid = null
    try {
      activeUid = io.currentUid?.() ?? null
    } catch {
      activeUid = null
    }
    for (const r of records) {
      if (r.settled || r.gaveUp) continue
      if (t - r.at > maxReconcileAgeMs) {
        r.gaveUp = true
        changed = true
      }
    }
    const due = records.filter(
      (r) => !r.settled && !r.gaveUp && r.uid === activeUid && (r.nextCheckAt ?? 0) <= t,
    )
    if (due.length === 0) {
      if (changed) save()
      return
    }
    tickBusy = true
    try {
      const oldest = Math.min(...due.map((r) => r.at))
      const sinceMs = oldest - 2 * 60_000
      let items = null
      try {
        items = await io.readLedger?.(sinceMs)
      } catch (e) {
        if (verbose) logger?.warn?.(`credit-meter: 拉账单失败 — ${e?.message ?? e}`)
      }
      if (Array.isArray(items)) {
        for (const r of due) {
          let sum = 0
          let hit = 0
          for (const it of items) {
            if (!matches(it, r)) continue
            sum += ledgerAmount(it)
            hit++
          }
          if (hit > 0) {
            r.settled = true
            r.credits = sum
            r.settledAt = t
            changed = true
            if (verbose) {
              logger?.info?.(
                `credit-meter: 对账 ${r.sessionId} → 账单 ${sum} 智点（实时 ${r.live ?? '未知'}${r.estimated ? '，估算' : ''}）`,
              )
            }
          } else {
            r.tries = (r.tries ?? 0) + 1
            r.nextCheckAt = t + nextDelay(r.tries)
            changed = true
          }
        }
      } else {
        for (const r of due) {
          r.tries = (r.tries ?? 0) + 1
          r.nextCheckAt = t + nextDelay(r.tries)
          changed = true
        }
      }
    } finally {
      tickBusy = false
      if (changed) save()
      // 还有未结算的就继续定时；全部结束就停表
      if (!records.some((r) => !r.settled && !r.gaveUp)) {
        if (tickTimer) {
          clearInterval(tickTimer)
          tickTimer = null
        }
      } else ensureTimer()
    }
  }

  /** 给界面查某批 ref 的对账状态（只读本地文件，不打上游） */
  function status(refs) {
    const out = {}
    if (!Array.isArray(refs) || refs.length === 0) return out
    const want = new Set(refs.filter((x) => typeof x === 'string' && x))
    for (const r of records) {
      if (!want.has(r.ref)) continue
      // 内部调用的 ref 不会出现在任何 assistant 消息上，别把它的金额混进步数汇总
      if (r.kind === 'internal') continue
      out[r.ref] = {
        settled: r.settled === true,
        credits: r.settled === true && isNum(r.credits) ? r.credits : null,
        live: isNum(r.live) ? r.live : null,
        estimated: r.estimated === true,
        gaveUp: r.gaveUp === true,
      }
    }
    return out
  }

  /**
   * 某个宿主会话的内部调用（标题生成、时间线报告、压缩摘要……）列表。
   * 前端拿它按 `startedAt` 落到对应轮次上。
   */
  function sessionStatus(hostSessionId) {
    if (typeof hostSessionId !== 'string' || !hostSessionId) return []
    const out = []
    for (const r of records) {
      if (r.kind !== 'internal' || r.hostSessionId !== hostSessionId) continue
      out.push({
        ref: r.ref,
        purpose: r.purpose ?? '',
        startedAt: isNum(r.startedAt) ? r.startedAt : r.at,
        at: r.at,
        live: isNum(r.live) ? r.live : null,
        estimated: r.estimated === true,
        settled: r.settled === true,
        credits: r.settled === true && isNum(r.credits) ? r.credits : null,
        gaveUp: r.gaveUp === true,
      })
    }
    out.sort((a, b) => a.startedAt - b.startedAt)
    return out
  }

  function dispose() {
    disposed = true
    if (tickTimer) {
      clearInterval(tickTimer)
      tickTimer = null
    }
  }

  // 启动时如果上次留下了未对账的记录，把定时器接上
  ensureTimer()

  return { begin, settle, discard, tick, status, sessionStatus, dispose }
}

// 供测试 / 文档引用
export const CREDIT_METER_TIMING = Object.freeze({
  FIRST_CHECK_DELAY_MS,
  RETRY_DELAYS_MS: [...RETRY_DELAYS_MS],
  MAX_RECONCILE_AGE_MS,
  PRUNE_AGE_MS,
  BALANCE_RETRY_DELAYS_MS: [...BALANCE_RETRY_DELAYS_MS],
})
