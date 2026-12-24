/**
 * 每轮智点消耗的捕获（宿主侧）。
 *
 * ## 为什么要它
 *
 * DSH 的消息只保存它认识的 token usage 字段；我们想把「这一轮花了多少智点」
 * 挂在同一条 assistant 消息上，就要在 adapter 交出 usage 之前把它加进去。
 * 这和 workbuddy 的 captureWorkBuddyCredits 是同一个套路：
 *
 * 1. adapter 包装每一轮模型流，用 AsyncLocalStorage 给这次调用造一个
 *    correlation id；
 * 2. 请求打到自己本机的 shim 时，带一个内部请求头把这个 id 传过去；
 * 3. shim 拿到上游的真实消耗后（HTTP 通道查账本 / RPC 通道读 run.end），
 *    按 id 回填到 capture 里；
 * 4. 包装器在流收尾时把 `lingxiCredits` 塞进 usage 事件 —— 之后 DSH 会
 *    原样存进 assistant 消息。
 *
 * 任何一步失败都只是让这轮显示「未计价」，不影响对话本身。
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

/** 本地 shim 内部的关联头。名字和上游无关，只在本机回环上用。 */
export const CREDIT_REQUEST_HEADER = 'x-dsh-lingxi-credit-request'
/** 宿主会话 id（DSH 的 `session-…`）：把宿主内部调用的消耗归到对应会话的轮次 */
export const CREDIT_SESSION_HEADER = 'x-dsh-lingxi-credit-session'
/** 宿主内部调用的用途（session-title / timeline-report / compaction …）；正常对话请求不带 */
export const CREDIT_PURPOSE_HEADER = 'x-dsh-lingxi-credit-purpose'

const current = new AsyncLocalStorage()
/** id → { id, credits, priced, unpriced } */
const pending = new Map()

/** 当前这一轮调用的关联 id（不在捕获上下文中时返回 undefined）。 */
export function currentCreditRequestId() {
  return current.getStore()?.id
}

/**
 * shim 回填一次请求的智点消耗。
 *
 * @param {string|undefined} id   请求头里的关联 id
 * @param {number|null|undefined} credit  实际消耗；null/undefined 表示上游没报价
 * @param {{estimated?: boolean}} [meta]  estimated=true 表示该数值是实时估算（并发归因），待账单校正
 */
export function recordCredit(id, credit, meta) {
  if (typeof id !== 'string' || !id) return
  const capture = pending.get(id)
  if (!capture) return
  const n = Number(credit)
  if (credit !== null && credit !== undefined && Number.isFinite(n) && n >= 0) {
    capture.credits = (capture.credits ?? 0) + n
    capture.priced = true
    if (meta?.estimated === true) capture.estimated = true
  } else {
    capture.unpriced = true
  }
}

/**
 * 包一层模型流：把这次调用的关联 id 放进 AsyncLocalStorage，流收尾时
 * 给 usage 事件补上 `lingxiCredits` / `lingxiCreditRef`（/ `lingxiCreditEstimated`）。
 *
 * - `lingxiCreditRef`：本轮关联 id。宿主把它写进本地对账文件；账单可见后
 *   前端拿它向宿主要权威值（见 credit-meter.js）。
 * - `lingxiCreditEstimated`：true 表示实时数值是并发下的估算，结算后会被校正。
 *
 * usage 事件要先扣住，等 `finish` 或流结束再吐出去 —— 因为 shim 是在
 * finish_reason 之前回填的，usage 先吐了就拿不到值。
 *
 * @param {() => AsyncIterable<any>} stream  真实的流（在捕获上下文里执行）
 * @param {{sessionId?: string, purpose?: string}} [meta]  宿主会话 id 与调用用途（用于把内部调用
 *   的消耗归到会话；正常对话调用没有 purpose）
 * @returns {AsyncGenerator<any>}
 */
export async function* captureCredits(stream, meta = {}) {
  const capture = {
    id: randomUUID(),
    credits: undefined,
    priced: false,
    unpriced: false,
    estimated: false,
    sessionId: typeof meta?.sessionId === 'string' && meta.sessionId ? meta.sessionId : null,
    purpose: typeof meta?.purpose === 'string' && meta.purpose ? meta.purpose : null,
  }
  const iterator = current.run(capture, () => stream()[Symbol.asyncIterator]())
  pending.set(capture.id, capture)
  let done = false
  let usage
  try {
    for (;;) {
      const result = await current.run(capture, () => iterator.next())
      done = result.done === true
      if (done || result.value?.type === 'finish') {
        if (usage !== undefined) {
          const amount = capture.priced ? capture.credits : null
          yield {
            ...usage,
            usage: {
              ...usage.usage,
              lingxiCredits: amount,
              // 对账用的关联 id 与「是否并发估算」标记：前端拿 ref 向宿主查结算后的权威值
              lingxiCreditRef: capture.id,
              ...(capture.estimated ? { lingxiCreditEstimated: true } : {}),
            },
          }
          usage = undefined
        }
        if (done) break
      }
      if (result.value?.type === 'usage') usage = result.value
      else yield result.value
    }
  } finally {
    pending.delete(capture.id)
    if (!done) {
      try {
        await current.run(capture, () => iterator.return?.())
      } catch {}
    }
  }
}

