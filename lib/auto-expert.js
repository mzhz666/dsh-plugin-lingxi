/**
 * 每日「专家模式对话」自动任务（灵犀 2.0 成长计划）。
 *
 * ## 背景（2026-12-22 首次实测，2026-12-24 更新）
 *
 * 灵犀成长计划里有两个奖励要求「用专家模式完成一次对话」：
 * - 每日任务 `daily_expert_mode`：每天一次，+50 智点（领后 7 天有效）
 * - 连续活跃奖励 `expert_dialogue_milestone`：连续 3 / 7 / 14 / 28 天有专家对话
 *
 * ## 两种能点亮任务的通道（都会扣真实智点）
 *
 * | 通道 | 怎么发 | 实测 |
 * |---|---|---|
 * | **HTTP 云端专家**（`transport: 'http'`） | 纯 HTTP/WS 打 `lingxi.wps.cn`：建 `cowork_web` 会话 → 连 `/sandbox/completions/ws` → `agent_input.expect_model='plan_pro'` + `client_ingress='native'` | ✅ 2026-12-24 实测：`run.end` 后 0.2s 任务变 claimable，扣 1 智点 |
 * | **app-server RPC**（`transport: 'rpc'`） | 本机 `lingxi.exe --stdin`，`model: { provider:'lingxi', model_name:'pro' }` | ✅ 2026-12-22 实测，扣约 2 智点 |
 *
 * 不算数的旧路径（保留记录，别走回头路）：HTTP agent 通道 `lingxi-http` 的模型对话
 * （哪怕带 `with_expert`）、RPC 的 `hy4-flash` / `cowork_timer_client` 会话 —— 任务仍 incomplete。
 *
 * ## 通道选择（「哪个通道开着都能签上，两个都开也不冲突」）
 *
 * - HTTP 云端专家**不依赖**本机灵犀客户端，只要登录 cookie 就能发；
 * - RPC 依赖本机 `lingxi.exe`；
 * - 选择顺序固定为：**先 HTTP，失败了才轮到可用的 RPC**；哪个通道关了就不进候选；
 * - 同一账号同一天同一时刻只允许一发（模块级 in-flight 单飞表），定时器、手动「立即执行」、
 *   或两个通道同时开着时，都不会发出第二条对话；
 * - 每发之前先查上游任务状态：已经是 `claimed` 直接跳过、`claimable` 只领奖励不再发；
 *   HTTP 发完轮询若仍未点亮，才轮到 RPC 兜底；任一发了之后状态变成 claimable/claimed 就停手。
 *
 * ## 每账号每天只做一次
 *
 * 本地状态文件 `~/.dsh/dsh-connect-lingxi.autoexpert.json` 记每天每账号的结果，
 * 记录里多了 `via`（实际用的通道：`http` / `rpc`）。
 *
 * @module auto-expert
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { createAppServerRpc, defaultAppServerRoot, resolveAppServerExe } from './appserver-rpc.js'
import { fetchGrowthPlan, claimGrowthReward } from './growth-plan.js'
import { connectWebSocket } from './ws-lite.js'

/** 成长计划里的每日专家模式任务 key */
export const EXPERT_TASK_KEY = 'daily_expert_mode'

/**
 * 专家模式模型引用（RPC）：app-server `model/list` 里的 `pro`（Pro 模式）。
 * 和桌面端把 `plan_pro` 映射成的 `{ provider: 'lingxi', model_name: 'pro' }` 是同一个。
 */
export const EXPERT_MODEL = Object.freeze({ provider: 'lingxi', model_name: 'pro' })

/** 云端 HTTP 专家流里声明的预期模型（桌面端「专家模式 / Pro 模式」的线上名） */
export const EXPERT_CLOUD_MODEL = 'plan_pro'

/** 发给模型的全部内容：一个字。模型回什么都无所谓，任务只看「完成了一次专家模式对话」。 */
export const EXPERT_PROMPT = '好'

const CLOUD_BASE = 'https://lingxi.wps.cn'

/** 云端专家流用的 UA（仿桌面客户端，实测可用） */
const CLOUD_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Lingxi/1.3.47 Chrome/132.0.0.0 Electron/40.8.2 Safari/537.36'

/** 状态文件：`~/.dsh/dsh-connect-lingxi.autoexpert.json` */
export function autoExpertStateFile() {
  return join(homedir(), '.dsh', 'dsh-connect-lingxi.autoexpert.json')
}

