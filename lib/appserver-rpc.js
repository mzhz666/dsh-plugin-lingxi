/**
 * 灵犀 app-server RPC 客户端。
 *
 * ## 为什么要有这个东西
 *
 * 灵犀有**两套完全独立**的 API：
 *
 * | | HTTP 通道 | app-server（本模块） |
 * |---|---|---|
 * | 端点 | `lingxi.wps.cn/api/aigc/v3/assistant/…` | 本机 `lingxi.exe --stdin`，JSON-RPC over stdio |
 * | 实际模型 | **固定 `model-s`** | 14 个真实模型，可切换 |
 * | 真实 token | ❌ | ✅ `token_usage.updated` |
 * | 真实积分 | ❌ | ✅ `run.end.credit_consumed` |
 * | 思考过程 | ✅ | ✅ `c_reasoning` |
 *
 * HTTP 通道的 `expect_model` 实测 8 种写法全部无效（连 `zzz-fake-999` 都返回
 * `model-s`），所以想用上 deepseek-v4.1-flash / kimi-k3 这些真模型，只能走
 * app-server。
 *
 * ## 协议来源
 *
 * 全部**实测确认**（2026-11-25，lingxi 166 / 客户端 1.3.47），不是推测：
 * 从 `app.asar` 反查客户端实现 + 直接驱动 exe 验证。踩过的 5 个坑见
 * {@link createAppServerRpc} 的注释。
 *
 * ## 设计原则（照 codely-cli.js 的先例）
 *
 * 1. **子进程隔离**：exe 崩溃不影响 DSH 主进程，杀掉就是干净的
 * 2. `windowsHide: true`：避免每次请求闪控制台窗口
 * 3. **出错一律抛出，绝不返回空流** —— 静默空流会让用户以为「模型没说话」
 * 4. stderr 留尾（限长）用于诊断
 *
 * @module dsh-connect-lingxi/appserver-rpc
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'

/** 覆盖 exe 路径（装到别处时自助修好，不用改代码） */
export const LINGXI_APPSERVER_EXE_ENV = 'DSH_LINGXI_APPSERVER_EXE'

/** 协议版本：硬编码在客户端里，实测匹配 lingxi 166 */
const PROTOCOL_VERSION = '2026-08-13'

/**
 * 建会话用的 `session_type`。
 *
 * 选 `cowork_timer_client` 而不是直觉上的 `cowork_client` —— 后者在灵犀客户端
 * 运行时会失败（它要 workspace 上下文，被客户端占着）。完整对比见
 * `openSession()` 的注释。
 */
const DEFAULT_SESSION_TYPE = 'cowork_timer_client'

/** initialize / login 的超时（客户端里是 120s） */
const HANDSHAKE_TIMEOUT_MS = 120000

/** 单轮 run 的空闲超时：这么久没有任何事件就当卡死 */
const RUN_IDLE_TIMEOUT_MS = 300000

/** stderr 留尾上限 */
const STDERR_TAIL_BYTES = 4000

/** 握手时声明的 capabilities（照客户端原样） */
const CLIENT_CAPABILITIES = {
  bash_approval: false,
  skill_management: false,
  timer_task: true,
  auth_refresh: true,
}

/** 灵犀 app-server 的数据根目录 */
export function defaultAppServerRoot() {
  const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  return join(appData, 'WPS 灵犀', 'app-server-data')
}

/**
 * 解析 exe 路径：环境变量 → 默认路径 → 不存在返回 undefined。
 *
 * ⚠️ 覆盖路径也要 `existsSync` 真检查，否则用户设错了会拿到比默认路径更难懂的 ENOENT。
 */
export function resolveAppServerExe(env = process.env) {
  const override = env[LINGXI_APPSERVER_EXE_ENV]
  if (typeof override === 'string' && override.trim().length > 0) {
    const t = override.trim()
    return existsSync(t) ? t : undefined
  }
  const appData = env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  const candidates = [
    join(appData, 'WPS 灵犀', 'app_server_link', 'service', 'lingxi.exe'),
    join(appData, 'WPS 灵犀', 'service', 'lingxi.exe'),
  ]
  for (const c of candidates) if (existsSync(c)) return c
  return undefined
}

/**
 * JSON-RPC over stdio 传输层。
 *
 * 报文格式：**换行分隔的 JSON**，id 用 `desktop_N` 字符串（照客户端）。
 * 三种报文：request（id+method）、notification（method 无 id）、response（result/error）。
 */
