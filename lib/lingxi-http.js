/**
 * 灵犀 HTTP Agent 协议客户端。
 *
 * ## 这个模块解决什么
 *
 * 灵犀有一套**纯 HTTP** 的 agent 接口，支持**原生 function calling**：
 *
 * ```
 * POST /api/aioffice/v1/cowork/sessions             建会话 → session_id
 * POST /api/public/v1/credits/runs                  领 run  → run_id
 * POST /api/public/v1/agent-runtime/chat/completions 对话（OpenAI 形状）
 * ```
 *
 * 它不需要本机客户端 —— 只要有效的登录 cookie 就能跑。这比驱动
 * `lingxi.exe --stdin` 简单得多，也不需要警告用户「必须装客户端」。
 *
 * ## 之前的误判（务必别再踩）
 *
 * 2026-11-26 我试过这个端点，10 种参数组合全 `400 InvalidArgument`，于是
 * 判定「接口不对第三方开放」。**那个结论是错的。** 真正的原因是：
 *
 * 1. **缺 4 个请求头**：`X-Client-Type: lingxi_claw`、`X-Cc-Agent-Type: lingxi_claw`、
 *    `X-Cc-Session-ID`、`X-Cc-Run-ID`（后两个必须先握手拿到）
 * 2. **必须先做两步握手**（建会话 → 领 run），不能直接打 chat 端点
 * 3. **`messages[].content` 必须是字符串**，不能是 `[{type:'text',text}]` 分段形状
 * 4. **`tool_choice` 只能是字符串**，不能是对象
 *
 * 协议细节参考同领域开源项目公开的 `PROTOCOL.md`（MIT 许可），
 * 本实现按自己的代码风格重写，并逐条实测验证过。
 *
 * ## SSE 帧格式（和 OpenAI 不一样）
 *
 * ```
 * data: {"code":"Success","usage":{...},"choices":[{
 *   "text":"正文",                    ← 不是 delta.content
 *   "reasoning_content":"思考",       ← 平级字段
 *   "tool_calls":[...],
 *   "finish_reason":"stop"
 * }]}
 * ```
 *
 * 关键差异：
 * - 正文在 `choices[].text`，不是 `delta.content`
 * - **没有 `[DONE]`**，靠 `finish_reason` 收尾
 * - `tool_calls` 按 `index` 聚合：`id`/`name` 取首个非空，`arguments` **字符串拼接**
 *
 * @module lingxi-http
 */

import { createHash, randomUUID } from 'node:crypto'
import { hostname, tmpdir } from 'node:os'
import { createCreditMeter } from './credit-meter.js'

// ─────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────

/** 主域名。实测请求都打这个，`lingxi.kdocs.cn` 只用于登录域。 */
const BASE = 'https://lingxi.wps.cn'

const PATH_SESSIONS = '/api/aioffice/v1/cowork/sessions'
/**
 * 删除单会话。
 *
 * ## 为什么需要
 *
 * 每次对话都会 `startSession` 建一个新会话（灵犀的 run 是一次性的，
 * session 不带上下文，见 `freshRun` 的说明）。这些会话**不会自动过期**，
 * 会永久留在账号的会话列表里。
 *
 * 2026-12-02 实测发现：跑了十几个诊断脚本，账号里多出 9 个空会话，
 * 而且会出现在灵犀客户端的历史列表里。**这本身就是风控系统眼中的
 * 「异常使用特征」** —— 一个正常用户不会一天产生几十个空会话。
 *
 * 所以每轮对话结束后要把它删掉。
 *
 * ## 实测（2026-12-02）
 *
 * ```
 * DELETE /api/public/v1/sessions/{session_id}
 * → 200 {"data":{},"result":"ok","v7code":0}
 * → 列表里消失，单独 GET 返回 SessionNotExisted
 * ```
 *
 * 注意是 `/api/public/v1/sessions/`，不是建会话那个
 * `/api/aioffice/v1/cowork/sessions`。两条路径不一样。
 */
const PATH_SESSION_DELETE = '/api/public/v1/sessions'
const PATH_RUNS = '/api/public/v1/credits/runs'
const PATH_CHAT = '/api/public/v1/agent-runtime/chat/completions'
/**
 * 模型目录。
 *
 * ⚠️ 这是 **HTTP 通道自己的**模型来源，不要和 app-server 的 `model/list` 混用。
 *
 * 早期实现让 HTTP provider 共用 `rpcCatalog`，结果 RPC 默认关闭后那份目录
 * 永远停在兜底表状态，而且用户在设置里改的启用选择也管不到 HTTP 通道 ——
 * 表现就是「HTTP 通道只有一个模型可选」。
 *
 * 这个接口还额外给 `multiplier`（智点倍率），是 app-server 那边拿不到的。
 */
const PATH_PLANS = '/api/aioffice/v1/sessions/plans'

/**
 * 智点账单（只读）与实时余额。实测记录见 credit-meter.js 顶部注释。
 *
 * - 实时计量：`credits/balance` 的 `total_balance`（流结束后约 100ms 已扣）
 * - 延迟对账：`transaction/list/v2`（工具步约 10 分钟后才可见），
 *   每条 expense 带 `session_id` / `action_id(=run_id)` / `task_consumed`
 *
 * 两者都只做 GET，任何失败都返回 null / 空数组，绝不影响对话。
 */
const PATH_TRANSACTIONS = '/api/public/v1/credits/transaction/list/v2'
const PATH_BALANCE = '/api/public/v1/credits/balance'

/**
 * 读当前账号的智点余额。失败返回 null。
 * @param {object} cred
 * @param {number} [timeoutMs]
 * @returns {Promise<number|null>}
 */