/** 读本地记录；坏文件当空记录。`file` 可传给测试用临时文件。 */
export function readAutoExpertState(file = autoExpertStateFile()) {
  try {
    if (!existsSync(file)) return { days: {}, lastAttempt: null }
    const j = JSON.parse(readFileSync(file, 'utf8'))
    return {
      days: j && typeof j.days === 'object' && j.days ? j.days : {},
      lastAttempt: j?.lastAttempt ?? null,
    }
  } catch {
    return { days: {}, lastAttempt: null }
  }
}

/** 原子写本地记录（只留最近 60 天）。 */
export function writeAutoExpertState(state, file = autoExpertStateFile()) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    const days = { ...(state.days ?? {}) }
    const keys = Object.keys(days).sort()
    while (keys.length > 60) delete days[keys.shift()]
    writeFileSync(temp, `${JSON.stringify({ days, lastAttempt: state.lastAttempt ?? null }, null, 2)}\n`, 'utf8')
    renameSync(temp, file)
  } catch (e) {
    console.warn?.(`dsh-connect-lingxi: 写专家对话记录失败 — ${e?.message ?? e}`)
  }
}

/** 某账号某天的记录（没有返回 null）。 */
export function expertDayRecord(state, date, accountId) {
  const bucket = state?.days?.[date]
  if (!bucket || typeof bucket !== 'object') return null
  return bucket[accountId] ?? null
}

/** 写某账号某天的记录（写前重读，避免并发覆盖）。 */
export function persistExpertRecord(date, accountId, record, file = autoExpertStateFile()) {
  const fresh = readAutoExpertState(file)
  fresh.days = { ...(fresh.days ?? {}), [date]: { ...(fresh.days?.[date] ?? {}), [accountId]: record } }
  fresh.lastAttempt = record
  writeAutoExpertState(fresh, file)
}

/**
 * 读成长计划里「每日专家模式对话」的当前状态。
 * @returns {Promise<{task:object|null, milestone:object|null, done:boolean, claimed:boolean}|null>}
 */
export async function fetchDailyExpertState(cred) {
  const plan = await fetchGrowthPlan(cred)
  if (!plan) return null
  const task = plan.tasks.find((t) => t.taskKey === EXPERT_TASK_KEY) ?? null
  const milestone = plan.milestones[0] ?? null
  return {
    task,
    milestone,
    done: task?.status === 'claimable' || task?.status === 'claimed',
    claimed: task?.status === 'claimed',
  }
}

/**
 * 创建一个专用于专家对话的 app-server RPC 客户端（和对话通道用的那个互不影响）。
 * 用 lazy 方式：第一次调用 ensureReady 时才启动 lingxi.exe --stdin。
 */
export function createExpertRpcClient(getCredential, options = {}) {
  return createAppServerRpc({
    logger: options.logger,
    verbose: options.verbose === true,
    getCredential,
    root: options.root || defaultAppServerRoot(),
    exePath: options.exePath || resolveAppServerExe(),
    clientVersion: options.clientVersion || '1.3.47',
  })
}

/**
 * 发一次最小的专家模式（Pro）对话 —— RPC 通道（本机 lingxi.exe）。
 *
 * @param {object} rpc createAppServerRpc 返回的对象（或测试里的同形桩）
 * @param {{text?:string, timeoutMs?:number}} [opts]
 * @returns {Promise<{reply:string, usage:object|null, creditConsumed:number|null, transport:'rpc'}>}
 */
export async function runExpertChatOnce(rpc, opts = {}) {
  const text = opts.text ?? EXPERT_PROMPT
  const sid = await rpc.openSession()
  let reply = ''
  let usage = null
  let creditConsumed = null
  try {
    const runOpts = { text, model: { ...EXPERT_MODEL } }
    if (opts.timeoutMs) runOpts.signal = AbortSignal.timeout(opts.timeoutMs)
    for await (const ev of rpc.run(sid, runOpts)) {
      if (ev.type === 'text') reply += ev.text
      else if (ev.type === 'usage') usage = ev.usage
      else if (ev.type === 'end') creditConsumed = ev.creditConsumed ?? null
      else if (ev.type === 'error') throw new Error(ev.message || '专家对话失败')
    }
  } finally {
    try {
      await rpc.dropSession(sid)
    } catch {
      /* 清不掉不影响结果 */
    }
  }
  return { reply, usage, creditConsumed, transport: 'rpc' }
}