class StdioRpc {
  constructor(child, { onNotification, logger }) {
    this.child = child
    this.logger = logger
    this.pending = new Map()
    this.nextId = 1
    this.buf = ''
    this.stderrTail = ''
    this.onNotification = onNotification
    this.closed = false

    child.stdout.on('data', (c) => this._onData(c.toString('utf8')))
    child.stderr.on('data', (c) => {
      this.stderrTail = (this.stderrTail + c.toString('utf8')).slice(-STDERR_TAIL_BYTES)
    })
    child.once('exit', (code, signal) => {
      this.closed = true
      // 进程死了：把所有挂起的请求 reject 掉，别让调用方永久等
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(new Error(`lingxi app-server 进程已退出（code=${code} signal=${signal}）`))
      }
      this.pending.clear()
    })
  }

  _onData(text) {
    this.buf += text
    let i
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        // 非 JSON 噪声：跳过，不中断整条流
        continue
      }
      if (msg.id !== undefined && (('result' in msg) || ('error' in msg))) {
        const p = this.pending.get(String(msg.id))
        if (p) {
          this.pending.delete(String(msg.id))
          clearTimeout(p.timer)
          if (msg.error) p.reject(new RpcError(msg.error))
          else p.resolve(msg.result)
        }
        continue
      }
      if (typeof msg.method === 'string') {
        try {
          this.onNotification?.(msg.method, msg.params ?? {})
        } catch (e) {
          this.logger?.warn?.(`dsh-connect-lingxi: 通知处理异常 — ${e?.message ?? e}`)
        }
      }
    }
  }

  request(method, params, timeoutMs = 60000) {
    if (this.closed) return Promise.reject(new Error('lingxi app-server 通道已关闭'))
    const id = `desktop_${this.nextId++}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`lingxi app-server 请求超时：${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`写入 app-server 失败：${e?.message ?? e}`))
      }
    })
  }

  notify(method, params) {
    if (this.closed) return
    try {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
    } catch {
      /* 进程已死，静默 */
    }
  }

  getStderrTail() {
    return this.stderrTail
  }
}

/** 把上游 JSON-RPC 错误翻成人话 */
export class RpcError extends Error {
  constructor(errObj) {
    const code = errObj?.code
    const data = errObj?.data ?? {}
    const result = data.result ?? ''
    const msg = data.msg ?? errObj?.message ?? ''
    const hint = data.hint ?? ''
    super(hint || msg || `JSON-RPC 错误 ${code}`)
    this.name = 'RpcError'
    this.code = code
    this.v7code = data.v7code
    this.result = result
    this.rawMessage = msg
    this.hint = hint
  }
}

/**
 * 构造 `run/start` 的 params（纯函数，便于单测）。
 *
 * `max_tokens` 是 app-server run/start 的可选顶层字段（不是 agent_input 里的）。
 * 约定：只有传入合法的正整数 `maxTokens` 才带该字段；不传则整个字段省略，
 * 由 app-server 用自己的默认输出上限（聊天探测、自动专家对话保持此行为）。
 *
 * @param {{sid: string, text: string, model: object, effort?: string|null, maxTokens?: number|null}} input
 * @returns {object}
 */
export function buildRunStartParams(input = {}) {
  const params = {
    action: 'chat',
    session_id: input.sid,
    prompt: input.text,
    // ★ model 必须是对象，且 agent_input 必须在顶层
    model: input.model,
    agent_input: {
      text: input.text,
      ...(input.effort ? { reasoning_effort: input.effort } : {}),
      /**
       * ⚠️ `skills: []` 是**必须**的，不是可选优化。
       *
       * 实测（2026-11-26）：不传这个字段时，模型会优先用 app-server 注入的
       * 原生工具（`c_bash` / `c_read_file` / `python_cell_exec`），而不是
       * 走我们在提示词里要求的 json 围栏。
       *
       * 那些原生工具跑在灵犀自己的沙箱里（`E:\lingxi`，不是用户的项目目录），
       * 而且 DSH 完全看不到 —— 用户会觉得「模型没执行任何步骤」。
       *
       * 传空数组后实测 3/3 全部走围栏。这可能是关掉了 skill 注入，
       * 连带把工具列表也收窄了。
       */
      skills: [],
    },
  }
  const n = Number(input.maxTokens)
  if (Number.isFinite(n) && n > 0) params.max_tokens = Math.floor(n)
  return params
}

