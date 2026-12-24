/**
 * DSML 兜底解析（流式安全）。
 *
 * ## 背景
 *
 * DeepSeek 系模型训练里带了一套「把工具调用写成文本」的 DSML 协议：
 *
 * ```
 * <｜DSML｜tool_calls>
 *   <｜DSML｜invoke name="run_code">
 *     <｜DSML｜parameter name="code" string="true">...</｜DSML｜parameter>
 *   </｜DSML｜invoke>
 * </｜DSML｜tool_calls>
 * ```
 *
 * 正常时模型走 OpenAI 原生 `tool_calls` 字段；但实测（2026-12-22，会话
 * session-de9d33ae… turn 37）`lingxi-http` 通道的 `deepseek-v4.1-flash-1214`
 * 有一次把工具调用**整段写进了正文**（还是双全角竖线 + 少了 `tool_` 的
 * `<｜｜DSML｜｜ calls>` 变体）。DSH 只认原生 `tool_calls`，于是那段标记被
 * 当普通文字渲染出来，工具没有执行。
 *
 * 这里做一个**仅限 lingxi-http 出站方向**的兜底：正文里出现完整的 DSML
 * 工具调用块 → 还原成原生 tool_calls；其余内容原样发出。
 *
 * ## 触发条件（全部满足才介入，尽量不误伤）
 *
 * 1. 本次请求带了 tools（纯对话不参与）
 * 2. 模型没有产出原生 `tool_calls`（有原生时优先原生）
 * 3. 正文里出现了**完整闭合**的 DSML 调用块（开闭标签都在）
 * 4. 工具名在本次实际传给上游的 tools 列表里
 * 5. 解析出的参数是合法 JSON 对象
 * 6. 标记节点不在 Markdown 代码围栏（```）里面
 *
 * 任何一条不满足：这段文字原样当正文输出，行为和没加兜底完全一致。
 *
 * ## 流式处理
 *
 * 真实样本里 DSML 块是跨 20 个 delta 到达的，所以不能「收到就发」：
 * `push(text)` 持有可能是标记开头的片段（`<`、`<｜`、`<｜DSM` …），确认是
 * 标记就攒到闭标签再一次性处理，确认不是就照常放出。只对 DSML 前缀缓冲，
 * 普通文本（含 `<div>` 这类 HTML）不会受影响。
 *
 * @module dsml-fallback
 */

// ─────────────────────────────────────────────────────────────
// 标记的正则片段
// ─────────────────────────────────────────────────────────────

/** 竖线：全角 ｜ 或 ASCII |（1~2 根都认，真实样本是双全角） */
const BAR = '[｜|]{1,2}'

/** 起始标记：`<｜DSML｜`、`<｜｜DSML｜｜`、`</｜DSML｜` …（只匹配标记前缀，标签名在后面判断） */
const START_RE = new RegExp(`<(\\/)?\\s*${BAR}\\s*DSML\\s*${BAR}`)

/** 块闭合标签：wrapper 的 `</…calls>` 或 invoke 的 `</…invoke>` */
const WRAPPER_CLOSE_RE = new RegExp(`<\\/\\s*${BAR}\\s*DSML\\s*${BAR}\\s*(?:tool_)?calls\\s*>`)
const INVOKE_CLOSE_RE = new RegExp(`<\\/\\s*${BAR}\\s*DSML\\s*${BAR}\\s*invoke\\s*>`)

/** 认作「调用块开头」的标签名（其余如 parameter 不属于块开头） */
const BLOCK_KEYWORDS = ['tool_calls', 'calls', 'invoke']

/**
 * 所有可能的起始标记拼写（用于流式分片时判断「缓冲区尾部是不是半个标记」）。
 * `<` / `</` × 竖线形态 × 竖线形态。
 */
const MARKER_VARIANTS = (() => {
  const bars = ['｜', '｜｜', '|', '||']
  const out = []
  for (const open of ['<', '</']) for (const b1 of bars) for (const b2 of bars) out.push(`${open}${b1}DSML${b2}`)
  return out
})()

/** 单个未闭合块最多缓存多少字符（防御性上限，避免异常数据无限占内存） */
const MAX_BLOCK_CHARS = 2 * 1024 * 1024