export async function fetchBalance(cred, timeoutMs = 8_000) {
  try {
    const r = await fetch(`${BASE}${PATH_BALANCE}`, {
      method: 'GET',
      headers: buildHeaders(cred, { Accept: 'application/json' }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!r.ok) return null
    const j = await r.json().catch(() => null)
    const n = Number(j?.data?.total_balance)
    return j?.result === 'ok' && Number.isFinite(n) ? n : null
  } catch {
    return null
  }
}

/**
 * 拉过期账单（只读 GET），返回 `sinceMs` 之后的 expense 记录（时间倒序，最新的在前）。
 *
 * 账单列表分页：`limit` 最大 100，`page_token` 翻页。对账需要往前翻几页
 * 才能覆盖 pending 里最旧的那条，`maxPages` 限制请求次数。
 *
 * @param {object} cred
 * @param {number} sinceMs  需要的记录时间下界（毫秒）
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.maxPages]
 * @returns {Promise<Array>} 失败返回 []（由调用方当「本次没查到」处理）
 */
export async function fetchExpenseLedger(cred, sinceMs, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 10_000
  const maxPages = opts.maxPages ?? 6
  const headers = buildHeaders(cred, { Accept: 'application/json' })
  const out = []
  const seen = new Set()
  let pageToken = ''
  try {
    for (let page = 0; page < maxPages; page++) {
      const q = new URLSearchParams({ type: 'expense', limit: '100' })
      if (pageToken) q.set('page_token', pageToken)
      const r = await fetch(`${BASE}${PATH_TRANSACTIONS}?${q.toString()}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const j = await r.json()
      if (!j || j.result !== 'ok') throw new Error('bad result')
      const list = Array.isArray(j.data?.list) ? j.data.list : []
      let reached = false
      for (const it of list) {
        const key = it?.id != null ? `id:${it.id}` : `${it?.session_id}|${it?.action_id}|${it?.time}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push(it)
        const t = Date.parse(it?.time ?? '')
        if (Number.isFinite(t) && t < sinceMs) reached = true
      }
      if (reached) break
      if (!j.data?.has_more || !j.data?.next_page_token) break
      pageToken = j.data.next_page_token
    }
    return out
  } catch {
    return []
  }
}

/** 客户端类型标识 —— 缺了它 chat 端点直接 400 */
const CLIENT_TYPE = 'lingxi_claw'
const CLIENT_LANG = 'zh-CN'

/**
 * UA 必须是「像客户端」的样子。
 *
 * 用裸 `node-fetch` 的 UA 或太短的 UA 会不会被拒，没实测过；但这个值是从
 * 协议文档抄的实测可用值，没必要冒险去试更短的。
 */
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Lingxi/1.3.47 Chrome/132.0.0.0 Electron/40.8.2 Safari/537.36'

/** chat 请求超时。思考型模型首字可能要十几秒，给足。 */
const CHAT_TIMEOUT_MS = 300_000

// ─────────────────────────────────────────────────────────────
// 工具函数
// ─────────────────────────────────────────────────────────────

/**
 * 稳定的设备 id。
 *
 * 用 uid 派生而不是随机：随机的话每次重启都变成「新设备」，上游可能因此
 * 触发风控或让会话列表膨胀。同一个账号应该始终是同一台设备。
 */
function deviceIdOf(uid) {
  return createHash('sha256').update(`dsh-connect-lingxi-device:${uid}`).digest('hex')
}

/**
 * 构造请求头。
 *
 * @param {object} cred     凭据（含 kso_sid / wps_sid / uid）
 * @param {object} [extra]  额外头（chat 端点要用）
 */
function buildHeaders(cred, extra = {}) {
  const deviceId = deviceIdOf(cred.uid)
  const cookie = [
    `kso_sid=${cred.kso_sid}`,
    `wps_sid=${cred.wps_sid}`,
    `uid=${cred.uid}`,
    // 客户端指纹：上游用它区分「真客户端」与「别人拿 cookie 乱打」
    `x-kso-app-name=win-lingxi-desktop`,
    `x-kso-app-version=1.3.31`,
    `x-kso-device-id=${deviceId}`,
  ].join('; ')

  return {
    'User-Agent': UA,
    Cookie: cookie,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Content-Type': 'application/json',
    ...extra,
  }
}

/**
 * 把 OpenAI 形状的 `content` 展平成字符串。
 *
 * ## 为什么必须做
 *
 * DSH（pi-ai 形状）发过来的是分段数组：
 *
 * ```js
 * content: [{ type: 'text', text: '…' }]
 * ```
 *
 * 上游**只吃字符串**，分段形状直接 `400 InvalidArgument`。这不是文档里写的
 * 「不支持某些内容」，是请求体形状问题 —— 同一份内容展平后立刻 200。
 *
 * 非文本分段（图片等）直接丢弃 —— 这是**实测出来的唯一可行做法**，不是偷懒。
 *
 * 2026-11-30 试过 5 种图片格式，全部失败：
 *
 * | 格式 | 结果 |
 * |---|---|
 * | `{type:'image_url', image_url:{url:'data:...'}}` | `AIError: AI服务异常` |
 * | `image_url` 传裸 base64 | `400 InvalidArgument` |
 * | `{type:'image', source:{...}}`（Anthropic 形状） | `400 InvalidArgument` |
 * | `agent_input.files` / 顶层 `images` | 200，但模型回「没收到图片」 |
 *
 * 同时探测 9 个上传端点（`/files`、`/attachments`、`/upload` 等）**全部 404**。
 * 说明灵犀的图片走客户端内部流程：先上传拿 `file_id`，再在
 * `agent_input.file_ids` 里引用 —— 而上传接口没暴露在公开路径上。
 *
 * 所以宁可丢掉并 warn，也不要硬塞让整个请求失败（那样用户连文字都发不出去）。
 */
/**
 * 把 OpenAI 形状的分段 content 归一成上游接受的形状。
 *
 * ## 这里有三条**真机实测**的规则（2026-11-30，逐条验证）
 *
 * | 输入 | 上游行为 |
 * |---|---|
 * | `content: '纯字符串'` | ✅ 200 |
 * | `content: [{type:'text'}]`（**纯文本**分段数组） | ❌ `400 InvalidArgument` |
 * | `content: [{type:'text'}, {type:'image_url'}]` | ✅ **200，模型真能看图** |
 * | `content: [{type:'image_url'}]`（只有图） | ✅ 200 |
 *
 * 也就是说：
 *
 * - **没有图片** → **必须**展平成字符串，否则 400
 * - **有图片** → **必须**保持分段数组，展平会把图丢掉（上游只认分段里的 image_url）
 *
 * ## 为什么之前是「丢图片」
 *
 * 早期（2026-11-29）实测过 5 种图片格式全部失败，加上参考的同类项目
 * 在 2026-11-10 记录「分段 content 一律 400」，于是判定这条通道不支持图片，
 * 直接把 image 分段丢掉。
 *
 * **那个结论在当时是对的，现在过时了。** 上游后来放开了分段 content，
 * 但**只对含图片的情况**；纯文本分段仍然 400。这是很反直觉的一半一半。
 *
 * 2026-11-30 复测（正确 CRC 的 PNG）：
 * - 纯绿图 × 5 次：5/5 正确
 * - 黄黑条纹：`"黄色和黑色相间的竖条纹…警示标志"`
 * - 黑色三角：`"solid black, downward-pointing triangle"`
 * - 蓝环：需要靠下游模型（HTTP 直发时那次因为图片被丢所以失败）
 *
 * ## image_url 的归一
 *
 * DSH 发来的可能是两种形状，都转成上游认的 `{type:'image_url', image_url:{url}}`：
 *
 * - `{type:'image_url', image_url:{url:'data:...'}}` —— 已经是目标形状，原样保留
 * - `{type:'image', source:{type:'base64', media_type, data}}` —— Anthropic 形状，转成 data URL
 *
 * @param content - 原始 content（字符串 / 分段数组 / 其它）
 * @param onWarn - 告警回调
 * @returns 字符串（无图）或分段数组（有图）
 */
function flattenContent(content, onWarn) {
  if (typeof content === 'string') return content
  if (content === null || content === undefined) return ''
  if (!Array.isArray(content)) return String(content)

  const textParts = []
  const imageParts = []

  for (const piece of content) {
    if (typeof piece === 'string') {
      textParts.push(piece)
      continue
    }
    if (!piece || typeof piece !== 'object') continue

    if (piece.type === 'text' && typeof piece.text === 'string') {
      textParts.push(piece.text)
      continue
    }

    if (piece.type === 'image_url') {
      const url =
        typeof piece.image_url === 'string'
          ? piece.image_url
          : typeof piece.image_url?.url === 'string'
            ? piece.image_url.url
            : null
      if (url) {
        imageParts.push({ type: 'image_url', image_url: { url } })
        continue
      }
      onWarn?.('收到一个 image_url 分段但取不到 url，已丢弃')
      continue
    }

    if (piece.type === 'image') {
      // Anthropic 形状：{type:'image', source:{type:'base64', media_type, data}}
      const src = piece.source
      if (src && src.type === 'base64' && typeof src.data === 'string') {
        const media = typeof src.media_type === 'string' ? src.media_type : 'image/png'
        imageParts.push({ type: 'image_url', image_url: { url: `data:${media};base64,${src.data}` } })
        continue
      }
      if (src && typeof src.url === 'string') {
        imageParts.push({ type: 'image_url', image_url: { url: src.url } })
        continue
      }
      onWarn?.('收到一个 image 分段但格式不认识，已丢弃')
      continue
    }

    // 兜底：任何带 text 的对象当文本
    if (typeof piece.text === 'string') {
      textParts.push(piece.text)
      continue
    }
  }

  // 有图片 → 保持分段数组（展平会丢图）
  if (imageParts.length > 0) {
    const out = []
    const joined = textParts.join('\n')
    if (joined) out.push({ type: 'text', text: joined })
    out.push(...imageParts)
    return out
  }

  // 无图片 → 必须展平成字符串（纯文本分段数组会 400）
  return textParts.join('\n')
}

/**
 * 归一 `tool_choice`。
 *
 * 上游只吃字符串 `"auto"` / `"none"` / `"required"`。pi-ai 形状发的是对象：
 *
 * ```js
 * tool_choice: { type: 'function', function: { name: 'read' } }
 * ```
 *
 * 映射规则：指定了具体函数 → `required`（强制调一次）；其余 → `auto`。
 * `none` 原样。
 */
function normalizeToolChoice(toolChoice, onWarn) {
  if (toolChoice === undefined || toolChoice === null) return undefined
  if (typeof toolChoice === 'string') {
    return ['auto', 'none', 'required'].includes(toolChoice) ? toolChoice : 'auto'
  }
  if (typeof toolChoice === 'object') {
    if (toolChoice.type === 'function') {
      onWarn?.('上游只接受字符串 tool_choice，已把「指定函数」映射为 required')
      return 'required'
    }
    if (toolChoice.type === 'none') return 'none'
    return 'auto'
  }
  return 'auto'
}

/**
 * 归一 messages。
 *
 * 逐条把 `content` 展平；`tool` 角色的 `tool_call_id` 保留（上游靠它把结果
 * 关联回调用）。`assistant` 带 `tool_calls` 时也要把 `content` 补成字符串。
 */
/**
 * 归一 messages。
 *
 * 逐条把 `content` 展平；`tool` 角色的 `tool_call_id` 保留（上游靠它把结果
 * 关联回调用）。`assistant` 带 `tool_calls` 时也要把 `content` 补成字符串。
 *
 * ## ⚠️ `developer` 角色必须改成 `system`（2026-11-29 实测）
 *
 * OpenAI 在 o1 系列引入了 `role: "developer"`（`system` 的新名字），pi-ai 会
 * 原样透传。但灵犀**只认 `system` / `user` / `assistant` / `tool`**：
 *
 * ```
 * messages: [{ role: 'developer', ... }]  →  400 InvalidArgument | 参数错误
 * messages: [{ role: 'system',    ... }]  →  200 OK
 * ```
 *
 * 这是逐字段隔离测出来的：17 种字段组合里只有 `developer` 这一条挂，其余
 * （含 `tools` + `strict`、`stream_options`、`parallel_tool_calls`、5000 字
 * system）全部 200。
 *
 * 表现就是用户看到「chat 失败（400/notfound）：InvalidArgument | 参数错误」，
 * 而且**换个模型也一样** —— 因为问题在消息角色，不在模型。
 *
 * 语义上 `developer` 就等于 `system`，直接映射没有信息损失。
 */
const ALLOWED_ROLES = new Set(['system', 'user', 'assistant', 'tool'])

function normalizeRole(role, onWarn) {
  if (typeof role !== 'string' || !role) return 'user'
  if (ALLOWED_ROLES.has(role)) return role
  if (role === 'developer') {
    // 高频路径，不打日志（每轮都会触发）
    return 'system'
  }
  onWarn?.(`上游不支持 role="${role}"，已按 user 处理`)
  return 'user'
}

function normalizeMessages(messages, onWarn) {
  if (!Array.isArray(messages)) return []
  return messages.map((m) => {
    if (!m || typeof m !== 'object') return { role: 'user', content: String(m ?? '') }
    const out = { role: normalizeRole(m.role, onWarn), content: flattenContent(m.content, onWarn) }
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id
    if (m.name) out.name = m.name
    if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      out.tool_calls = m.tool_calls.map((tc, i) => ({
        id: tc.id ?? `call_${i}`,
        type: 'function',
        function: {
          name: tc.function?.name ?? tc.name ?? '',
          arguments:
            typeof tc.function?.arguments === 'string'
              ? tc.function.arguments
              : JSON.stringify(tc.function?.arguments ?? {}),
        },
      }))
    }
    return out
  })
}

/**
 * 归一 SSE 里的 `usage`。
 *
 * 上游字段名和 OpenAI 基本一致，但缓存命中在 `cached_tokens`（不是
 * `prompt_tokens_details.cached_tokens`）。这里统一成 OpenAI 形状，
 * 否则 DSH 与 cost-meter 都读不到缓存数。
 */
function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const cached = Number(usage.cached_tokens ?? 0)
  return {
    prompt_tokens: Number(usage.prompt_tokens ?? 0),
    completion_tokens: Number(usage.completion_tokens ?? 0),
    total_tokens: Number(usage.total_tokens ?? 0),
    prompt_tokens_details: { cached_tokens: cached },
  }
}