/**
 * 创建 app-server 客户端。
 *
 * ## 5 个必须照抄的协议细节（全都实测踩过）
 *
 * | # | 坑 | 正确做法 |
 * |---|---|---|
 * | 1 | `agent_input` 放 `data.agent_input` | **必须放顶层** |
 * | 2 | `model` 传字符串 | **必须是对象** `{provider, model_name}` |
 * | 3 | `session_type` 用 `"chat"` | **必须用** `"cowork_client"` |
 * | 4 | 事件类型读 `params.data.type` | **直接在** `params.type` |
 * | 5 | `--data-dir` 指向 `app-server-data` | **必须** `app-server-data\state` |
 *
 * 第 1 条最致命：前四条都改对了仍是 `InvalidArgument`，就因为位置错。
 */
export function createAppServerRpc(options = {}) {
  const logger = options.logger ?? console
  const verbose = options.verbose === true
  const root = options.root ?? defaultAppServerRoot()
  const exePath = options.exePath ?? resolveAppServerExe()
  const configFile = options.configFile ?? join(root, 'config.json')
  const dataDir = options.dataDir ?? join(root, 'state')

  /** 当前凭据（每次启动时现取，登录态可能刷新过） */
  let getCredential = options.getCredential ?? (() => ({ ok: false, message: '未提供凭据读取器' }))

  let child = null
  let rpc = null
  /** 启动/握手/登录的进行中 promise，避免并发重复启动 */
  let startupPromise = null
  /** 已就绪的标记 */
  let ready = false
  /** 服务端信息（initialize 返回） */
  let serverInfo = null
  let capabilities = null
  /** 模型目录缓存 */
  let modelCache = null
  let modelCacheAt = 0
  /** 会话 → 已订阅标记 */
  const subscribed = new Set()
  /**
   * 全局通知监听器（run generator 会临时挂自己的）。
   *
   * ## ⚠️ 并发隔离（2026-11-26 修的严重 bug）
   *
   * 原来这里是个裸 `Set`，`emitNotification` 把**每一条**通知广播给**每一个**
   * 监听器，不看 `session_id`。于是 DSH 在同一个 step 里并发发两个请求时
   *（典型场景：主对话 + 会话标题生成），两个 `run()` 会互相收到对方的事件。
   *
   * 实测症状（3/3 复现）：标题请求的正文变成
   *
   * ```
   * "Greeting我先搜索一下天津今天的天气情况。```json{"tool":"web_search",…}"
   * ```
   *
   * —— 标题请求拿到了主对话的工具调用内容，两轮输出彻底串台。
   *
   * 修法：通知带 `session_id` 一起派发，监听器按自己的 sid 过滤。
   */
  const listeners = new Set()

  function emitNotification(method, params) {
    // 从 params 里取 session_id（app-server 的每条业务通知都带）
    const sid = typeof params?.session_id === 'string' ? params.session_id : null
    for (const fn of listeners) {
      try {
        fn(method, params, sid)
      } catch {
        /* 单个监听器出错不影响他人 */
      }
    }
  }

  function requireExe() {
    if (!exePath) {
      throw new Error(
        '未找到灵犀本地服务 lingxi.exe，无法使用专家模型。\n' +
          `请确认 WPS 灵犀已安装并至少启动过一次；或用环境变量 ${LINGXI_APPSERVER_EXE_ENV} 指向它的实际路径。`,
      )
    }
    if (!existsSync(configFile)) {
      throw new Error(
        `灵犀 app-server 配置文件不存在：${configFile}\n` +
          '请先启动一次 WPS 灵犀桌面端，让它生成配置。',
      )
    }
  }

  async function doStartup() {
    requireExe()
    const cred = getCredential()
    if (!cred?.ok || !cred.wps_sid) {
      throw new Error(
        `灵犀登录态不可用：${cred?.message ?? '缺少 wps_sid'}。\n` +
          '请在插件设置卡片里扫码登录，或完全退出灵犀后运行插件目录下的 refresh-lingxi-cred.ps1 刷新凭据。',
      )
    }

    if (verbose) {
      logger.info?.(`dsh-connect-lingxi: 启动 app-server ${exePath}`)
    }

    child = spawn(exePath, ['--stdin', '--auth-storage=runtime', '--config', configFile, '--data-dir', dataDir], {
      cwd: process.cwd(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    child.on('error', (e) => {
      logger?.warn?.(`dsh-connect-lingxi: app-server spawn 失败 — ${e?.message ?? e}`)
    })

    rpc = new StdioRpc(child, { onNotification: emitNotification, logger })

    // ── initialize ──
    const init = await rpc.request(
      'initialize',
      {
        protocol_version: PROTOCOL_VERSION,
        client_info: { name: 'wps-lingxi-desktop', version: options.clientVersion ?? '1.3.47' },
        capabilities: CLIENT_CAPABILITIES,
        // device_id 要稳定：同一台机器固定，否则服务端会当成新设备
        device_id: options.deviceId ?? `dsh-lingxi-${cred.uid ?? 'unknown'}`,
        device_name: options.deviceName ?? hostname(),
      },
      HANDSHAKE_TIMEOUT_MS,
    )

    serverInfo = init?.server_info ?? null
    capabilities = init?.capabilities ?? null

    // 协议版本漂移检查：不阻断，但要留痕（灵犀升级可能改）
    if (init?.protocol_version && init.protocol_version !== PROTOCOL_VERSION) {
      logger?.warn?.(
        `dsh-connect-lingxi: 服务端协议版本 ${init.protocol_version} 与本插件假定的 ${PROTOCOL_VERSION} 不同，` +
          '可能出现兼容问题',
      )
    }
    if (verbose && serverInfo) {
      logger.info?.(
        `dsh-connect-lingxi: app-server 就绪 ${serverInfo.name} ${serverInfo.version} (${serverInfo.commit ?? '?'})`,
      )
    }

    // ── initialized 通知（必须紧跟）──
    rpc.notify('initialized')

    // ── 登录 ──
    const login = await rpc.request(
      'account/login/start',
      { auth_mode: 'wps_sid', wps_sid: cred.wps_sid },
      HANDSHAKE_TIMEOUT_MS,
    )
    if (login?.logged_in !== true) {
      throw new Error(`灵犀登录失败：${JSON.stringify(login).slice(0, 200)}`)
    }

    ready = true
    return { serverInfo, capabilities, login }
  }

  /** 确保已启动并完成握手登录（幂等） */
  async function ensureReady() {
    if (ready && rpc && !rpc.closed) return { serverInfo, capabilities }
    if (startupPromise) return startupPromise
    ready = false
    startupPromise = doStartup()
      .catch((e) => {
        ready = false
        // 启动失败要清理半死的进程，否则下次会连到一个坏通道
        try {
          child?.kill()
        } catch {
          /* 忽略 */
        }
        child = null
        rpc = null
        throw e
      })
      .finally(() => {
        startupPromise = null
      })
    return startupPromise
  }

  /** 列出真实模型（14 个） */
  async function listModels({ force = false } = {}) {
    const TTL = 10 * 60 * 1000
    if (!force && modelCache && Date.now() - modelCacheAt < TTL) return modelCache
    await ensureReady()
    const r = await rpc.request('model/list', {}, 30000)
    const models = Array.isArray(r?.models) ? r.models : []
    modelCache = models
    modelCacheAt = Date.now()
    return models
  }

  /**
   * 建会话并订阅（返回 session_id）。
   *
   * ## ⚠️ 为什么默认类型从 `cowork_client` 改成了 `cowork_timer_client`
   *
   * 2026-11-26 实测发现：**灵犀客户端运行着的时候，`cowork_client` 会建会话失败**
   *（`InvalidArgument 40001`）。它需要 workspace/project 上下文，而那份上下文被
   * 客户端自己占着。之前能用是因为当时客户端没在跑。
   *
   * 实测（10 种类型逐个试）结果：
   *
   * | 类型 | 建会话 | 能跑 run/start | 出现在客户端列表 |
   * |---|---|---|---|
   * | `cowork_client` | ❌ InvalidArgument | — | — |
   * | `cowork_cloud` / `cowork_client_project` | ❌ | — | — |
   * | `chat` | ✅ | ❌ InvalidArgument | — |
   * | `cowork_mobile` | ✅ | ❌ 无正文事件 | — |
   * | **`cowork_timer_client`** | ✅ | ✅ | **否** |
   * | `cowork_wiki_client` | ✅ | ✅ | 否 |
   * | `cowork_mobile_remote` | ✅ | ✅ | 否 |
   * | `cowork_web` | ✅ | ✅ | 否 |
   * | `cowork_im_client` | ✅ | ✅ | 否（但删不掉） |
   *
   * 「出现在客户端列表」的判定依据：跑完一轮后 `session/list` 数量不变
   *（基线 30，全程 30）。说明这几个类型的会话不进客户端的历史列表。
   *
   * 选 `cowork_timer_client` 的理由：跑得通、删得掉、不进客户端列表。
   *
   * @param {string} sessionType
   */
  async function openSession(sessionType = DEFAULT_SESSION_TYPE) {
    await ensureReady()
    const st = await rpc.request('session/start', { session_type: sessionType }, 30000)
    const sid = st?.session_id
    if (!sid) throw new Error(`session/start 未返回 session_id：${JSON.stringify(st).slice(0, 200)}`)
    await subscribe(sid)
    return sid
  }

  /**
   * 删掉一个会话。
   *
   * 跑完就删是本插件的**默认行为**（见 `run()` 的 `cleanup` 参数）：
   * 每轮对话在 app-server 侧都会落一个 session 目录，不删会无限堆积
   *（实测跑几十轮测试后积了 95 个目录）。
   *
   * 删除失败**只记日志不抛错**：会话已经用完了，因为清理失败而让整轮报错
   * 是本末倒置。
   *
   * @returns {Promise<boolean>} 是否真的删掉了（探测结果里的 `cleaned` 要用它）
   */
  async function dropSession(sid) {
    if (!sid) return false
    try {
      await rpc.request('session/delete', { session_id: sid }, 15000)
      subscribed.delete(sid)
      return true
    } catch (e) {
      logger?.warn?.(`dsh-connect-lingxi: 清理 app-server 会话 ${sid} 失败 — ${e?.message ?? e}`)
      return false
    }
  }

  async function subscribe(sid) {
    if (subscribed.has(sid)) return
    try {
      await rpc.request('session/subscribe', { session_id: sid }, 20000)
      subscribed.add(sid)
    } catch (e) {
      // 订阅失败不致命（事件可能仍然来），但留痕
      logger?.warn?.(`dsh-connect-lingxi: session/subscribe 失败 — ${e?.message ?? e}`)
    }
  }

  /**
   * 跑一轮，产出结构化事件。
   *
   * 产出：
   *   { type: 'reasoning', text }       思考增量
   *   { type: 'text', text }            正文增量
   *   { type: 'usage', usage, context } 真实 token
   *   { type: 'end', creditConsumed, sessionCreditConsumed, runId }
   *   { type: 'error', message }        上游报错
   *
   * @param {string} sid
   * `maxTokens` 可选：正整数时作为 `run/start.max_tokens` 顶层字段传给 app-server（真实模型输出上限）；
   * 不传则省略该字段，由 app-server 使用自己的默认值（对话探测 / 自动专家对话保持不传）。
   *
   * @param {{text: string, model: {provider: string, model_name: string}, effort?: string, maxTokens?: number|null, signal?: AbortSignal}} req
   */
  async function* run(sid, req) {
    await ensureReady()
    await subscribe(sid)

    // 事件队列：通知回调往里塞，generator 从里取
    const queue = []
    let wake = null
    let finished = false
    let failure = null

    /**
     * 事件监听器。
     *
     * ⚠️ **必须按 `sid` 过滤**：DSH 会在同一个 step 里并发发多个请求
     *（主对话 + 会话标题），每个 `run()` 只该收到自己那轮的 `session_id` 事件。
     * 不过滤就会串台 —— 标题请求收到主对话的工具调用，实测 3/3 复现。
     *
     * 允许 `sid` 为空：少数通知（如 `account/updated`）不带 session_id，
     * 那些与具体会话无关，收下也无害（但不处理）。
     */
    const listener = (method, params, evSid) => {
      // 会话不匹配 → 不是这一轮的，直接丢
      if (evSid !== null && evSid !== sid) return
      const p = params ?? {}
      const norm = String(method).replaceAll('.', '/')
      if (norm === 'component/content') {
        // ★ type 直接在 params 上（不是 params.data.type）
        if (p.type === 'c_text' && typeof p.delta === 'string' && p.delta) {
          queue.push({ type: 'text', text: p.delta })
        } else if (p.type === 'c_reasoning' && typeof p.delta === 'string' && p.delta) {
          queue.push({ type: 'reasoning', text: p.delta })
        }
      } else if (norm === 'component/end') {
        // full_content 作为兜底：某些模型只发 end 不发 content delta
        if (p.type === 'c_text' && typeof p.full_content === 'string' && p.full_content) {
          queue.push({ type: 'text_full', text: p.full_content })
        } else if (p.type === 'c_reasoning' && typeof p.full_content === 'string' && p.full_content) {
          queue.push({ type: 'reasoning_full', text: p.full_content })
        }
      } else if (norm === 'token_usage/updated' || norm === 'token/usage/updated') {
        // ⚠️ method 实际是 `token_usage.updated`（下划线），点号归一化成
        // `/` 之后是 `token_usage/updated`。写成 `token/usage/updated` 永远不匹配
        // —— 实测就是这样漏掉了唯一的真实 token 来源。
        queue.push({ type: 'usage', usage: p.usage ?? null, context: p.context ?? null, available: p.usage_available })
      } else if (norm === 'run/end') {
        queue.push({
          type: 'end',
          creditConsumed: p.credit_consumed ?? null,
          sessionCreditConsumed: p.session_credit_consumed ?? null,
          runId: p.run_id ?? null,
        })
        finished = true
      } else if (norm === 'error' || norm === 'agent/error') {
        const message = String(p.hint ?? p.msg ?? p.message ?? '未知错误')
        queue.push({ type: 'error', message })
        failure = message
        finished = true
      }
      wake?.()
    }

    listeners.add(listener)

    // 记录已消费位置，避免 full_content 覆盖掉已流出的文本时重复
    let sawTextDelta = false
    let sawReasoningDelta = false
    let emittedTextLen = 0
    let emittedReasoningLen = 0

    try {
      const ack = await rpc.request(
        'run/start',
        buildRunStartParams({ sid, text: req.text, model: req.model, effort: req.effort, maxTokens: req.maxTokens }),
        60000,
      )

      let lastEventAt = Date.now()
      while (true) {
        // 排空队列
        while (queue.length > 0) {
          const ev = queue.shift()
          lastEventAt = Date.now()
          if (ev.type === 'text') {
            sawTextDelta = true
            emittedTextLen += ev.text.length
            yield ev
          } else if (ev.type === 'reasoning') {
            sawReasoningDelta = true
            emittedReasoningLen += ev.text.length
            yield ev
          } else if (ev.type === 'text_full') {
            // 只在没收到过 delta 时才用 full（避免重复输出）
            if (!sawTextDelta && ev.text.length > emittedTextLen) {
              emittedTextLen = ev.text.length
              yield { type: 'text', text: ev.text }
            }
          } else if (ev.type === 'reasoning_full') {
            if (!sawReasoningDelta && ev.text.length > emittedReasoningLen) {
              emittedReasoningLen = ev.text.length
              yield { type: 'reasoning', text: ev.text }
            }
          } else {
            yield ev
          }
        }

        if (finished) break
        if (req.signal?.aborted) {
          // 取消：通知上游中断，但不抛错（调用方主动取消）
          try {
            await rpc.request('run/interrupt', { session_id: sid, run_id: ack?.run_id }, 10000)
          } catch {
            /* 中断失败不致命 */
          }
          break
        }
        if (Date.now() - lastEventAt > RUN_IDLE_TIMEOUT_MS) {
          throw new Error(`灵犀 app-server 超过 ${Math.round(RUN_IDLE_TIMEOUT_MS / 1000)} 秒没有事件，判定卡死`)
        }

        // 等下一个事件或短超时
        await new Promise((resolve) => {
          wake = () => {
            wake = null
            resolve()
          }
          const t = setTimeout(() => {
            wake = null
            resolve()
          }, 250)
          t.unref?.()
        })
      }

      if (failure) {
        throw new Error(failure)
      }
    } finally {
      listeners.delete(listener)
    }
  }

  function dispose() {
    ready = false
    subscribed.clear()
    listeners.clear()
    try {
      child?.stdin?.end()
    } catch {
      /* 忽略 */
    }
    try {
      child?.kill()
    } catch {
      /* 忽略 */
    }
    child = null
    rpc = null
    serverInfo = null
    capabilities = null
  }

  return {
    ensureReady,
    listModels,
    openSession,
    dropSession,
    subscribe,
    run,
    dispose,
    getStderrTail: () => rpc?.getStderrTail?.() ?? '',
    getServerInfo: () => serverInfo,
    getCapabilities: () => capabilities,
    isReady: () => ready && !!rpc && !rpc.closed,
    setCredentialReader(fn) {
      getCredential = fn
    },
    /** 诊断信息（doctor 用） */
    describe() {
      return {
        exePath,
        configFile,
        dataDir,
        exeExists: !!exePath && existsSync(exePath),
        configExists: existsSync(configFile),
        dataDirExists: existsSync(dataDir),
        ready,
        serverInfo,
        capabilities,
      }
    },
  }
}