/** 云端专家流需要的 Cookie 与握手头（带设备 id，和桌面端一致）。 */
function cloudRequestHeaders(cred) {
  const uid = cred?.uid ?? ''
  const deviceId = createHash('sha256').update(`dsh-connect-lingxi-device:${uid}`).digest('hex')
  const cookie = [
    `kso_sid=${cred.kso_sid}`,
    `wps_sid=${cred.wps_sid}`,
    `uid=${uid}`,
    'x-kso-app-name=win-lingxi-desktop',
    'x-kso-app-version=1.3.31',
    `x-kso-device-id=${deviceId}`,
  ].join('; ')
  return {
    cookie,
    deviceId,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': CLOUD_UA,
      Cookie: cookie,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    },
  }
}

/**
 * 发一次最小的云端「专家模式」对话 —— HTTP/WS 通道（纯网络，不需要本机客户端）。
 *
 * 协议（2026-12-24 实测，逐字照桌面端云端专家请求形状）：
 * 1. `POST /api/aioffice/v1/cowork/sessions` body `{ session_type: 'cowork_web' }` → `data.session_id`
 * 2. WebSocket `wss://…/api/aioffice/v1/cowork/sessions/{sid}/sandbox/completions/ws`
 * 3. 发一帧 `user.input`：`agent_input.expect_model='plan_pro'`、`current_mode='agent'`、
 *    `permission_mode='default'`、`client_ingress='native'`，`headers` 放在 `data` 层
 *    （`client_type:'lingxi_claw'`、`open_position:'clawapp'`）
 * 4. 收到 `run.end` 即完成；`component.end` 的 `c_token_usage.full_content.usage` 是 token 用量，
 *    `run.end.data.credit_consumed` 是本次扣费
 * 5. 收尾 `DELETE /api/public/v1/sessions/{sid}` 清掉探针会话（失败不影响结果）
 *
 * @param {object} cred 凭据（需要 kso_sid / wps_sid / uid）
 * @param {{text?:string, timeoutMs?:number, fetch?:Function, connectWebSocket?:Function, baseUrl?:string}} [opts]
 * @returns {Promise<{reply:string, usage:object|null, creditConsumed:number|null, transport:'http', model:string, sessionId:string}>}
 */
