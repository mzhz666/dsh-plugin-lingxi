/**
 * HTTP 通道的 chat 处理器（原生 function calling）。
 *
 * 与 `handleRpcChat`（app-server + 提示词模拟）的关键差别：
 *
 * | | handleRpcChat | 本处理器 |
 * |---|---|---|
 * | 工具调用 | 提示词约定 + 输出解析 | **原生 `tool_calls`** |
 * | 依赖 | 本机 `lingxi.exe` | 只要登录 cookie |
 * | 上下文 | 压平成长 prompt | 原样传 `messages` 数组 |
 * | 缓存 token | 拿不到 | 拿得到 |
 *
 * 所以这里不需要 `buildToolPrompt` / `createToolCallParser` / `flattenMessages`
 * 那一整套 —— 直接透传，让上游自己处理。
 *
 * @module http-chat
 */

import { randomBytes } from 'node:crypto'
import { creditContextOf, recordCredit } from './credit-capture.js'
import { createDsmlFallbackFilter } from './dsml-fallback.js'
import { pickRequestMaxTokens } from './model-limits.js'

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {object} body       OpenAI 格式请求体
 * @param {object} deps
 * @param {object} deps.client          createLingxiHttp() 返回的客户端
 * @param {object} deps.logger
 * @param {boolean} deps.verbose
 * @param {boolean} deps.toolsEnabled   是否把 DSH 的工具传给上游
 * @param {(name: string) => boolean} deps.isToolAllowed  工具过滤
 */
