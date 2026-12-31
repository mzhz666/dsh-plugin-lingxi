/**
 * 第 2 层「真实对话连通性探测」的 RPC 分支（单次、极小、用户手动触发；会真实扣约 1 智点）。
 *
 * 与 `lingxi-http.js` 的 `probeChatWithCredential` 对应：
 *   - HTTP 分支：带账号 cookie 直连云端 HTTP 接口（默认通道，不依赖本机客户端）
 *   - RPC 分支（本模块）：驱动本机 `lingxi.exe --stdin` 的 app-server JSON-RPC
 *
 * ## 什么时候用
 *
 * **只在 `rpcEnabled === true` 时才会被路由（lib/index.js 的 /accounts/chat-probe）调用**。
 * RPC 通道未启用时对话探测保持走 HTTP，不会启动 `lingxi.exe`，也不会转发到 RPC。
 * 这里不读全局凭据、不碰主 RPC 实例的状态：每次探测都用传入的那一个账号凭据
 * 懒创建一个**临时** app-server 子进程，跑完（无论成败）在 finally 里 dispose。
 *
 * ## 与 HTTP 分支的差别（如实上报，不编造）
 *
 * | | HTTP 分支 | RPC 分支（本模块） |
 * |---|---|---|
 * | 协议 | HTTPS + SSE | app-server JSON-RPC over stdio |
 * | max_tokens | 传了 8 | 探测不传（app-server 用自身默认；普通 RPC 对话通道按模型真实能力传 `run/start.max_tokens`，见 lib/model-limits.js） |
 * | 首字/总耗时 | SSE 到达时间 | 第一个正文增量 / 最后一个正文增量的到达时间 |
 * | token | 上游 `usage` | `token_usage.updated` 事件（没有就是 null） |
 * | 扣费 | 估算约 1 智点（以账单为准） | `run.end.credit_consumed` 真实值（上游没给就是 null） |
 * | finish | 上游 `finish_reason` | 协议没有该字段 → null（`run/end` 只代表本轮结束） |
 * | 清理 | DELETE 临时会话 | `session/delete`（`dropSession` 的布尔返回值） |
 *
 * 失败分类（`kind`）：
 *   'auth'       凭据不可用
 *   'unavailable' 本机客户端/配置缺失、握手或登录失败、子进程起不来
 *   'timeout'    超时（握手 / 建会话 / 对话共享同一个总预算，默认 60 秒；清理临时会话另最多等 8 秒）
 *   'upstream'   上游 JSON-RPC 错误（RpcError）
 *   'stream_error' 事件流里出现 error / agent.error
 *   'empty'      流结束了但既没有正文也没有 run/end
 *   'bad_body'   session/start 没返回 session_id
 *   'error'      其余异常
 *
 * 永不抛出：任何失败都返回结果对象。
 * 返回形状与 HTTP 探测对齐，另带 `via: 'rpc'` 与 `creditConsumed`：
 *   { ok, via, kind, summary, model, elapsedMs, firstTokenMs, totalMs, outputTokens, inputTokens,
 *     finishReason, reply, chunks, sessionId, runId, creditConsumed, cleaned }
 *
 * @module dsh-connect-lingxi/rpc-probe
 */

import { createAppServerRpc } from './appserver-rpc.js'

/** 探测用的模型：与 HTTP 分支同一个（目录里倍率最低的 hy4-flash） */
export const RPC_PROBE_DEFAULT_MODEL = 'hy4-flash'
/** 探测用的提示：只要回复一个 OK */
export const RPC_PROBE_PROMPT = 'Reply with exactly: OK'
/** 探测默认超时：60 秒（握手 / 建会话 / 对话共享这个总预算；清理另最多 8 秒） */
export const RPC_PROBE_TIMEOUT_MS = 60_000

/** 清理临时会话最多等多久（`dropSession` 内部还有 15 秒请求超时兜底） */
const CLEANUP_TIMEOUT_MS = 8_000