export async function runCloudExpertChatOnce(cred, opts = {}) {
  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch
  const connect = typeof opts.connectWebSocket === 'function' ? opts.connectWebSocket : connectWebSocket
  const base = String(opts.baseUrl ?? CLOUD_BASE).replace(/\/+$/, '')
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 120_000
  const text = opts.text ?? EXPERT_PROMPT
  const { cookie, deviceId, headers } = cloudRequestHeaders(cred)

  // 1) 建云端专家会话
  let sid = ''
  let createResp
  let createJson = null
  try {
    createResp = await fetchFn(`${base}/api/aioffice/v1/cowork/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ session_type: 'cowork_web' }),
      signal: AbortSignal.timeout(30_000),
    })
    createJson = await createResp.json().catch(() => null)
  } catch (e) {
    throw new Error(`云端专家建会话请求失败：${e?.message ?? e}`)
  }
  sid = createJson?.data?.session_id ?? ''
  if (!createResp.ok || !sid) {
    throw new Error(`云端专家建会话失败（HTTP ${createResp?.status ?? 0}${createJson?.message ? '：' + createJson.message : ''}）`)
  }

  const wsUrl = `${base.replace(/^http/, 'ws')}/api/aioffice/v1/cowork/sessions/${encodeURIComponent(sid)}/sandbox/completions/ws`
  const frame = {
    event: 'user.input',
    data: {
      agent_input: {
        text,
        files: [],
        file_ids: [],
        upload_ids: [],
        refs: [],
        expect_model: EXPERT_CLOUD_MODEL,
        current_mode: 'agent',
        permission_mode: 'default',
        client_ingress: 'native',
        composer_prediction_enabled: false,
      },
      headers: { client_type: 'lingxi_claw', open_position: 'clawapp' },
    },
  }

  try {
    return await new Promise((resolve, reject) => {
      let settled = false
      let handle = null
      let reply = ''
      let usage = null
      let creditConsumed = null
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          handle?.destroy?.()
        } catch {
          /* ignore */
        }
        fn(value)
      }
      const timer = setTimeout(
        () => finish(reject, new Error(`云端专家对话超时（${Math.round(timeoutMs / 1000)}s）`)),
        timeoutMs,
      )
      timer.unref?.()

      let ws
      try {
        ws = connect(wsUrl, {
          timeoutMs: 20_000,
          headers: {
            Cookie: cookie,
            'User-Agent': CLOUD_UA,
            Origin: base,
            'x-kso-app-name': 'win-lingxi-desktop',
            'x-kso-app-version': '1.3.31',
            'x-kso-device-id': deviceId,
          },
          onOpen: () => {
            try {
              handle.send(JSON.stringify(frame))
            } catch (e) {
              finish(reject, new Error(`云端专家发送输入失败：${e?.message ?? e}`))
            }
          },
          onMessage: (raw) => {
            if (settled) return
            let o = null
            try {
              o = JSON.parse(raw)
            } catch {
              return
            }
            const ev = o?.event ?? o?.type ?? ''
            const data = o?.data ?? {}
            if (ev === 'component.content' && data.type === 'c_text' && typeof data.delta === 'string') {
              reply += data.delta
            } else if (ev === 'component.end' && data.type === 'c_token_usage') {
              const u = data.full_content?.usage ?? data.usage ?? null
              if (u) {
                usage = {
                  input_tokens: Number(u.input_tokens ?? 0),
                  output_tokens: Number(u.output_tokens ?? 0),
                  total_tokens: Number(u.total_tokens ?? 0),
                }
              }
            } else if (ev === 'run.end') {
              creditConsumed = Number.isFinite(data.credit_consumed) ? data.credit_consumed : null
              finish(resolve, {
                reply,
                usage,
                creditConsumed,
                transport: 'http',
                model: EXPERT_CLOUD_MODEL,
                sessionId: sid,
              })
            } else if (ev === 'error' || ev === 'run.error' || ev === 'error.event') {
              finish(reject, new Error(`云端专家流报错：${String(data.message ?? data.error ?? raw).slice(0, 200)}`))
            }
          },
          onError: (err) => finish(reject, new Error(`云端专家 WebSocket 出错：${err?.message ?? err}`)),
          onClose: (code, reason) =>
            finish(
              reject,
              new Error(`云端专家连接提前关闭（code=${code ?? '?'}${reason ? ` ${reason}` : ''}）`),
            ),
        })
        handle = ws
      } catch (e) {
        finish(reject, new Error(`云端专家 WebSocket 连接失败：${e?.message ?? e}`))
      }
    })
  } finally {
    // 清理云端会话（尽力而为）
    try {
      await fetchFn(`${base}/api/public/v1/sessions/${encodeURIComponent(sid)}`, {
        method: 'DELETE',
        headers,
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      /* ignore */
    }
  }
}

/** 等一会儿（轮询任务状态用） */
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * 模块级「单飞」表：同一账号同一天只允许一次执行。
 * 键 = `${date}:${accountId}`；值 = 那次执行的 Promise。
 * 定时任务与手动「立即执行」撞车时复用同一个 Promise，绝不发第二条对话。
 */
const inFlight = new Map()

/**
 * 跑一次「每日专家模式对话 → 领 50 智点」的完整流程（针对一个账号）。
 *
 * 设计：
 * 1. 同一账号同一天已有一次在执行 → 直接复用那次结果（不发新请求）。
 * 2. 本地记录说今天已经成功过（且非 force）→ 直接跳过，不发任何请求。
 * 3. 查上游成长计划：
 *    - `claimed`   → 任务今天早就领过了，记一笔跳过
 *    - `claimable` → 对话已经完成（比如用户自己在客户端聊过），只领奖励，不再发对话
 *    - `incomplete`→ 按通道顺序尝试：**先 HTTP 云端专家**（`opts.http !== false`），
 *                    失败/未点亮才轮到 **RPC**（传了 `rpc` 才进候选）。每发一次后轮询任务
 *                    状态，变成 claimable/claimed 立刻停手 → 领奖励
 * 4. 任何一步失败都记进状态文件，不抛异常。
 *
 * @param {object} cred 凭据
 * @param {object} opts
 * @param {object|null} [opts.rpc]       RPC 客户端（或 `opts.getRpc()` 延迟取）；不传表示 RPC 通道未启用
 * @param {() => object|null} [opts.getRpc] 延迟拿 RPC 客户端（只有真需要走 RPC 时才调用）
 * @param {boolean} [opts.http]          HTTP 云端专家通道是否启用（默认 true）
 * @param {(cred:object, o:object)=>Promise<object>} [opts.cloudChat] 测试注入：云端对话函数
 * @param {(rpc:object, o:object)=>Promise<object>} [opts.rpcChat]    测试注入：RPC 对话函数
 * @param {() => Promise<object|null>} [opts.fetchState] 测试注入：读上游任务状态
 * @param {(cred:object, target:object)=>Promise<object>} [opts.claim] 测试注入：领奖
 * @param {boolean} [opts.httpAvailable] 平台层判断：HTTP 云端通道是否可用（默认 true，有凭据就能用）
 * @param {string} [opts.stateFile]      测试用：状态文件路径
 * @param {object} [opts.logger]
 * @param {boolean} [opts.force]
 * @param {string} [opts.accountId]
 * @param {string} [opts.date]
 * @param {number} [opts.pollMs]
 * @param {number} [opts.pollTimes]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ok:boolean, claimed?:boolean, skipped?:boolean, reason?:string, reward?:number, cost?:number, via?:string|null, error?:string, date:string, accountId:string}>}
 */
export async function runDailyExpert(cred, opts = {}) {
  const date = opts.date || localDateString()
  const accountId = opts.accountId || cred?.uid || cred?.accountId || '__legacy__'
  // 单飞键按「账号 uid」而不是调用方传的 accountId：定时任务用 account.id、手动入口用
  // cred.accountId，两者可能是同一账号的不同写法 —— 用 uid 才能保证真正撞的是同一把锁。
  const key = `${date}:${cred?.uid ?? accountId}`
  if (inFlight.has(key)) return inFlight.get(key)
  const p = runDailyExpertOnce(cred, opts, date, accountId)
  inFlight.set(key, p)
  try {
    return await p
  } finally {
    if (inFlight.get(key) === p) inFlight.delete(key)
  }
}

async function runDailyExpertOnce(cred, opts, date, accountId) {
  const { logger, force = false } = opts
  const pollMs = opts.pollMs ?? 1500
  const pollTimes = opts.pollTimes ?? 4
  const stateFile = opts.stateFile
  const fetchState = typeof opts.fetchState === 'function' ? opts.fetchState : fetchDailyExpertState
  const claimReward = typeof opts.claim === 'function' ? opts.claim : claimGrowthReward
  const cloudChat = typeof opts.cloudChat === 'function' ? opts.cloudChat : runCloudExpertChatOnce
  const rpcChat = typeof opts.rpcChat === 'function' ? opts.rpcChat : runExpertChatOnce
  const wantHttp = opts.http !== false

  const base = { date, accountId }

  // 1. 本地记录：今天已经成功过（领到了或上游早就领了）→ 跳过
  if (!force) {
    const rec = expertDayRecord(readAutoExpertState(stateFile), date, accountId)
    if (rec?.ok === true) {
      return { ok: true, skipped: true, reason: 'already', ...base, record: rec }
    }
  }

  if (!cred?.ok) {
    const rec = { ok: false, error: cred?.message ?? '凭据不可用', at: Date.now() }
    persistExpertRecord(date, accountId, rec, stateFile)
    return { ok: false, error: rec.error, ...base }
  }

  /** 拿 RPC 客户端（只有真要走 RPC 时才触发懒创建） */
  const resolveRpc = () => {
    if (opts.rpc) return opts.rpc
    if (typeof opts.getRpc === 'function') return opts.getRpc()
    return null
  }
  // 只探测「有没有提供 RPC 通道」，不调用 getRpc、不 ensureReady（不会启动进程）
  const rpcOffered = opts.rpc !== undefined && opts.rpc !== null ? true : typeof opts.getRpc === 'function'
  // HTTP 云端专家通道只要凭据可用就能发（不依赖本机客户端）；用户关掉它时也视为不可用
  const httpUsable = wantHttp && opts.httpAvailable !== false

  const transports = []
  if (httpUsable) transports.push('http')
  if (rpcOffered) transports.push('rpc')
  if (transports.length === 0) {
    const rec = { ok: false, error: '专家对话通道都不可用（HTTP 未启用，RPC 也未启用）', at: Date.now() }
    persistExpertRecord(date, accountId, rec, stateFile)
    return { ok: false, error: rec.error, ...base }
  }

  try {
    // 2. 上游任务状态
    let after = await fetchState(cred)
    if (!after) throw new Error('读不到成长计划的 tasks（接口失败或活动未开放）')
    if (!after.task) throw new Error('成长计划里没有 daily_expert_mode 任务')

    if (after.task.status === 'claimed') {
      const rec = { ok: true, already: true, reward: after.task.rewardAmount ?? 0, at: Date.now() }
      persistExpertRecord(date, accountId, rec, stateFile)
      return { ok: true, skipped: true, reason: 'already-claimed', reward: rec.reward, ...base }
    }

    // 3. 需要的话按通道顺序发最小专家对话
    let chat = null
    const errors = []
    if (after.task.status === 'incomplete') {
      for (const via of transports) {
        if (after?.task?.status !== 'incomplete') break
        try {
          if (via === 'http') {
            chat = await cloudChat(cred, { timeoutMs: opts.timeoutMs ?? 120_000, logger })
            chat = { ...chat, transport: chat?.transport ?? 'http' }
          } else {
            const rpc = resolveRpc()
            if (!rpc) throw new Error('专家对话 RPC 不可用')
            await rpc.ensureReady?.()
            chat = await rpcChat(rpc, { timeoutMs: opts.timeoutMs ?? 180_000 })
            chat = { ...chat, transport: chat?.transport ?? 'rpc' }
          }
          logger?.info?.(
            `dsh-connect-lingxi: 专家对话完成（通道 ${via}，回复 ${JSON.stringify((chat.reply ?? '').slice(0, 20))}，` +
              `token ${chat.usage?.total_tokens ?? '?'}，本次扣 ${chat.creditConsumed ?? '?'} 智点）`,
          )
        } catch (e) {
          const msg = String(e?.message ?? e)
          errors.push(`${via}: ${msg}`)
          logger?.warn?.(`dsh-connect-lingxi: 专家对话（${via}）失败 — ${msg}`)
        }
        // 轮询任务状态变成 claimable（给上游记账留点时间）
        let s = await fetchState(cred).catch(() => null)
        if (s?.task) after = s
        for (let i = 0; i < pollTimes && after?.task?.status === 'incomplete'; i++) {
          await sleep(pollMs)
          s = await fetchState(cred).catch(() => null)
          if (s?.task) after = s
        }
        if (after?.task?.status !== 'incomplete') break
      }
    }

    if (!after || !after.task) throw new Error('对话完成后读不到任务状态')
    if (after.task.status === 'claimed') {
      const rec = {
        ok: true,
        already: true,
        reward: after.task.rewardAmount ?? 0,
        cost: chat?.creditConsumed ?? null,
        via: chat?.transport ?? null,
        at: Date.now(),
      }
      persistExpertRecord(date, accountId, rec, stateFile)
      return { ok: true, skipped: true, reason: 'already-claimed', reward: rec.reward, ...base }
    }
    if (after.task.status !== 'claimable') {
      if (errors.length > 0) throw new Error(`专家对话未能点亮任务（${errors.join('；')}）；当前状态 ${after.task.status}`)
      throw new Error(`对话已完成但任务状态仍是 ${after.task.status}（上游未记账/Prompt 改动？）`)
    }

    // 4. 领取 +50
    const claimed = await claimReward(cred, {
      taskKey: EXPERT_TASK_KEY,
      kind: 'task',
      periodKey: after.task.periodKey,
    })
    if (!claimed.ok) throw new Error(claimed.error || '领取失败')

    const rec = {
      ok: true,
      claimed: true,
      reward: claimed.rewardAmount ?? after.task.rewardAmount ?? 0,
      cost: chat?.creditConsumed ?? null,
      tokens: chat?.usage?.total_tokens ?? null,
      via: chat?.transport ?? null,
      at: Date.now(),
    }
    persistExpertRecord(date, accountId, rec, stateFile)
    return { ok: true, claimed: true, reward: rec.reward, cost: rec.cost, via: rec.via, ...base }
  } catch (e) {
    const msg = String(e?.message ?? e)
    const rec = { ok: false, error: msg, at: Date.now() }
    persistExpertRecord(date, accountId, rec, stateFile)
    return { ok: false, error: msg, ...base }
  }
}

/** 本地日期 YYYY-MM-DD（和 index.js 的 todayIsoDate 同口径） */
function localDateString() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