export async function handleHttpChat(req, res, body, deps) {
  const { client, logger, verbose, toolsEnabled, isToolAllowed, defaultMaxTokens, resolveMaxTokens } = deps

  /**
   * 智点关联上下文：被「智点捕获」包装过的调用都会带关联 id + 宿主会话 id，
   * 带 `purpose` 的是宿主内部调用（标题生成 / 时间线报告 / 压缩摘要…）。
   * 它们现在也落对账文件（`kind:'internal'`），由界面归到所属轮次一起显示——
   * 这些调用和主对话一样真扣智点，只计量不显示会让「本轮消耗」少算。
   */
  const creditCtx = creditContextOf(req)
  const creditRequestId = creditCtx?.id
  const creditPurpose = creditCtx?.purpose ?? null
  const creditHostSessionId = creditCtx?.sessionId ?? null

  const messages = Array.isArray(body.messages) ? body.messages : []
  const wantStream = body.stream !== false
  const id = 'chatcmpl-lingxi-http-' + randomBytes(8).toString('hex')
  const created = Math.floor(Date.now() / 1000)

  /**
   * 请求形状诊断。
   *
   * 上游的 400 只回 `InvalidArgument | 参数错误`，不说哪个字段错了。所以
   * 出问题时得能看出这次请求长什么样 —— 之后我会在错误分支里把它一起打出来。
   */
  const shape = {
    model: body.model,
    msgCount: messages.length,
    roles: messages.map((m) => m?.role),
    /** 每条消息的 content 类型：string / array / null / other */
    contentTypes: messages.map((m) => {
      const c = m?.content
      if (c === null) return 'null'
      if (typeof c === 'string') return 'str'
      if (Array.isArray(c)) return `arr(${c.map((x) => x?.type ?? '?').join('|')})`
      return typeof c
    }),
    toolCallCounts: messages.map((m) => (Array.isArray(m?.tool_calls) ? m.tool_calls.length : 0)),
    tools: Array.isArray(body.tools) ? body.tools.length : 0,
    toolChoice: body.tool_choice === undefined ? '(none)' : typeof body.tool_choice,
    hasReasoningEffort: body.reasoning_effort !== undefined || body.llm_arguments?.reasoning_effort !== undefined,
    /** 除已知字段外还带了什么（上游对未知字段敏感程度未知，列出来便于排查） */
    extraKeys: Object.keys(body).filter(
      (k) =>
        ![
          'model', 'messages', 'stream', 'tools', 'tool_choice', 'max_tokens',
          'base_llm_arguments', 'reasoning_effort', 'llm_arguments', 'temperature',
          'top_p', 'stream_options', 'parallel_tool_calls', 'user',
        ].includes(k),
    ),
  }
  if (verbose) logger?.info?.(`dsh-connect-lingxi[http]: 请求形状 ${JSON.stringify(shape)}`)

  // ── 模型 ──
  const modelId = typeof body.model === 'string' && body.model ? body.model : ''
  if (!modelId) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ error: { message: 'model 不能为空' } }))
  }

  // ── 工具 ──
  //
  // 这里**不需要**提示词模拟：上游原生支持，直接把 DSH 的工具定义透传。
  // 唯一要做的就是按配置过滤（只读模式会拦掉写操作）。
  let tools = []
  if (toolsEnabled && Array.isArray(body.tools) && body.tools.length > 0) {
    tools = body.tools.filter((t) => {
      const name = t?.function?.name
      if (typeof name !== 'string' || !name) return false
      return typeof isToolAllowed === 'function' ? isToolAllowed(name) : true
    })
    if (verbose) {
      logger?.info?.(
        `dsh-connect-lingxi[http]: 透传 ${tools.length}/${body.tools.length} 个工具` +
          (tools.length < body.tools.length ? '（其余被只读模式拦掉）' : ''),
      )
    }
  }

  // ── 思考档位 ──
  //
  // 上游认 `low` / `high` / `max`。DSH 发 `reasoning_effort`，值域可能不同，
  // 这里做一次白名单映射；不在白名单里就不传（让上游用默认）。
  const rawEffort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : ''
  const EFFORTS = ['low', 'high', 'max']
  const reasoningEffort = EFFORTS.includes(rawEffort) ? rawEffort : rawEffort === 'off' ? undefined : undefined

  // ── maxTokens ──
  //
  // 优先级：
  //   1) DSH 显式传入的 body.max_tokens（例如标题生成只要几十 token）—— 原样尊重；
  //   2) 当前模型的真实输出能力（resolveMaxTokens(modelId)，由模型目录 max_new_tokens/窗口算出，
  //      见 lib/model-limits.js）；
  //   3) 最后才退回 defaultMaxTokens / 4096。
  //
  // 2026-12-31 修：以前只有 1) 和固定 8192 的 3)。DSH 主对话默认不发顶层 max_tokens（pi-ai 只有
  // options.maxTokens 存在时才写该字段），于是这里的 8192 把 deepseek-v4.1-flash-1214（上游
  // max_new_tokens=393216 → 插件描述符上限 262144）截在 8192，DSH 显示「已达到输出 token 上限」。
  const maxPick = pickRequestMaxTokens({
    body,
    modelId,
    resolveMaxTokens,
    fallbackTokens: defaultMaxTokens ?? 4096,
  })
  const maxTokens = maxPick.value ?? 4096

  if (verbose) {
    logger?.info?.(
      `dsh-connect-lingxi[http]: model=${modelId} messages=${messages.length} tools=${tools.length} ` +
        `stream=${wantStream} maxTokens=${maxTokens}(${maxPick.source})` +
        (reasoningEffort ? ` effort=${reasoningEffort}` : ''),
    )
  }

  // ── 准备 SSE 响应 ──
  if (wantStream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
  }

  let clientGone = false
  res.on('close', () => {
    if (!res.writableEnded) clientGone = true
  })

  const emit = (delta, finish = null) => {
    if (!wantStream) return
    try {
      res.write(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created,
          model: modelId,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      )
    } catch {
      /* socket 已断 */
    }
  }

  // ── 累计（非流式要用，流式最后也要报 usage）──
  let answer = ''
  let reasoning = ''
  let lastUsage = null
  let finishReason = null
  /** 工具调用按 index 聚合 —— 上游把 arguments 分片吐出来 */
  const toolAcc = new Map()
  let sawError = null

  /**
   * DSML 兜底（2026-12-22）：
   *
   * 模型偶尔不走原生 `tool_calls`，而是把工具调用写成 DSML 文本塞进正文
   * （`<｜DSML｜tool_calls>…</｜DSML｜tool_calls>` 或变体）。没有这层时那段
   * 标记会原样显示、工具不执行。这里只在「请求带了 tools」时启用过滤：
   * 普通对话文本不进缓冲，行为和以前一样。
   *
   * 过滤器的 push() 返回「现在可以安全作为正文发出的文本」；完整 DSML 块
   * 被还原成 toolAcc 里的调用。原生 tool_calls 若同时存在，优先原生（下面
   * calls.length 分支），DSML 解析出的调用只在没有原生调用时使用。
   */
  const allowedToolNames = new Set(
    tools.map((t) => t?.function?.name).filter((n) => typeof n === 'string' && n),
  )
  const dsmlFilter = tools.length > 0 ? createDsmlFallbackFilter({ allowedTools: allowedToolNames }) : null

  try {
    for await (const ev of client.run({
      model: modelId,
      messages,
      tools,
      toolChoice: body.tool_choice,
      maxTokens,
      reasoningEffort,
      // 正常对话（无 purpose）计入「本轮消耗」；宿主内部调用带 purpose，由 meter
      // 记成 kind:'internal' 并按宿主会话归轮次显示
      queryCredits: creditRequestId !== undefined && creditPurpose === null,
      creditRef: creditRequestId,
      purpose: creditPurpose,
      hostSessionId: creditHostSessionId,
    })) {
      if (clientGone) break

      if (ev.type === 'error') {
        sawError = ev.message
        break
      }

      if (ev.type === 'reasoning') {
        reasoning += ev.text
        if (wantStream) emit({ reasoning_content: ev.text })
        continue
      }

      if (ev.type === 'text') {
        if (!dsmlFilter) {
          answer += ev.text
          if (wantStream) emit({ content: ev.text })
          continue
        }
        const safe = dsmlFilter.push(ev.text)
        if (safe) {
          answer += safe
          if (wantStream) emit({ content: safe })
        }
        continue
      }

      if (ev.type === 'tool_call_delta') {
        const cur = toolAcc.get(ev.index) ?? { id: '', name: '', args: '' }
        // id / name 只在第一片有值，后续是空串 —— 取首个非空
        if (!cur.id && ev.id) cur.id = ev.id
        if (!cur.name && ev.name) cur.name = ev.name
        cur.args += ev.argumentsDelta
        toolAcc.set(ev.index, cur)
        continue
      }

      if (ev.type === 'usage') {
        lastUsage = ev.usage
        continue
      }

      if (ev.type === 'end') {
        finishReason = ev.finishReason
        if (ev.usage) lastUsage = ev.usage
        /**
         * 本轮智点消耗（HTTP 通道用余额差实时计量，并发时可能是估算）：
         * 回填给 adapter 那层的 capture（按请求头里的关联 id）。
         * `lingxiCreditEstimated` 透传给 capture：估算值界面显示「约」，
         * 约 10 分钟后账单可见时由 host 的对账结果替换。
         * 宿主内部调用（带 purpose）不回填 usage——它们没有对应的 assistant
         * 消息；金额由 meter 的 kind:'internal' 记录带着宿主会话 id 交给前端。
         */
        if (creditPurpose === null) {
          recordCredit(creditRequestId, ev.lingxiCredits ?? null, { estimated: ev.lingxiCreditEstimated === true })
        }
        continue
      }
    }
  } catch (e) {
    sawError = String(e?.message ?? e)
  }

  // 流结束：把 DSML 过滤器里还压着的文本放出来（未闭合的块按文本处理）
  // 即使上游中途报错也要放：否则被缓冲的普通文字会随错误一起消失（比不兜底还差）
  if (dsmlFilter) {
    const rest = dsmlFilter.flush()
    if (rest) {
      answer += rest
      if (wantStream) emit({ content: rest })
    }
  }

  // ── 出错 ──
  if (sawError) {
    /**
     * 把请求形状一起打出来。
     *
     * 上游 400 只说「参数错误」，不说哪个字段。没有形状信息只能靠猜 ——
     * 之前就是靠这个才定位到 `role: "developer"` 不被接受。
     */
    const shapeBrief = [
      `model=${shape.model}`,
      `roles=[${shape.roles.join(',')}]`,
      `content=[${shape.contentTypes.join(',')}]`,
      shape.tools > 0 ? `tools=${shape.tools}` : null,
      shape.toolChoice !== '(none)' ? `tool_choice=${shape.toolChoice}` : null,
      shape.extraKeys.length > 0 ? `extra=[${shape.extraKeys.join(',')}]` : null,
    ]
      .filter(Boolean)
      .join(' ')

    logger?.warn?.(`dsh-connect-lingxi[http]: 本轮失败 — ${sawError}`)
    logger?.warn?.(`dsh-connect-lingxi[http]: 请求形状 — ${shapeBrief}`)

    if (wantStream && !res.writableEnded) {
      emit({ content: `\n\n[灵犀 HTTP 错误] ${sawError}` })
      /**
       * ⚠️ 出错时**也必须发 finish_reason**。
       *
       * 原来这里只发 `[DONE]` 就 return 了。DSH 的解析器要求
       * `compat.supportsFinishReason && !hasFinishReason` 时抛
       * `Stream ended without finish_reason` —— 于是用户看到的是
       * 「灵犀 HTTP 错误：xxx」**紧接着**「Stream ended without
       * finish_reason」，两条错误叠在一起，真实原因反而被淹没。
       */
      emit({}, 'stop')
      writeUsage(res, id, created, modelId, lastUsage, answer, reasoning)
      try {
        res.write('data: [DONE]\n\n')
        res.end()
      } catch {
        /* ignore */
      }
      return
    }
    res.writeHead(502, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ error: { message: `${sawError}（${shapeBrief}）` } }))
  }

  // ── 工具调用：一次性发完整帧 ──
  //
  // 为什么不逐片转发：DSH 侧要的是完整 arguments 字符串才能解析。分片转发
  // 需要 DSH 自己聚合，而 pi-ai 的实现不一定做这件事。一次发完整的最稳。
  const calls = [...toolAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, c], i) => {
      let args = c.args.trim()
      // 空 arguments 是合法的（无参工具），给个 {}
      if (!args) args = '{}'
      return {
        index: i,
        id: c.id || `call_${randomBytes(12).toString('hex')}`,
        type: 'function',
        function: { name: c.name, arguments: args },
      }
    })
    .filter((c) => c.function.name)

  /**
   * DSML 兜底：上游没给原生 tool_calls，但正文里还原出了 DSML 调用 → 用它们。
   * 原生调用存在时优先原生，忽略 DSML（两者不会同时出现；万一同时出现，
   * 原生是模型的正规输出）。
   */
  if (calls.length === 0 && dsmlFilter) {
    const dsmlCalls = dsmlFilter.takeCalls()
    if (dsmlCalls.length > 0) {
      for (const c of dsmlCalls) {
        calls.push({
          index: calls.length,
          id: `call_${randomBytes(12).toString('hex')}`,
          type: 'function',
          function: { name: c.name, arguments: c.arguments },
        })
      }
      if (verbose) {
        logger?.info?.(
          `dsh-connect-lingxi[http]: DSML 兜底还原 ${dsmlCalls.length} 个工具调用（上游未返回原生 tool_calls）: ` +
            dsmlCalls.map((c) => c.name).join(', '),
        )
      }
    }
  }

  if (calls.length > 0) {
    if (verbose) {
      logger?.info?.(
        `dsh-connect-lingxi[http]: ${calls.length} 个工具调用 ` +
          calls.map((c) => `${c.function.name}(${c.function.arguments.slice(0, 60)})`).join(', '),
      )
    }
    if (wantStream) {
      emit({ tool_calls: calls }, 'tool_calls')
      writeUsage(res, id, created, modelId, lastUsage, answer, reasoning)
      try {
        res.write('data: [DONE]\n\n')
        res.end()
      } catch {
        /* ignore */
      }
      return
    }
    // 非流式
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(
      JSON.stringify({
        id,
        object: 'chat.completion',
        created,
        model: modelId,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: answer || null,
              ...(reasoning ? { reasoning_content: reasoning } : {}),
              tool_calls: calls,
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: usagePayload(lastUsage, answer, reasoning),
      }),
    )
  }

  // ── 普通回答 ──
  //
  // ⚠️ **这里必须保证发出一帧带 finish_reason 的 SSE**，否则 DSH 抛
  // `Stream ended without finish_reason`。
  //
  // 它的解析器是这么判的（从 app.asar 里挖出来的）：
  //
  // ```js
  // const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
  // if (!choice) continue                      // ← choices 为空的帧被整帧跳过
  // if (choice.finish_reason) { hasFinishReason = true; ... }
  // ...
  // if (compat.supportsFinishReason && !hasFinishReason) throw new Error("Stream ended without finish_reason")
  // ```
  //
  // 两个必须遵守的点：
  // 1. `choices` 不能是空数组（那帧会被跳过，finish_reason 白写）—— 所以
  //    `emit({}, finalFinish)` 用 `[{index:0, delta:{}, finish_reason}]` 是对的
  // 2. `finishReason || 'stop'` 保证上游没给时也兜住
  //
  // 上游有时不发 finish_reason（连接中断、超时、审核拦截帧），若不兜底
  // DSH 会认为整轮失败。而我们已经把正文流出去了 —— 用户看到一段话然后报错，
  // 比「明确说这轮断了」体验更差。所以宁可兜 `stop`。
  const finalFinish = finishReason === 'tool_calls' ? 'stop' : finishReason || 'stop'
  if (wantStream) {
    emit({}, finalFinish)
    writeUsage(res, id, created, modelId, lastUsage, answer, reasoning)
    try {
      res.write('data: [DONE]\n\n')
      res.end()
    } catch {
      /* ignore */
    }
    return
  }

  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(
    JSON.stringify({
      id,
      object: 'chat.completion',
      created,
      model: modelId,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: answer || '',
            ...(reasoning ? { reasoning_content: reasoning } : {}),
          },
          finish_reason: finalFinish,
        },
      ],
      usage: usagePayload(lastUsage, answer, reasoning),
    }),
  )
}