function countFences(s) {
  const m = s.match(/```/g)
  return m ? m.length : 0
}

// ─────────────────────────────────────────────────────────────
// 解析：规范化 + 参数还原（与 dsh-providers-hub 的 dsml.js 同源规则）
// ─────────────────────────────────────────────────────────────

/**
 * 规范化 DSML 文本：双竖线压单、标签名与竖线之间空白去掉、`calls` 别名 →
 * `tool_calls`、ASCII 竖线 → 全角。幂等。
 */
export function normalizeDsmlText(text) {
  // 只动紧挨着 DSML 字样的竖线（全角/ASCII 都认），**不能全局把 ASCII `|` 换成全角**——
  // 参数值里常有 PowerShell 管道 `|`、Markdown 表格 `|`，全局替换会把工具参数改坏。
  let s = String(text).replace(/(<\/?)\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*/g, '$1｜DSML｜')
  // calls 别名 → tool_calls（开闭标签都处理）
  s = s.replace(/(<\/?)｜DSML｜\s*(?:tool_)?calls\s*>/g, '$1｜DSML｜tool_calls>')
  return s
}

/** 宽松标量还原：模型常把数字/布尔标成 string="true"，schema 校验会挂。 */
function tryParseScalar(value) {
  if (value === '') return ''
  const t = value.trim()
  if (t === '') return value
  if (t === 'null') return null
  if (t === 'true') return true
  if (t === 'false') return false
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      const decoded = JSON.parse(t)
      if (typeof decoded === 'string') return tryParseScalar(decoded)
      return decoded
    } catch {
      /* 原样 */
    }
  }
  if (/^-?\d+$/.test(t)) return Number(t)
  if (/^-?\d+\.\d+$/.test(t)) return Number(t)
  if (t.startsWith('[') || t.startsWith('{')) {
    try {
      return JSON.parse(t)
    } catch {
      /* 原样 */
    }
  }
  return value
}

/** 解析单个 invoke 块 → `{ name, arguments }`（arguments 是 JSON 字符串）；失败 null。 */
function parseInvoke(block) {
  const openEnd = block.indexOf('>')
  if (openEnd === -1) return null
  const openTag = block.slice(0, openEnd + 1)
  const nameMatch = /name\s*=\s*"([^"]*)"/.exec(openTag)
  if (!nameMatch) return null
  const name = nameMatch[1]
  if (!name) return null
  const params = {}
  let cursor = 0
  for (;;) {
    const openStart = block.indexOf('<｜DSML｜parameter', cursor)
    if (openStart === -1) break
    const pEnd = block.indexOf('>', openStart)
    if (pEnd === -1) return null
    const pTag = block.slice(openStart, pEnd + 1)
    const pn = /name\s*=\s*"([^"]*)"/.exec(pTag)
    if (!pn) {
      cursor = pEnd + 1
      continue
    }
    const cStart = block.indexOf('</｜DSML｜parameter>', pEnd + 1)
    if (cStart === -1) return null
    const value = block.slice(pEnd + 1, cStart)
    const isString = /string\s*=\s*"true"/.test(pTag)
    if (isString) {
      params[pn[1]] = tryParseScalar(value)
    } else {
      try {
        const parsed = JSON.parse(value)
        params[pn[1]] = typeof parsed === 'string' ? tryParseScalar(parsed) : parsed
      } catch {
        params[pn[1]] = value
      }
    }
    cursor = cStart + '</｜DSML｜parameter>'.length
  }
  return { name, arguments: JSON.stringify(params) }
}

/** 解析一段（已去掉 wrapper 的）文本里所有 invoke 块；一个都没解析到返回 null。 */
function parseInvokes(inner) {
  const out = []
  let cursor = 0
  for (;;) {
    const open = inner.indexOf('<｜DSML｜invoke', cursor)
    if (open === -1) break
    const openEnd = inner.indexOf('>', open)
    if (openEnd === -1) return null
    const close = inner.indexOf('</｜DSML｜invoke>', openEnd + 1)
    if (close === -1) return null
    const block = inner.slice(open, close + '</｜DSML｜invoke>'.length)
    const parsed = parseInvoke(block)
    if (!parsed) return null
    out.push(parsed)
    cursor = close + '</｜DSML｜invoke>'.length
  }
  return out.length > 0 ? out : null
}

/**
 * 解析一个完整的 DSML 块（wrapper 形式或裸 invoke 形式）。
 *
 * @param {string} raw 从起始标记到闭合标记的整段文本
 * @param {Set<string>} allowedTools 本次请求实际传给上游的工具名
 * @returns {Array<{name:string, arguments:string}>|null} 失败或校验不过 → null（调用方按文本放行）
 */
export function parseDsmlCalls(raw, allowedTools) {
  const norm = normalizeDsmlText(raw)
  let calls = null
  const wrapperOpen = '<｜DSML｜tool_calls>'
  const wrapperClose = '</｜DSML｜tool_calls>'
  if (norm.startsWith(wrapperOpen)) {
    if (!norm.endsWith(wrapperClose)) return null
    calls = parseInvokes(norm.slice(wrapperOpen.length, norm.length - wrapperClose.length))
  } else {
    calls = parseInvokes(norm)
  }
  if (!calls || calls.length === 0) return null
  for (const c of calls) {
    if (!c.name || !allowedTools.has(c.name)) return null
    try {
      const a = JSON.parse(c.arguments)
      if (!a || typeof a !== 'object' || Array.isArray(a)) return null
    } catch {
      return null
    }
  }
  return calls
}

// ─────────────────────────────────────────────────────────────
// 流式过滤器
// ─────────────────────────────────────────────────────────────

/**
 * 创建一个 DSML 兜底过滤器。
 *
 * @param {{allowedTools: Iterable<string>}} opts
 */
export function createDsmlFallbackFilter(opts = {}) {
  const allowedTools = new Set(Array.from(opts.allowedTools ?? []).filter((x) => typeof x === 'string' && x))
  /** 还没决定去留的文本（可能是标记开头） */
  let pending = ''
  let inBlock = false
  let blockKind = null // 'wrapper' | 'invoke'
  /** 已还原出来的调用（{name, arguments(JSON字符串)}） */
  const calls = []
  /** 所有已确认安全、应作为正文发出的文本（非流式取这个当 content） */
  let safeText = ''
  let fenceCount = 0

  /** 缓冲区尾部是不是某个起始标记的前半截 */
  function holdIndex() {
    const max = Math.min(pending.length, 12)
    for (let start = pending.length - max; start < pending.length; start++) {
      if (start < 0) continue
      const suffix = pending.slice(start)
      if (!suffix) continue
      for (const v of MARKER_VARIANTS) {
        if (v.length > suffix.length && v.startsWith(suffix)) return start
      }
    }
    return -1
  }

  function finishBlock(raw) {
    const parsed = parseDsmlCalls(raw, allowedTools)
    if (parsed) {
      for (const c of parsed) calls.push(c)
      return ''
    }
    // 不是合法调用：原样当文本
    return raw
  }

  /**
   * 喂一段上游正文增量。返回「现在可以安全作为正文发出的文本」（可能为空串）。
   */
  function push(text) {
    if (typeof text !== 'string' || text === '') return ''
    pending += text
    let out = ''
    for (;;) {
      if (inBlock) {
        if (pending.length > MAX_BLOCK_CHARS) {
          // 异常超长：放弃兜底，把已缓冲的当文本放出
          inBlock = false
          blockKind = null
          out += pending
          pending = ''
          break
        }
        const re = blockKind === 'wrapper' ? WRAPPER_CLOSE_RE : INVOKE_CLOSE_RE
        const m = re.exec(pending)
        if (!m) break // 等闭标签
        const end = m.index + m[0].length
        const raw = pending.slice(0, end)
        pending = pending.slice(end)
        inBlock = false
        blockKind = null
        out += finishBlock(raw)
        continue
      }

      const m = START_RE.exec(pending)
      if (!m) {
        const hold = holdIndex()
        if (hold < 0) {
          out += pending
          pending = ''
        } else {
          out += pending.slice(0, hold)
          pending = pending.slice(hold)
        }
        break
      }

      const i = m.index
      if (m[1] === '/') {
        // 没有开标签的孤立闭标签 → 当普通文本
        out += pending.slice(0, i + m[0].length)
        pending = pending.slice(i + m[0].length)
        continue
      }

      // 在 Markdown 代码围栏里出现的标记：认为是「展示示例」，不当调用执行。
      // 围栏计数要把本轮还没提交的 out 和标记之前的 pending 前缀一起算上。
      const fencesBeforeMarker = countFences(safeText + out + pending.slice(0, i))
      if (fencesBeforeMarker % 2 === 1) {
        out += pending.slice(0, i + m[0].length)
        pending = pending.slice(i + m[0].length)
        continue
      }

      const after = pending.slice(i + m[0].length)
      const w = after.replace(/^\s+/, '')
      if (w === '') break // 标签名还没到，等下一片
      if (BLOCK_KEYWORDS.some((k) => w.length < k.length && k.startsWith(w))) break
      if (BLOCK_KEYWORDS.includes(w)) break

      if (/^(?:tool_)?calls\s*>/.test(w)) {
        out += pending.slice(0, i)
        pending = pending.slice(i)
        inBlock = true
        blockKind = 'wrapper'
        continue
      }
      if (/^invoke(?=[\s>])/.test(w)) {
        out += pending.slice(0, i)
        pending = pending.slice(i)
        inBlock = true
        blockKind = 'invoke'
        continue
      }
      // 不是 DSML 调用块（比如 <｜DSML｜parameter …> 或模型瞎写的）→ 当普通文本，放行标记本身
      out += pending.slice(0, i + m[0].length)
      pending = pending.slice(i + m[0].length)
    }
    if (out) {
      safeText += out
      fenceCount += countFences(out)
    }
    return out
  }

  /** 流结束时调用：把还压着的文本当正文放出来（未闭合的块不解析为调用）。 */
  function flush() {
    inBlock = false
    blockKind = null
    const rest = pending
    pending = ''
    if (rest) {
      safeText += rest
      fenceCount += countFences(rest)
    }
    return rest
  }

  return {
    push,
    flush,
    /** 已还原出的调用列表（副本） */
    takeCalls: () => calls.map((c) => ({ name: c.name, arguments: c.arguments })),
    /** 到目前为止应作为正文发出的全部文本 */
    getText: () => safeText,
    /** 调试/测试：当前是否卡在块中间、缓冲区内容 */
    _debug: () => ({ pending, inBlock, blockKind, calls: calls.length }),
  }
}