/** 给一个 promise 套上超时；超时 reject 的 Error 带 name='TimeoutError' */
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      const err = new Error(`${label}超时（${Math.round(ms / 1000)} 秒）`)
      err.name = 'TimeoutError'
      reject(err)
    }, ms)
    Promise.resolve(promise).then(
      (v) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

/**
 * 用指定账号凭据做一次**最小真实 RPC 对话**，确认本机客户端这条通道真的能对话。
 *
 * 过程：
 *   1) 用该账号凭据懒启动临时 `lingxi.exe --stdin`（initialize → initialized → account/login/start）
 *   2) session/start 建一个临时会话并订阅
 *   3) run/start 跑一轮（prompt = 一行英文，模型 hy4-flash），读事件流：正文/用量/run.end
 *   4) 无论成败，尽力 session/delete 清理临时会话，然后 dispose 杀掉这个临时子进程
 *
 * @param {object} cred 某个账号的凭据对象（必须 ok=true 且带 wps_sid）
 * @param {object} [opts]
 * @param {string} [opts.model] 模型名（app-server model/list 里的 model_name），默认 hy4-flash
 * @param {string} [opts.prompt] 发送的文本，默认 RPC_PROBE_PROMPT
 * @param {number} [opts.timeoutMs] 超时预算（毫秒），默认 60000
 * @param {() => number} [opts.now] 时钟（测试注入）
 * @param {object} [opts.logger] 日志器
 * @param {boolean} [opts.verbose]
 * @param {string} [opts.root] app-server 数据目录（默认同 RPC 通道：cfg.rpcRoot / defaultAppServerRoot）
 * @param {string} [opts.exePath] lingxi.exe 路径（默认同 RPC 通道：cfg.rpcExePath / resolveAppServerExe）
 * @param {string} [opts.clientVersion]
 * @param {(options: object) => object} [opts.createRpc] 测试桩：替换 createAppServerRpc
 * @returns {Promise<object>}
 */
export async function probeChatWithRpc(cred, opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : Date.now
  const model = String(opts.model || RPC_PROBE_DEFAULT_MODEL).trim() || RPC_PROBE_DEFAULT_MODEL
  const prompt = typeof opts.prompt === 'string' && opts.prompt ? opts.prompt : RPC_PROBE_PROMPT
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : RPC_PROBE_TIMEOUT_MS
  const startedAt = now()
  const realStartedAt = Date.now()
  /** 握手 / 建会话 / 对话共享同一个总预算（清理另算，最多 CLEANUP_TIMEOUT_MS） */
  const remainingMs = () => Math.max(1, timeoutMs - (Date.now() - realStartedAt))

  const base = {
    via: 'rpc',
    model,
    sessionId: null,
    runId: null,
    firstTokenMs: null,
    totalMs: null,
    outputTokens: null,
    inputTokens: null,
    finishReason: null,
    reply: '',
    chunks: 0,
    creditConsumed: null,
    cleaned: null,
  }
  const fail = (kind, summary, extra) => ({
    ok: false,
    kind,
    summary,
    elapsedMs: Math.max(0, now() - startedAt),
    ...base,
    ...extra,
  })

  let rpc = null
  let sid = null
  let out = null

  /** 把异常翻译成 { kind, text } */
  const classify = (e) => {
    const msg = String(e?.message ?? e)
    const name = String(e?.name ?? '')
    if (name === 'TimeoutError' || name === 'AbortError' || /超时/.test(msg)) {
      return { kind: 'timeout', text: /超时/.test(msg) ? msg : `请求超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒内没有完成）` }
    }
    if (/未找到灵犀本地服务|配置文件不存在|登录态不可用|灵犀登录失败|app-server spawn|进程已退出|ENOENT/.test(msg)) {
      return { kind: 'unavailable', text: msg }
    }
    if (name === 'RpcError' || e?.code !== undefined) return { kind: 'upstream', text: msg }
    return { kind: 'error', text: msg }
  }

  async function doProbe() {
    if (!cred || cred.ok !== true) return fail('auth', `灵犀登录态不可用：${cred?.message ?? '凭据无效，缺少 wps_sid'}`)
    if (!cred.wps_sid) return fail('auth', '灵犀登录态不可用：缺少 wps_sid')

    const make = typeof opts.createRpc === 'function' ? opts.createRpc : createAppServerRpc
    rpc = make({
      logger: opts.logger,
      verbose: opts.verbose === true,
      root: opts.root,
      exePath: opts.exePath,
      clientVersion: opts.clientVersion,
      // 必须放在最后：临时实例只认本次传入的这个账号凭据，不读全局当前账号
      getCredential: () => cred,
    })

    // 1) 握手 + 登录（超时由 withTimeout 控制；真正卡住的子进程由外层 dispose 杀掉）
    try {
      await withTimeout(rpc.ensureReady(), remainingMs(), 'RPC 握手')
    } catch (e) {
      const c = classify(e)
      return fail(c.kind, `RPC 通道未就绪：${c.text}`)
    }

    // 2) 建临时会话并订阅
    try {
      sid = await withTimeout(rpc.openSession(), remainingMs(), 'RPC 建会话')
    } catch (e) {
      const c = classify(e)
      return fail(c.kind, `RPC 建会话失败：${c.text}`)
    }
    if (!sid) return fail('bad_body', 'RPC 建会话未返回 session_id')
    base.sessionId = sid

    // 3) 跑一轮极短对话
    const ac = new AbortController()
    let usage = null
    let creditConsumed = null
    let runId = null
    let ended = false
    let streamErr = null
    const runStartedAt = now()
    const runBudgetMs = remainingMs()
    const runTimer = setTimeout(() => {
      try {
        ac.abort()
      } catch {
        /* 忽略 */
      }
    }, runBudgetMs)
    try {
      for await (const ev of rpc.run(sid, {
        text: prompt,
        model: { provider: 'lingxi', model_name: model },
        signal: ac.signal,
      })) {
        const arrival = now()
        if (ev.type === 'text' && typeof ev.text === 'string' && ev.text) {
          base.chunks += 1
          if (base.firstTokenMs === null) base.firstTokenMs = Math.max(0, arrival - runStartedAt)
          base.totalMs = Math.max(0, arrival - runStartedAt)
          if (base.reply.length < 200) base.reply = (base.reply + ev.text).slice(0, 200)
        } else if (ev.type === 'usage') {
          if (ev.usage) usage = ev.usage
        } else if (ev.type === 'end') {
          ended = true
          creditConsumed = ev.creditConsumed ?? null
          runId = ev.runId ?? null
        } else if (ev.type === 'error') {
          streamErr = String(ev.message || 'RPC 对话失败')
        }
      }
    } catch (e) {
      const c = classify(e)
      return fail(c.kind, `RPC 对话失败：${c.text}`)
    } finally {
      clearTimeout(runTimer)
    }

    if (ac.signal.aborted) return fail('timeout', `请求超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒内没有完成）`)
    if (streamErr) return fail('stream_error', streamErr)
    if (usage && typeof usage === 'object') {
      const input = usage.input_tokens ?? usage.prompt_tokens
      const output = usage.output_tokens ?? usage.completion_tokens
      if (typeof input === 'number') base.inputTokens = input
      if (typeof output === 'number') base.outputTokens = output
    }
    base.runId = runId
    base.creditConsumed = creditConsumed
    if (base.chunks === 0 && !ended) {
      return fail('empty', 'RPC 对话结束但既没有回复内容也没有 run/end 事件（流可能被中途截断）')
    }
    return {
      ok: true,
      kind: 'ok',
      summary:
        `RPC 对话成功 · ${model} 回复 ${base.reply ? JSON.stringify(base.reply) : '（空正文）'}` +
        ` · 首字 ${base.firstTokenMs ?? '-'} ms / 共 ${base.totalMs ?? '-'} ms` +
        (creditConsumed != null ? ` · 扣 ${creditConsumed} 智点` : ''),
      elapsedMs: Math.max(0, now() - startedAt),
      ...base,
    }
  }

  try {
    out = await doProbe()
  } catch (e) {
    const c = classify(e)
    out = fail(c.kind, `RPC 探测失败：${c.text}`)
  }

  // 4) 清理：有临时会话就尽力删掉；无论清理成败都杀掉这个临时子进程
  if (sid && rpc) {
    try {
      const removed = await withTimeout(rpc.dropSession(sid), CLEANUP_TIMEOUT_MS, 'RPC 清理临时会话')
      out.cleaned = removed !== false
    } catch {
      out.cleaned = false
    }
  }
  try {
    rpc?.dispose?.()
  } catch {
    /* 已释放 */
  }
  return out
}