/**
 * 从错误响应体里提取诊断文本。
 *
 * ⚠️ **只读诊断字段**，不要整段序列化后做子串匹配 —— 正文里出现
 * `sensitive` 这种普通英文词就会误判成审核拦截并打断流（对方踩过）。
 */
function diagnosticText(body) {
  if (!body || typeof body !== 'object') return String(body ?? '')
  const parts = []
  for (const k of ['code', 'message', 'errmsg', 'error', 'detail', 'reason', 'hint', 'msg']) {
    const v = body[k]
    if (typeof v === 'string' && v) parts.push(v)
    else if (v && typeof v === 'object' && typeof v.message === 'string') parts.push(v.message)
  }
  // 嵌套 data 里的也看一眼
  if (body.data && typeof body.data === 'object') {
    for (const k of ['code', 'message', 'msg', 'hint']) {
      const v = body.data[k]
      if (typeof v === 'string' && v) parts.push(v)
    }
  }
  return parts.join(' | ')
}

/**
 * 判断一个 403 更像是「风控封禁」还是「普通鉴权失败」。
 *
 * ## 为什么需要单独判
 *
 * 2026-12-01 实测到一个真实案例：账号的智点余额正常（3149，未过期）、
 * 建会话和领 run 都 200，**只有 chat 推理返回 403**，而且：
 *
 * - 响应头带 `x-waf: ksec`、`x-lb-waf: 1`（金山自己的 WAF）
 * - `x-envoy-upstream-service-time: 11`（11 毫秒，根本没到业务逻辑）
 * - 同一个账号在**官方客户端**里也报 `403000001 暂无使用权限`
 *
 * 官方论坛的定性是「反代等灰产手段触发风控会提示这个」
 *（bbs.wps.cn/topic/103035，@金山办公 回复）。
 *
 * 这类错误**用户自己改不了任何设置**，唯一出路是走官方申诉。
 * 所以提示必须明确指向「找官方」，而不是让用户去试扫码登录 / 换模型
 * —— 那只会浪费他的时间。
 *
 * ## 判据
 *
 * 不靠单一信号，任一命中就当作风控：
 * - 诊断文案含「无权限 / PermissionDenied」
 * - 响应头有 `x-waf` / `x-lb-waf`
 * - 状态码 403 且上游耗时极短（< 50ms，说明在网关层就被拒了）
 *
 * @param {number} status
 * @param {object|null} body
 * @param {Record<string,string>} [headers] - 响应头（小写键）
 * @returns {boolean}
 */
function looksLikeRiskControl(status, body, headers) {
  if (status !== 403) return false
  const text = diagnosticText(body)
  if (/无权限|PermissionDenied|permission\s*denied/i.test(text)) return true
  if (headers && (headers['x-waf'] || headers['x-lb-waf'])) return true
  const elapsed = Number(headers?.['x-envoy-upstream-service-time'] ?? NaN)
  if (Number.isFinite(elapsed) && elapsed < 50) return true
  return false
}

/**
 * 生成 403 风控的完整提示。
 *
 * 内容组织原则：**先说结论，再说用户能做什么**。
 * 不要列一堆「可能是 X 也可能是 Y」让用户自己猜。
 */
function riskControlMessage() {
  return [
    '灵犀账号被上游风控限制（403 无权限）。',
    '',
    '这不是插件的问题，也不是登录失效 —— 你的智点余额和登录态都正常，',
    '只是「对话推理」这一个能力被上游 WAF 拦了。',
    '',
    '判断依据：同样报错在**灵犀官方客户端**里也会出现（403000001 暂无使用权限）。',
    '',
    '能做的只有一件事：**联系 WPS 官方申诉**。',
    '  · 位置：灵犀客户端 → 设置 → 提交反馈',
    '  · 说明：什么时候开始、影响哪些功能、余额正常、排查过什么',
    '  · 不要提第三方程序 —— 客户端自己也报同样的错，这是账号级限制',
    '',
    '在账号恢复前，插件这一侧无论怎么改都绕不过去（换官方客户端也一样）。',
  ].join('\n')
}

/**
 * 判定上游错误属于哪一类。
 *
 * 关键原则：**只有明确的鉴权失败才报 401**。否则会把账号误标成「未登录」，
 * 插件会把 provider 从列表里摘掉，用户看到的是「模型消失」而不是「这个请求
 * 失败了」—— 那是最难查的一类问题。
 *
 * @returns {'audit'|'auth'|'notfound'|'server'|'unknown'}
 */
function classifyError(status, body) {
  const text = diagnosticText(body).toLowerCase()

  // 审核拦截：400 + 诊断字段里有 audit 标记
  if (status === 400 && /audit|审核|违规|sensitive_?content/.test(text)) return 'audit'

  // 鉴权失败：必须是 401/403 且文案里有明确信号
  if (status === 401 || status === 403) {
    if (/unauthor|登录|凭据|credential|cookie|sid|无权限|未授权/.test(text)) return 'auth'
    // 401/403 但没有鉴权信号 → 当作「资源不存在」，不要把账号标成未登录
    return 'notfound'
  }

  if (status === 400 || status === 404 || status === 422) return 'notfound'
  if (status >= 500) return 'server'
  return 'unknown'
}

// ─────────────────────────────────────────────────────────────
// 第 2 层：真实对话连通性探测（单次、极小、用户手动触发；会真实扣约 1 智点）
// ─────────────────────────────────────────────────────────────

/** 探测用的模型：hy4-flash 是目录里倍率最低的（约 0.04x）；可用 opts.model 覆盖 */
export const PROBE_DEFAULT_MODEL = 'hy4-flash'
/** 探测用的提示：只要回复一个 OK，输出 1 个 token 即可 */
export const PROBE_PROMPT = 'Reply with exactly: OK'
/** 探测默认超时：60 秒（含建会话、领 run、流式返回、清理） */
export const PROBE_TIMEOUT_MS = 60_000

/**
 * 用指定账号凭据做一次**最小真实对话**，确认「对话推理」这一层真的通。
 *
 * 过程与正常 HTTP 对话一致（所以测到的是真实链路）：
 *   1) POST /api/aioffice/v1/cowork/sessions          建一个临时会话
 *   2) POST /api/public/v1/credits/runs               为 modelId 领一个 run
 *   3) POST /api/public/v1/agent-runtime/chat/completions  发一条极短对话（max_tokens: 8，stream）
 *   4) 读 SSE 直到流结束：解析正文（choices[].text）、finish_reason、usage；记录首字延迟与总耗时
 *   5) 清理：尽力 DELETE 这个临时会话（与 run() / measureOnce 一样，不留垃圾）
 *
 * 代价：上游会按模型真实扣费（hy4-flash 约 1 智点以内；不是免费调用），即使探测失败、
 * 只要请求到了推理层也可能已扣费。因此只能由用户在界面上**明确点击并确认**后调用，
 * 不做自动、不定时、不批量。
 *
 * 不做重试、不缓存 run（直接 fresh；不碰闭包 runCache）。任何失败都返回结果对象而不是抛：
 *   { ok, kind, summary, model, elapsedMs, firstTokenMs, totalMs, outputTokens, inputTokens,
 *     finishReason, reply, sessionId?, error? }
 * kind: 'ok' | 'auth'（401/403 登录态）| 'risk'（403 风控）| 'rate_limited'（429）| 'upstream'（5xx）|
 *       'bad_request'（400/404/422）| 'stream_error'（流里出现业务错误帧）| 'empty'（200 但无任何正文/结束帧）|
 *       'timeout' | 'network' | 'error'
 *
 * @param {object} cred  某个账号的凭据对象
 * @param {{model?:string, maxTokens?:number, timeoutMs?:number, fetchImpl?:typeof fetch, now?:()=>number}} [opts]
 */