/**
 * 给 pi-ai 的 openai-completions API 包一层：把当前调用的关联 id 放进
 * 发往本地 shim 的请求头里。宿主在 AsyncLocalStorage 之外调用时什么也不加。
 *
 * 做法对齐 workbuddy 的 withCreditHeader：model 对象加 `headers`，pi-ai 的
 * createClient 会把它并进请求头。
 *
 * @param {object} api  openAICompletionsApi() 的返回值
 */
export function withCreditHeader(api) {
  const withHeader = (model) => {
    const capture = current.getStore()
    if (capture === undefined) return model
    const extra = { [CREDIT_REQUEST_HEADER]: capture.id }
    if (capture.sessionId) extra[CREDIT_SESSION_HEADER] = encodeURIComponent(capture.sessionId)
    if (capture.purpose) extra[CREDIT_PURPOSE_HEADER] = encodeURIComponent(capture.purpose)
    return {
      ...model,
      headers: { ...model.headers, ...extra },
    }
  }
  return {
    ...api,
    stream: (model, context, options) => api.stream(withHeader(model), context, options),
    streamSimple: (model, context, options) => api.streamSimple(withHeader(model), context, options),
  }
}

/**
 * 从本地 shim 的请求头里取关联 id。
 * @param {import('node:http').IncomingMessage} req
 * @returns {string|undefined}
 */
export function creditRequestIdOf(req) {
  const raw = req?.headers?.[CREDIT_REQUEST_HEADER]
  if (Array.isArray(raw)) return raw[0]
  return typeof raw === 'string' && raw ? raw : undefined
}

/**
 * 从本地 shim 的请求头里取「这次调用属于哪个宿主会话、是什么用途」。
 * 没有关联 id 时返回 null（不是被捕获的调用）。
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {{id:string, sessionId:string|null, purpose:string|null}|null}
 */
export function creditContextOf(req) {
  const h = req?.headers ?? {}
  const pick = (name) => {
    const raw = h[name]
    const v = Array.isArray(raw) ? raw[0] : raw
    return typeof v === 'string' && v ? v : undefined
  }
  const id = pick(CREDIT_REQUEST_HEADER)
  if (!id) return null
  const decode = (v) => {
    if (!v) return null
    try {
      return decodeURIComponent(v)
    } catch {
      return v
    }
  }
  return { id, sessionId: decode(pick(CREDIT_SESSION_HEADER)), purpose: decode(pick(CREDIT_PURPOSE_HEADER)) }
}

/**
 * 给 PiAiAdapter 实例套上「智点消耗捕获」。
 *
 * PiAiAdapter 的 prepareCall 返回 `{ model, stream }`，调用方拿到的就是
 * 这个 stream；而 stream(options) 也一样。两处都要包，否则从不同入口
 * （有的宿主走 prepareCall，有的走 stream）会漏。
 *
 * 有 sessionId 的调用都捕获：正常对话（`purpose` 为空）把智点挂到 usage 上显示
 * 为「本轮消耗」；标题生成、时间线报告、压缩摘要等带 `purpose` 的宿主内部调用
 * 虽然不显示在某条消息上，但同样从余额里扣钱，也要捕获后单独记账，界面把它们
 * 按所属会话/轮次补进「本轮消耗」。没有 sessionId 的调用（无从归属）直接透传。
 *
 * @param {object} adapter PiAiAdapter 实例
 */
export function withCreditCapture(adapter) {
  // 测试桩或老宿主可能没有 prepareCall / stream —— 有哪个包哪个，都没有就原样返回
  if (!adapter) return adapter
  const shouldCapture = (options) => options?.sessionId !== undefined
  const metaOf = (options) => ({
    sessionId: options?.sessionId,
    purpose: typeof options?.purpose === 'string' && options.purpose ? options.purpose : undefined,
  })
  if (typeof adapter.prepareCall === 'function') {
    const originalPrepare = adapter.prepareCall.bind(adapter)
    adapter.prepareCall = async (provider, model, signal) => {
      const call = await originalPrepare(provider, model, signal)
      return {
        ...call,
        stream: (options) =>
          shouldCapture(options) ? captureCredits(() => call.stream(options), metaOf(options)) : call.stream(options),
      }
    }
  }
  if (typeof adapter.stream === 'function') {
    const originalStream = adapter.stream.bind(adapter)
    adapter.stream = (options) =>
      shouldCapture(options) ? captureCredits(() => originalStream(options), metaOf(options)) : originalStream(options)
  }
  return adapter
}