/**
 * usage 载荷。
 *
 * 优先用上游真实值。上游一定会给（实测每轮最后一帧都有），但如果某轮真的
 * 没给，退回本地估算并**明确标注**，不假装是真实值。
 */
function usagePayload(realUsage, answer, reasoning) {
  if (realUsage) {
    return {
      prompt_tokens: realUsage.prompt_tokens ?? 0,
      completion_tokens: realUsage.completion_tokens ?? 0,
      total_tokens: realUsage.total_tokens ?? 0,
      prompt_tokens_details: realUsage.prompt_tokens_details ?? { cached_tokens: 0 },
    }
  }
  // 兜底估算：中文按 0.7 token/字，英文按 1/3.6
  const est = (s) => Math.ceil((s.match(/[\u4e00-\u9fff]/g)?.length ?? 0) * 0.7 + (s.length - (s.match(/[\u4e00-\u9fff]/g)?.length ?? 0)) / 3.6)
  const p = est(answer) + est(reasoning)
  return {
    prompt_tokens: 0,
    completion_tokens: p,
    total_tokens: p,
    prompt_tokens_details: { cached_tokens: 0 },
    estimation: true,
  }
}

/** 把 usage 作为独立帧写出去（OpenAI 形状：choices 为空数组） */
function writeUsage(res, id, created, model, realUsage, answer, reasoning) {
  try {
    res.write(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [],
        usage: usagePayload(realUsage, answer, reasoning),
      })}\n\n`,
    )
  } catch {
    /* ignore */
  }
}