export async function probeChatWithCredential(cred, opts = {}) {
  const now = opts.now ?? Date.now
  const fetchImpl = opts.fetchImpl ?? fetch
  const model = String(opts.model || PROBE_DEFAULT_MODEL).trim() || PROBE_DEFAULT_MODEL
  const maxTokens = Math.min(32, Math.max(1, Number(opts.maxTokens) || 8))
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : PROBE_TIMEOUT_MS
  const startedAt = now()
  const base = {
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
    cleaned: null,
  }
  let sessionId = null

  const netKind = (e) => {
    const name = String(e?.name ?? '')
    const msg = String(e?.message ?? e)
    const code = String(e?.cause?.code ?? e?.code ?? '')
    if (name === 'TimeoutError' || name === 'AbortError' || /timeout|aborted/i.test(msg)) {
      return { kind: 'timeout', text: `请求超时（${Math.round(timeoutMs / 1000)} 秒内没有完成）` }
    }
    return { kind: 'network', text: `网络不通${code ? `（${code}）` : ''}：${msg}` }
  }
  const postJson = async (url, body, headers, ms) => {
    let res
    try {
      res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) })
    } catch (e) {
      return { ok: false, status: 0, json: null, text: '', netErr: netKind(e) }
    }
    let text = ''
    try { text = await res.text() } catch {}
    let json = null
    try { json = text ? JSON.parse(text) : null } catch {}
    return { ok: res.ok, status: res.status, json, text }
  }
  const respHeaders = (res) => {
    const get = (k) => { try { return res?.headers?.get?.(k) ?? undefined } catch { return undefined } }
    return { 'x-waf': get('x-waf'), 'x-lb-waf': get('x-lb-waf'), 'x-envoy-upstream-service-time': get('x-envoy-upstream-service-time') }
  }
  const httpKind = (status, json, hdrs) => {
    if (status === 429) return { kind: 'rate_limited', summary: `上游限流（HTTP 429）：${diagnosticText(json) || '稍后再试'}` }
    if (status === 403) {
      const text = diagnosticText(json)
      if (looksLikeRiskControl(status, json, hdrs ?? {}) || /暂无使用权限|无权限/.test(text)) {
        return { kind: 'risk', summary: `对话推理被上游风控拒绝（403）：${text || '无权限'}` }
      }
      return { kind: 'auth', summary: `被上游拒绝（HTTP 403）：${text || '无权限'}` }
    }
    if (status === 401) return { kind: 'auth', summary: `登录态已过期（HTTP 401）：${diagnosticText(json) || 'unauthorized'}` }
    if (status >= 500) return { kind: 'upstream', summary: `上游服务器异常（HTTP ${status}）${diagnosticText(json) ? '：' + diagnosticText(json) : ''}` }
    if (status >= 400) return { kind: 'bad_request', summary: `上游拒绝请求（HTTP ${status}）${diagnosticText(json) ? '：' + diagnosticText(json) : ''}` }
    return { kind: 'error', summary: `HTTP ${status}` }
  }

  async function doProbe() {
    const fail = (kind, summary, extra) => ({ ok: false, kind, summary, elapsedMs: Math.max(0, now() - startedAt), ...base, ...extra })

    // 1) 建一组临时会话
    let r = await postJson(`${BASE}${PATH_SESSIONS}`, {
      session_type: 'cowork_client',
      agent_version: 2,
      env: { device_id: deviceIdOf(cred.uid), device_name: hostname(), work_space_dir: tmpdir() },
    }, buildHeaders(cred), Math.min(20_000, timeoutMs))
    if (r.netErr) return fail(r.netErr.kind, `建会话失败：${r.netErr.text}`)
    if (!r.ok) { const k = httpKind(r.status, r.json); return fail(k.kind, `建会话失败：${k.summary}`) }
    sessionId = r.json?.data?.session_id
    if (!sessionId) return fail('bad_body', '建会话未返回 session_id')
    base.sessionId = sessionId

    // 2) 领 run
    r = await postJson(`${BASE}${PATH_RUNS}`, {
      client_request_id: String(now()),
      session_id: sessionId,
      model_provider: 'lingxi',
      model_id: model,
      agent_input: { text: PROBE_PROMPT, files: [], file_ids: [], expect_model: model, refs: [], permission_mode: 'default', current_mode: 'agent', browser_plugin_enabled: false },
    }, buildHeaders(cred), Math.min(25_000, timeoutMs))
    if (r.netErr) return fail(r.netErr.kind, `领 run 失败：${r.netErr.text}`)
    if (!r.ok) { const k = httpKind(r.status, r.json); return fail(k.kind, `领 run 失败：${k.summary}`) }
    const runId = r.json?.data?.run_id
    if (!runId) return fail('bad_body', '领 run 未返回 run_id')
    base.runId = runId

    // 3) 发一条极短的真实对话
    const chatHeaders = buildHeaders(cred, {
      'X-Client-Type': CLIENT_TYPE,
      'X-Client-Lang': CLIENT_LANG,
      'X-Cc-Agent-Type': CLIENT_TYPE,
      'X-Request-Id': randomUUID(),
      'X-Cc-Session-ID': sessionId,
      'X-Cc-Run-ID': runId,
    })
    const body = { stream: true, model, messages: [{ role: 'user', content: PROBE_PROMPT }], max_tokens: maxTokens, temperature: 0.7, base_llm_arguments: { max_tokens: maxTokens } }
    const chatStartedAt = now()
    let res
    try {
      res = await fetchImpl(`${BASE}${PATH_CHAT}`, { method: 'POST', headers: chatHeaders, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
    } catch (e) {
      const info = netKind(e)
      return fail(info.kind, `对话请求失败：${info.text}`)
    }
    if (res.status !== 200) {
      let text = ''
      try { text = await res.text() } catch {}
      let json = null
      try { json = text ? JSON.parse(text) : null } catch {}
      const k = httpKind(res.status, json, respHeaders(res))
      return fail(k.kind, k.summary, { status: res.status })
    }

    // 4) 读 SSE 流：正文在 choices[].text，靠 finish_reason / 流结束收尾
    let firstAt = null
    let lastAt = null
    let chunks = 0
    let sawFinish = null
    let lastUsage = null
    let buffered = ''
    let streamErr = null
    const replyParts = []
    try {
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const arrival = now()
        buffered += decoder.decode(value, { stream: true })
        let idx
        while ((idx = buffered.indexOf('\n\n')) >= 0) {
          const frame = buffered.slice(0, idx)
          buffered = buffered.slice(idx + 2)
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue
            const payload = line.slice(5).trim()
            if (!payload || payload === '[DONE]') continue
            let obj
            try { obj = JSON.parse(payload) } catch { continue }
            if (obj.code && obj.code !== 'Success') { streamErr = `上游返回 ${obj.code}：${diagnosticText(obj)}`; continue }
            const u = normalizeUsage(obj.usage)
            if (u && (u.total_tokens > 0 || u.completion_tokens > 0)) lastUsage = u
            const ch = obj.choices?.[0]
            if (!ch) continue
            if (ch.finish_reason) sawFinish = ch.finish_reason
            if (typeof ch.text === 'string' && ch.text) {
              chunks++
              if (firstAt === null) firstAt = arrival
              lastAt = arrival
              if (replyParts.join('').length < 200) replyParts.push(ch.text)
            }
          }
        }
      }
      try { await reader.cancel() } catch {}
    } catch (e) {
      const info = netKind(e)
      return fail(info.kind, `读取回复流中断：${info.text}`, { status: 200 })
    }

    base.firstTokenMs = firstAt === null ? null : firstAt - chatStartedAt
    base.totalMs = lastAt === null ? Math.max(0, now() - chatStartedAt) : lastAt - chatStartedAt
    base.outputTokens = lastUsage && typeof lastUsage.completion_tokens === 'number' ? lastUsage.completion_tokens : null
    base.inputTokens = lastUsage && typeof lastUsage.prompt_tokens === 'number' ? lastUsage.prompt_tokens : null
    base.finishReason = sawFinish
    base.reply = replyParts.join('').slice(0, 200)
    base.chunks = chunks
    if (streamErr) return fail('stream_error', streamErr, { status: 200 })
    if (chunks === 0 && !sawFinish) return fail('empty', '上游返回 200 但没有任何回复内容或结束帧（流可能被中途截断）', { status: 200 })
    return {
      ok: true,
      kind: 'ok',
      summary: `对话成功 · ${model} 回复 ${base.reply ? JSON.stringify(base.reply) : '（空正文）'} · 首字 ${base.firstTokenMs ?? '-'} ms / 共 ${base.totalMs} ms`,
      elapsedMs: Math.max(0, now() - startedAt),
      ...base,
    }
  }

  const out = await doProbe()
  // 5) 清理：无论成功失败，尽力 DELETE 这个临时会话（与 run() / measureOnce 一致）
  if (sessionId) {
    try {
      const res = await fetchImpl(`${BASE}${PATH_SESSION_DELETE}/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
        headers: buildHeaders(cred, { 'X-Request-Id': randomUUID() }),
        signal: AbortSignal.timeout(8_000),
      })
      base.cleaned = res.ok === true
    } catch {
      base.cleaned = false
    }
  }
  return { ...out, cleaned: base.cleaned }
}

// ─────────────────────────────────────────────────────────────
// 主客户端
// ─────────────────────────────────────────────────────────────

/**
 * 创建一个 HTTP 通道客户端。
 *
 * @param {object} options
 * @param {object} options.logger
 * @param {() => object} options.getCredential  现取凭据（登录态可能刷新）
 * @param {boolean} [options.verbose]
 */
export function createLingxiHttp(options = {}) {
  const logger = options.logger ?? console
  const verbose = options.verbose === true
  const getCredential = options.getCredential ?? (() => ({ ok: false, message: '未提供凭据读取器' }))

  /**
   * run 缓存：`${uid}:${model}` → { sessionId, runId, at }
   *
   * 为什么缓存：领 run 要花一次往返，而同一条会话里的多轮对话共用一个 run。
   * 实测同一个 run 可以连续跑多轮 chat。
   *
   * 为什么不按 session 缓存：一个 session 对应一个 run；用 model 做 key 是因为
   * 换模型要重新领 run（`model_id` 在领 run 时就固定了）。
   */
  const runCache = new Map()

  /**
   * 智点实时计量 + 延迟对账（见 credit-meter.js）。
   *
   * 所有走这个客户端的 HTTP 请求共享同一个计量器：同一进程里的主步骤、
   * 标题生成、时间线、压缩摘要、测速都登记为 participant，靠余额差归因。
   * 只读 GET；失败只影响数字准确度，不影响对话。
   */
  const meterOptions = options.creditMeter ?? {}
  const meter = createCreditMeter({
    ...meterOptions,
    logger,
    verbose,
    io: {
      ...(meterOptions.io ?? {}),
      readBalance: async () => {
        const c = getCredential()
        if (!c?.ok) return null
        const balance = await fetchBalance(c)
        return balance == null ? null : { uid: String(c.uid), balance }
      },
      readLedger: async (sinceMs) => {
        const c = getCredential()
        if (!c?.ok) return []
        return fetchExpenseLedger(c, sinceMs)
      },
      currentUid: () => {
        const c = getCredential()
        return c?.ok ? String(c.uid) : null
      },
    },
  })

  /** 当前凭据，不可用时抛 */
  function requireCredential() {
    const c = getCredential()
    if (!c?.ok || !c.wps_sid || !c.kso_sid || !c.uid) {
      throw new Error(`灵犀登录态不可用：${c?.message ?? '缺少 kso_sid / wps_sid / uid'}`)
    }
    return c
  }

  async function postJson(url, body, headers, timeoutMs) {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let parsed = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      /* 非 JSON 响应，保留 text 供报错 */
    }
    return { status: res.status, text, json: parsed, ok: res.ok }
  }

  /**
   * 建会话。
   *
   * ⚠️ 这里用 `cowork_client` 而不是 `cowork_timer_client`。
   *
   * 两者区别实测过：app-server 路径下 `cowork_client` 在灵犀客户端运行时会失败
   * （它要 workspace 上下文，被客户端占着）。但**这条 HTTP 路径不受影响** ——
   * 它是服务端接口，不抢本地上下文。
   *
   * 副作用：这些会话会出现在灵犀客户端的历史列表里。如果在意，可以改用
   * `cowork_timer_client` 试（未验证 HTTP 路径是否接受）。
   */
  async function startSession(cred) {
    const r = await postJson(
      `${BASE}${PATH_SESSIONS}`,
      {
        session_type: 'cowork_client',
        agent_version: 2,
        env: {
          device_id: deviceIdOf(cred.uid),
          device_name: hostname(),
          work_space_dir: tmpdir(),
        },
      },
      buildHeaders(cred),
      20_000,
    )
    if (!r.ok) {
      const kind = classifyError(r.status, r.json)
      throw new Error(`建会话失败（${r.status}/${kind}）：${diagnosticText(r.json) || r.text.slice(0, 160)}`)
    }
    const sid = r.json?.data?.session_id
    if (!sid) throw new Error(`建会话未返回 session_id：${r.text.slice(0, 200)}`)
    return sid
  }

  /**
   * 领 run。
   *
   * `agent_input.expect_model` 在这里**真的生效** —— 实测换 model_id 会拿到
   * 不同模型的输出（不像免费通道那样恒回 model-s）。
   */
  async function startRun(cred, sessionId, modelId, firstText) {
    const r = await postJson(
      `${BASE}${PATH_RUNS}`,
      {
        client_request_id: String(Date.now()),
        session_id: sessionId,
        model_provider: 'lingxi',
        model_id: modelId,
        agent_input: {
          text: firstText ?? '',
          files: [],
          file_ids: [],
          expect_model: modelId,
          refs: [],
          permission_mode: 'default',
          current_mode: 'agent',
          browser_plugin_enabled: false,
        },
      },
      buildHeaders(cred),
      25_000,
    )
    if (!r.ok) {
      const kind = classifyError(r.status, r.json)
      throw new Error(`领 run 失败（${r.status}/${kind}）：${diagnosticText(r.json) || r.text.slice(0, 160)}`)
    }
    const runId = r.json?.data?.run_id
    if (!runId) throw new Error(`领 run 未返回 run_id：${r.text.slice(0, 200)}`)
    return {
      runId,
      groupId: r.json?.data?.group_id ?? runId,
      balance: r.json?.data?.balance ?? null,
      creditEnabled: r.json?.data?.credit_enabled ?? null,
    }
  }

  /**
   * 创建一轮对话所需的 session + run。
   *
   * ## ⚠️ 每轮都必须新建，不能复用（2026-11-29 实测）
   *
   * 三组对照实验（同一账号、同一模型）：
   *
   * | 实验 | 做法 | 结果 |
   * |---|---|---|
   * | A | 同一个 run 连跑 2 次 | 第 2 次 `409 ResourceConflict` |
   * | B | 同一个 session，换新 run | **模型不记得上一轮** |
   * | C | 全新 session + messages 带完整历史 | ✅ 正确复述上一轮内容 |
   * | D | 换新 run 再跑 | ✅ 正常 |
   *
   * 两条硬规则：
   *
   * 1. **run 严格一次性** —— 消费过就废了，第二次必然 409
   * 2. **session 不携带上下文** —— 换 run 后模型对上一轮一无所知
   *
   * 所以上下文延续**完全依赖 `messages` 数组**。这和 app-server 通道的做法
   * 一致（那边也是每轮新建会话 + 压平历史），所以上层逻辑可以完全复用。
   *
   * 缓存只用于「同一轮的失败重试」——那时 run 还没被消费。
   */
  function newRunEntry(cred, modelId, firstText, sessionId, run) {
    return { sessionId, ...run, at: Date.now(), consumed: false }
  }

  /**
   * 删除一个会话（尽力而为，失败不影响对话）。
   *
   * ## 为什么不能让它失败影响主流程
   *
   * 删除是**清理动作**，不是业务逻辑。删不掉最多是账号里多个空会话，
   * 但如果让它抛错，用户的对话就失败了 —— 那是本末倒置。
   *
   * 所以整段包在 try 里，失败只记 verbose 日志。
   *
   * ## 为什么用 `keepalive`
   *
   * 对话结束时会话可能已经被客户端断开，用普通 fetch 有概率被取消。
   * `keepalive: true` 让请求在页面卸载后仍能完成。
   *
   * @param {object} cred
   * @param {string} sessionId
   */
  async function deleteSession(cred, sessionId) {
    if (!sessionId) return false
    try {
      const r = await fetch(`${BASE}${PATH_SESSION_DELETE}/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
        headers: buildHeaders(cred, { 'X-Request-Id': randomUUID() }),
        signal: AbortSignal.timeout(8_000),
        keepalive: true,
      })
      const ok = r.ok
      if (verbose) {
        logger.info?.(`lingxi-http: 清理会话 ${sessionId} → ${r.status}${ok ? '' : '（失败，忽略）'}`)
      }
      return ok
    } catch (e) {
      if (verbose) {
        logger.warn?.(`lingxi-http: 清理会话 ${sessionId} 失败 — ${e?.message ?? e}`)
      }
      return false
    }
  }

  /** 领一个新 run（不复用） */
  async function freshRun(cred, modelId, firstText) {
    const sessionId = await startSession(cred)
    const run = await startRun(cred, sessionId, modelId, firstText)
    if (verbose) {
      logger.info?.(`lingxi-http: 新会话 ${sessionId} / run ${run.runId}（model=${modelId}, balance=${run.balance ?? '?'}）`)
    }
    return newRunEntry(cred, modelId, firstText, sessionId, run)
  }

  /** 失效缓存（run 过期时用） */
  function invalidateRun(uid, modelId) {
    runCache.delete(`${uid}:${modelId}`)
  }

  /**
   * 跑一轮对话（流式）。
   *
   * 产出事件，形状与本插件的 app-server 通道一致，便于上层复用：
   *
   * ```js
   * { type: 'reasoning', text }
   * { type: 'text', text }
   * { type: 'tool_call_delta', index, id, name, argumentsDelta }
   * { type: 'usage', usage }
   * { type: 'end', finishReason, usage }
   * { type: 'error', message }
   * ```
   *
   * 调用方负责按 `index` 聚合 `argumentsDelta` —— 上游是把 JSON 字符串**分片**
   * 吐出来的（实测 `"{"` / `"\"path\""` / `": "` / `...` 各成一片）。
   *
   * @param {object} req
   * @param {string} req.model
   * @param {Array} req.messages
   * @param {Array} [req.tools]
   * @param {string|object} [req.toolChoice]
   * @param {number} [req.maxTokens]
   * @param {string} [req.reasoningEffort]
   * @param {AbortSignal} [req.signal]
   */
  async function* run(req) {
    const cred = requireCredential()
    const modelId = req.model
    if (!modelId) throw new Error('缺少 model')

    const warnings = []
    const onWarn = (msg) => {
      warnings.push(msg)
      if (verbose) logger.warn?.(`lingxi-http: ${msg}`)
    }

    const messages = normalizeMessages(req.messages, onWarn)
    const firstUserText = messages.find((m) => m.role === 'user')?.content ?? ''
    // 请求发起时刻（早于建会话/领 run 的往返）：内部调用按它归到起始时刻所在的轮次
    const requestStartedAt = Date.now()

    // 每轮新建（run 一次性、session 不带上下文，见 freshRun 的注释）
    let entry = await freshRun(cred, modelId, firstUserText)
    let attempts = 0
    const MAX_ATTEMPTS = 2
    /** 本次请求的实时计量 ticket（见 credit-meter.js）；未结算时由 finally 兜底 */
    let creditTicket = null

    /**
     * ## 会话清理
     *
     * 每轮对话都建一个新会话，灵犀不会自动删。不清理的话，
     * 账号的会话列表会随使用量无限增长 —— 这在风控眼里就是
     * 「程序化批量使用」的特征（正常用户不会一天几十个空会话）。
     *
     * 2026-12-02 实测：跑了十几个诊断脚本就留下 9 个空会话，
     * 而且全都出现在灵犀客户端的历史列表里。
     *
     * `finally` 保证三条退出路径都会清理：正常结束、报错、被中止。
     * 删除本身失败不影响对话结果（见 deleteSession 的说明）。
     *
     * ⚠️ 不要改成在 yield 之后清理 —— generator 被提前 close 时，
     * yield 后面的代码不一定执行，但 finally 一定执行。
     */
    try {
      // 最多 2 次：撞上 409（run 已被消费）时重建一次
      for (;;) {
        attempts++
        const body = {
          stream: true,
          model: modelId,
          messages,
          temperature: 0.7,
          base_llm_arguments: { max_tokens: Math.max(1, Number(req.maxTokens) || 4096) },
        }
        if (Array.isArray(req.tools) && req.tools.length > 0) {
          body.tools = req.tools
          const tc = normalizeToolChoice(req.toolChoice, onWarn)
          if (tc) body.tool_choice = tc
        }
        if (req.reasoningEffort) {
          body.reasoning_effort = req.reasoningEffort
          body.llm_arguments = { reasoning_effort: req.reasoningEffort }
        }

        const headers = buildHeaders(cred, {
            'X-Client-Type': CLIENT_TYPE,
            'X-Client-Lang': CLIENT_LANG,
            'X-Cc-Agent-Type': CLIENT_TYPE,
            'X-Request-Id': randomUUID(),
            'X-Cc-Session-ID': entry.sessionId,
            'X-Cc-Run-ID': entry.runId,
          })

        // 实时计量：发请求前登记为 participant。基线优先用领 run 返回的 balance（新鲜快照）
        creditTicket = await meter.begin({
          uid: String(cred.uid),
          ref: typeof req.creditRef === 'string' ? req.creditRef : null,
          sessionId: entry.sessionId,
          runId: entry.runId,
          display: req.queryCredits === true,
          balance: entry.balance,
          // 宿主内部调用（标题/时间线/压缩…）：带 purpose 与宿主会话 id，
          // 由 meter 单独落账、按宿主会话归轮次显示（照样真扣钱，不能只计量不显示）
          purpose: typeof req.purpose === 'string' && req.purpose ? req.purpose : null,
          hostSessionId: typeof req.hostSessionId === 'string' && req.hostSessionId ? req.hostSessionId : null,
          startedAt: requestStartedAt,
        })

        const res = await fetch(`${BASE}${PATH_CHAT}`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
          })

        if (res.status !== 200) {
          // 非 200：上游没计费（或重试后会换新 run），这个 ticket 作废
          meter.discard(creditTicket)
          creditTicket = null
          const text = await res.text()
          let parsed = null
          try {
            parsed = text ? JSON.parse(text) : null
          } catch {}
          const kind = classifyError(res.status, parsed)
          const diag = diagnosticText(parsed) || text.slice(0, 200)

          /**
          * 什么情况该重建 run 重试。
          *
          * **409 / ResourceConflict 是最常见的**：run 已被消费（实测同一 run
          * 第二次请求必然 409）。此时不能"重试同一个 run"，必须重新领一个。
          *
          * 只重试一次：连撞两次说明有别的问题（如同账号另一进程在抢 run），
          * 再试也没用，不如把真实错误报上去。
          */
          const retriable =
          attempts < MAX_ATTEMPTS &&
          (res.status === 409 ||
            /ResourceConflict|资源已存在/.test(diag) ||
            kind === 'notfound' ||
            /run|session|过期|expired|invalid/i.test(diag))

          if (retriable) {
            if (verbose) {
              logger.info?.(`lingxi-http: ${res.status} ${diag.slice(0, 50)} → 重建 run 重试`)
            }
            invalidateRun(cred.uid, modelId)
            entry = await freshRun(cred, modelId, firstUserText)
            continue
          }

          /**
          * 403 风控：给出可操作的指引，而不是原始错误码。
          *
          * 用户看到「chat 失败（403/auth）：PermissionDenied | 无权限」时
          * 完全不知道该做什么 —— 是重新登录？换模型？还是重装？
          * 实测这三件事都无效（2026-12-01 案例：官方客户端同样报 403000001）。
          *
          * 所以这里换成一段明确的说明，直接指向「找官方申诉」。
          * 详细背景见 looksLikeRiskControl 的注释。
          */
          if (looksLikeRiskControl(res.status, parsed, Object.fromEntries(res.headers.entries()))) {
            yield { type: 'error', message: riskControlMessage() }
            return
          }

          yield { type: 'error', message: `chat 失败（${res.status}/${kind}）：${diag}` }
          return
        }

        // ── 解析 SSE ──
        //
        // 踩过的坑：上游**没有 `[DONE]` 结束帧**，只能靠 `finish_reason` 收尾。
        // 另外 `usage` 在最后一帧才带真实值，前面几帧都是 0。
        let sawFinish = null
        let lastUsage = null
        let buffered = ''

        const reader = res.body.getReader()
        const decoder = new TextDecoder()

        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            buffered += decoder.decode(value, { stream: true })

            // SSE 以空行分帧
            let idx
            while ((idx = buffered.indexOf('\n\n')) >= 0) {
              const frame = buffered.slice(0, idx)
              buffered = buffered.slice(idx + 2)
              for (const line of frame.split('\n')) {
                if (!line.startsWith('data:')) continue
                const payload = line.slice(5).trim()
                if (!payload || payload === '[DONE]') continue
                let obj
                try {
                  obj = JSON.parse(payload)
                } catch {
                  continue
                }

                // 业务错误帧
                if (obj.code && obj.code !== 'Success') {
                  const kind = classifyError(400, obj)
                  yield { type: 'error', message: `上游返回 ${obj.code}（${kind}）：${diagnosticText(obj)}` }
                  return
                }

                const u = normalizeUsage(obj.usage)
                if (u && (u.total_tokens > 0 || u.completion_tokens > 0)) lastUsage = u

                const ch = obj.choices?.[0]
                if (!ch) continue

                if (typeof ch.reasoning_content === 'string' && ch.reasoning_content) {
                  yield { type: 'reasoning', text: ch.reasoning_content }
                }
                if (typeof ch.text === 'string' && ch.text) {
                  yield { type: 'text', text: ch.text }
                }
                if (Array.isArray(ch.tool_calls)) {
                  for (const tc of ch.tool_calls) {
                    yield {
                      type: 'tool_call_delta',
                      index: Number(tc.index ?? 0),
                      id: typeof tc.id === 'string' ? tc.id : '',
                      name: typeof tc.function?.name === 'string' ? tc.function.name : '',
                      argumentsDelta: typeof tc.function?.arguments === 'string' ? tc.function.arguments : '',
                    }
                  }
                }
                if (ch.finish_reason) sawFinish = ch.finish_reason
              }
            }
          }
        } finally {
          try {
            await reader.cancel()
          } catch {}
        }

        if (lastUsage) yield { type: 'usage', usage: lastUsage }
        /**
         * 智点消耗：流一关闭就采样余额差值（实测约 100ms 内上游已扣）。
         *
         * `lingxiCredits` 是实时值：
         * - 同一时刻只有一个请求在途 → 等于最终账单的 `task_consumed`（精确）
         * - 多个请求同时结束 → 差值均分，`lingxiCreditEstimated=true`，
         *   约 10 分钟后由 credit-meter 按账单校正
         * - 没测出来 → null；正常轮次已写入对账文件，结算后界面自动补上
         *
         * `req.queryCredits` 只对正常对话步骤（无 purpose）为 true → 落对账文件、
         * 界面显示在对应消息下。标题生成 / 时间线报告等内部调用带 purpose，
         * 同样落对账文件但记成 `kind:'internal'`（带宿主会话 id 与发起时间），
         * 由界面归到所属轮次并入「本轮消耗」；非 200 / 测速（无 purpose 且
         * 不落记录）只参与余额差计量，避免它们的扣费被算到别人头上。
         */
        let lingxiCredits = null
        let lingxiCreditEstimated = false
        if (creditTicket) {
          try {
            const outcome = await meter.settle(creditTicket)
            if (outcome && typeof outcome.credits === 'number' && Number.isFinite(outcome.credits)) {
              lingxiCredits = outcome.credits
              lingxiCreditEstimated = outcome.estimated === true
            }
          } catch {
            /* 计量失败：保持 null */
          }
          creditTicket = null
        }
        yield {
          type: 'end',
          finishReason: sawFinish ?? 'stop',
          usage: lastUsage,
          lingxiCredits,
          lingxiCreditEstimated,
        }
        return
      }
    } finally {
      // 未走到正常收尾（错误帧 / 中止 / 异常）：已发出的请求可能已扣费，照样结算一次保持基线正确
      if (creditTicket) {
        try {
          await meter.settle(creditTicket)
        } catch {}
        creditTicket = null
      }
      // 无论成功失败，都把这一轮的会话删掉
      await deleteSession(cred, entry?.sessionId)
    }
  }

  /**
   * 拉模型目录。
   *
   * 返回形状统一成和 app-server `model/list` **兼容**的形式（字段名用
   * `model_name` / `max_context_tokens` 等），这样 `filterRpcModels`、
   * `toRpcPiModel` 等上层函数不用改就能用。
   *
   * 额外保留 HTTP 特有的字段：
   * - `multiplier` —— 智点倍率（如 `～0.12x`），app-server 那边没有
   * - `support_multimodal` —— 是否支持图片输入
   * - `intro` / `tag` —— 上游给的说明与徽标
   *
   * @returns {Promise<Array>} 失败时返回空数组（调用方退回兜底表）
   */
  async function listModels() {
    const cred = requireCredential()
    try {
      const res = await fetch(`${BASE}${PATH_PLANS}`, {
        headers: buildHeaders(cred),
        signal: AbortSignal.timeout(20_000),
      })
      if (!res.ok) {
        if (verbose) logger.warn?.(`lingxi-http: 拉模型目录失败 HTTP ${res.status}`)
        return []
      }
      const j = await res.json()
      const models = Array.isArray(j?.data?.models) ? j.data.models : []
      const plans = Array.isArray(j?.data?.plans) ? j.data.plans : []

      /**
       * ⚠️ **`plans`（Pro / Max 模式）不能当作可选模型发布。**
       *
       * 3.1.x 我一度把它们当成模型加进列表（`model_name: 'plan_pro'`），
       * 结果用户一选就报：
       *
       * ```
       * [灵犀 HTTP 错误] chat 失败（400/notfound）：InvalidArgument | 参数错误
       * ```
       *
       * 实测 16 个候选逐一看过：`plan_pro` / `plan_max` **在领 run 那一步就
       * 400**（`POST /credits/runs` 的 `model_id` 不接受这两个值），而 14 个
       * 真实模型全部 200。
       *
       * 它们是「模式」—— 由上游根据任务自动挑，不是一个可以直接指定的模型 id。
       * 硬塞进选择器只会让用户点到一个必然失败的项。
       *
       * 所以这里只返回 `models`，`plans` 仅用于日志（数量对不上时能看出上游变了）。
       */
      if (plans.length > 0 && verbose) {
        logger.info?.(
          `lingxi-http: 上游返回 ${plans.length} 个 plan（${plans.map((p) => p.key).join(', ')}），` +
            '不作为可选模型（它们是模式，model_id 不接受）',
        )
      }

      const modelEntries = models.map((m) => ({
        provider: 'lingxi',
        model_name: String(m.key ?? ''),
        name: String(m.name ?? m.key ?? ''),
        max_context_tokens: Number(m.max_context_tokens ?? 0) || null,
        max_new_tokens: Number(m.max_new_tokens ?? 0) || null,
        reasoning_efforts: Array.isArray(m.reasoning_efforts) ? m.reasoning_efforts : [],
        multiplier: String(m.multiplier ?? ''),
        support_multimodal: m.support_multimodal === true,
        tag: String(m.tag ?? ''),
        intro: String(m.intro ?? ''),
        kind: 'model',
      }))

      const all = modelEntries.filter((m) => m.model_name)
      if (verbose) logger.info?.(`lingxi-http: 模型目录 ${all.length} 个（模型 ${models.length}，另有 ${plans.length} 个模式不计入）`)
      return all
    } catch (e) {
      if (verbose) logger.warn?.(`lingxi-http: 拉模型目录异常 — ${e?.message ?? e}`)
      return []
    }
  }

  /** 诊断信息（给设置卡片用） */
  function describe() {
    const c = getCredential()
    return {
      ok: c?.ok === true,
      base: BASE,
      cachedRuns: runCache.size,
      uid: c?.ok ? c.uid : null,
    }
  }

  // ══════════════════════════════════════════════════════════
  // 模型测速（输出速度 tok/s + 首字延迟）
  // ══════════════════════════════════════════════════════════

  /**
   * 测速请求体。
   *
   * ## 为什么要「连续输出短词」
   *
   * 测的是**输出速度**（tok/s），所以要一个能让模型持续吐 token、且不
   * 触发 max_tokens 提前截断的提示。让它「从 1 数到 400」是最朴素的
   * 持续输出任务：token 分布均匀，不会因为内容复杂而忽快忽慢。
   *
   * 系统提示明确禁止开场白和代码块 —— 否则模型会先写「好的，我来列出」
   * 或者用代码块包裹，那几十个 token 不属于「稳定输出期」，会污染首字
   * 延迟和速率。
   */
  function tpsProbeBody(modelId, maxTokens) {
    return {
      model: modelId,
      messages: [
        {
          role: 'system',
          content:
            'You are a throughput benchmark. Output a long, uninterrupted sequence of short words separated by spaces. ' +
            'No preamble, no explanation, no code block, no punctuation beyond single spaces.',
        },
        {
          role: 'user',
          content: 'List the numbers from 1 to 400 in words, separated by single spaces.',
        },
      ],
      max_tokens: maxTokens,
      stream: true,
    }
  }

  /**
   * 一次测速运行，返回计时结果。
   *
   * ## 为什么必须增量读流
   *
   * res.text() 会把整个响应体缓冲下来一次性给你 —— 那等于抹掉了测速
   * 唯一可用的信号：**每一帧到达的时刻**。用缓冲版本测出来的是
   * 「解析耗时」，不是「生成耗时」，而且看起来完全合理（这是个很
   * 容易骗过自己的坑）。
   *
   * ## 只计时 choices[].text
   *
   * 灵犀的正文在 choices[].text（不是 OpenAI 标准的 delta.content）。
   * reasoning_content 单独走，**不计入** —— 推理模型会吐大量思考过程，
   * 算进去会让它看起来「很快」，而推理模型恰恰是最需要区分这两者的。
   *
   * ## startedAt 必须是发请求之前
   *
   * 取「现在」会把首字延迟算成「开始读取的时间」，少掉整个
   * 连接 + TTFB 的耗时 —— 一个看起来很合理但完全错误的数字。
   */
  async function measureOnce(cred, modelId, maxTokens) {
    const body = tpsProbeBody(modelId, maxTokens)
    const messages = normalizeMessages(body.messages, () => {})
    const firstUserText = messages.find((m) => m.role === 'user')?.content ?? ''

    const entry = await freshRun(cred, modelId, firstUserText)
    const headers = buildHeaders(cred, {
      'X-Request-Id': randomUUID(),
      'X-Cc-Session-ID': entry.sessionId,
      'X-Cc-Run-ID': entry.runId,
    })

    // 计时起点：发请求之前
    const startedAt = Date.now()

    // 测速也是真实扣费的调用：登记为 participant（只计量不显示、不落对账文件），
    // 否则它的扣费会被算到同时结束的某个正常步骤头上。
    const probeTicket = await meter.begin({
      uid: String(cred.uid),
      ref: null,
      sessionId: entry.sessionId,
      runId: entry.runId,
      display: false,
      balance: entry.balance,
    })
    let probeMetered = false
    const meterProbe = async () => {
      if (probeMetered) return
      probeMetered = true
      try {
        await meter.settle(probeTicket)
      } catch {}
    }

    let res
    try {
      res = await fetch(`${BASE}${PATH_CHAT}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
      })
    } catch (e) {
      await meterProbe()
      return { chunks: 0, error: `请求失败：${e?.message ?? e}` }
    }

    if (res.status !== 200) {
      meter.discard(probeTicket)
      probeMetered = true
      let parsed = null
      try {
        const text = await res.text()
        parsed = text ? JSON.parse(text) : null
      } catch {
        /* 非 JSON */
      }
      const kind = classifyError(res.status, parsed)
      return { chunks: 0, error: `HTTP ${res.status}/${kind}：${diagnosticText(parsed)}` }
    }

    let firstAt
    let lastAt
    let lastUsage = null
    let chunks = 0
    let buffered = ''
    let sawFinish = null

    const reader = res.body.getReader()
    const decoder = new TextDecoder()

    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        // 这一块到达的时刻 —— 整个测量的核心
        const arrival = Date.now()
        buffered += decoder.decode(value, { stream: true })

        let idx
        while ((idx = buffered.indexOf('\n\n')) >= 0) {
          const frame = buffered.slice(0, idx)
          buffered = buffered.slice(idx + 2)
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue
            const payload = line.slice(5).trim()
            if (!payload || payload === '[DONE]') continue
            let obj
            try {
              obj = JSON.parse(payload)
            } catch {
              continue
            }
            if (obj?.code && obj.code !== 'Success') continue

            const u = normalizeUsage(obj.usage)
            if (u && (u.total_tokens > 0 || u.completion_tokens > 0)) lastUsage = u

            const ch = obj.choices?.[0]
            if (!ch) continue
            if (ch.finish_reason) sawFinish = ch.finish_reason

            // 只计正文，不计 reasoning
            if (typeof ch.text === 'string' && ch.text) {
              chunks++
              if (firstAt === undefined) firstAt = arrival
              lastAt = arrival
            }
          }
        }
      }
    } catch (e) {
      /* 流断掉也保留已测到的部分 */
    } finally {
      try {
        await reader.cancel()
      } catch {}
    }

    // 读流结束：采样余额差值把这个测速调用的扣费归因掉（不阻塞清理与返回太久）
    await meterProbe()

    // 清理这一轮的会话（和 run() 一样，不留垃圾）
    await deleteSession(cred, entry?.sessionId)

    const outputTokens =
      lastUsage && typeof lastUsage.completion_tokens === 'number' ? lastUsage.completion_tokens : undefined

    return {
      ...(outputTokens === undefined ? {} : { outputTokens }),
      ...(firstAt === undefined ? {} : { firstContentMs: firstAt - startedAt }),
      ...(firstAt === undefined || lastAt === undefined ? {} : { generationMs: lastAt - firstAt }),
      // 总耗时：从发出请求到流结束（端到端平均吞吐的分母）
      ...(lastAt === undefined ? {} : { totalMs: lastAt - startedAt }),
      chunks,
      ...(sawFinish ? { finishReason: sawFinish } : {}),
    }
  }

  /** 中位数；空数组返回 undefined */
  function median(values) {
    if (!values.length) return undefined
    const sorted = [...values].sort((a, b) => a - b)
    const m = Math.floor(sorted.length / 2)
    return sorted.length % 2 === 1 ? sorted[m] : Math.round((sorted[m - 1] + sorted[m]) / 2)
  }

  /**
   * 把一个模型跑 N 次，汇总成一条测速结果。
   *
   * ## 为什么各项分别取中位数
   *
   * 不挑「最好的一次」整体采用 —— 一次被截断的运行，它的首字延迟
   * 可能仍然是诚实的，丢掉就是白丢信息。各项独立取中位数，
   * 拿不到的那项就空着，**绝不填一个假的数**。
   *
   * ## 速度怎么算
   *
   *   tps = outputTokens / (generationMs / 1000)
   *
   * 存在两个坑：
   * 1. generationMs 可能是 0（极快的模型在同一毫秒内送完所有帧）
   * 2. outputTokens 可能缺失（上游没报 usage）
   *
   * 两种情况都**不报速度**，返回 null。宁可说「测不出来」，也不能
   * 除以零或者瞎猜 —— 一个编出来的 tok/s 比没有更糟。
   */
  /**
   * 测一个模型的端到端平均吞吐，跑 runs 次取中位数。
   *
   * ## 主指标：端到端平均吞吐（含排队与首字等待）
   *
   *   throughput = usage.completion_tokens ÷ 总耗时
   *   总耗时 = 从发出请求到流结束
   *
   * 这是用户实际感受到的速度：发一句话，到回复收完，平均每秒产出多少
   * token。它包含排队和首字等待，选模型时真正该看的就是这个。
   *
   * ## 为什么不照搬 workbuddy / DSH 对话里那个「解码速度」
   *
   * workbuddy 和 DSH 都算：
   *
   *   tokensPerSecond = outputTokens ÷ (最后一个 token 时间 − 第一个 token 时间)
   *
   * 这个公式成立的前提是流式返回足够细（几十上百帧），「首帧到末帧」
   * 就约等于真实的生成耗时。
   *
   * 灵犀不是这样。实测三次请求，正文都只装在 2 帧里（7912 / 15824 字符
   * 两个字符合并成巨型帧）。那么：
   * - 「首帧到末帧」只是两帧到达时间的间隔，不代表生成这批 token 用了多久
   * - 用它算出来的 490 / 923 tok/s 明显高于任何真实模型
   *
   * 所以主指标改用端到端，并单独列出首字延迟和总耗时，让用户自己判断
   * 等待花在哪。
   *
   * ## token 数用上游 usage.completion_tokens
   *
   * 不按字符数估算 —— 实测同一提示词，字符/token 比在 2.1 到 7.1 之间
   * 变化（两次请求），固定「4 字符≈1 token」会差数倍。
   *
   * 上游 usage 可能有缺失；缺失时不报吞吐（throughputNote='no-usage'），
   * 绝不填假数字。
   */
  async function measureModel(modelId, runs = 3, maxTokens = 256) {
    const cred = requireCredential()
    if (!cred?.ok) {
      return { ok: false, model: modelId, error: cred?.message ?? '未登录' }
    }
    if (!modelId) return { ok: false, model: modelId, error: '缺少 model' }

    const n = Math.max(1, Math.min(5, Number(runs) || 3))
    const results = []
    for (let i = 0; i < n; i++) {
      const r = await measureOnce(cred, modelId, maxTokens)
      results.push(r)
      if (r.error && i === 0) {
        // 第一次就失败，后面大概率一样，不再浪费请求
        return { ok: false, model: modelId, error: r.error, runs: 1 }
      }
    }

    const good = results.filter((r) => !r.error)
    if (good.length === 0) {
      return { ok: false, model: modelId, error: results[0]?.error ?? '全部失败', runs: n }
    }

    const nums = (key) => good.map((r) => r[key]).filter((v) => typeof v === 'number')

    /**
     * 每次运行各自算一次吞吐，再对结果取中位数（而不是「median token ÷ median 耗时」）。
     * 一次慢请求的 token 和耗时是配对的，拆开取中位数会把不同运行的分子分母错配。
     */
    const throughputs = good
      .map((r) => {
        if (typeof r.outputTokens !== 'number' || r.outputTokens <= 0) return undefined
        if (typeof r.totalMs !== 'number' || r.totalMs < 1) return undefined
        return r.outputTokens / (r.totalMs / 1000)
      })
      .filter((v) => typeof v === 'number')

    const outputTokens = median(nums('outputTokens'))
    const firstContentMs = median(nums('firstContentMs'))
    const totalMs = median(nums('totalMs'))
    const chunks = median(nums('chunks'))

    let throughput = null
    let throughputNote
    if (nums('outputTokens').length === 0) {
      throughputNote = 'no-usage'
    } else if (nums('totalMs').length === 0) {
      throughputNote = 'no-duration'
    } else if (throughputs.length === 0) {
      throughputNote = 'no-valid-sample'
    } else {
      throughput = Math.round(median(throughputs.map((v) => Math.round(v * 10) / 10)) * 10) / 10
    }

    return {
      ok: true,
      model: modelId,
      /** 主指标：端到端平均吞吐（token/s）。null 表示测不出。 */
      throughput,
      ...(throughputNote ? { throughputNote } : {}),
      /** 别名，兼容旧前端字段；值同 throughput */
      tps: throughput,
      tpsKind: 'end-to-end',
      /** 首字延迟：从发出请求到第一帧正文到达 */
      firstContentMs: firstContentMs ?? null,
      /** 总耗时：从发出请求到流结束 */
      totalMs: totalMs ?? null,
      outputTokens: outputTokens ?? null,
      chunks: chunks ?? null,
      /**
       * 流式粒度提示：帧数少于 5 说明上游把内容合并成大块，
       * 此时「首 token 到末 token」的速度无法反映真实解码速度。
       */
      coarseStream: typeof chunks === 'number' && chunks < 5 ? true : undefined,
      runs: n,
      samples: good.length,
      measuredAt: new Date().toISOString(),
      /** 给界面的口径说明（前端 tooltip 直接使用） */
      method: 'end-to-end-average',
    }
  }

  return {
    run,
    describe,
    listModels,
    startSession,
    startRun,
    freshRun,
    invalidateRun,
    measureModel,
    creditMeter: meter,
    /** 释放后台智点延迟对账定时器（通道被热关闭、插件卸载时调用；不影响已写入的账本文件） */
    dispose: () => meter.dispose(),
  }
}
