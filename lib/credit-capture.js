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
 */
export function recordCredit(id, credit) {
  if (typeof id !== 'string' || !id) return
  const capture = pending.get(id)
  if (!capture) return
  const n = Number(credit)
  if (credit !== null && credit !== undefined && Number.isFinite(n) && n >= 0) {
    capture.credits = (capture.credits ?? 0) + n
    capture.priced = true
  } else {
    capture.unpriced = true
  }
}

/**
 * 包一层模型流：把这次调用的关联 id 放进 AsyncLocalStorage，流收尾时
 * 给 usage 事件补上 `lingxiCredits`。
 *
 * usage 事件要先扣住，等 `finish` 或流结束再吐出去 —— 因为 shim 是在
 * finish_reason 之前回填的，usage 先吐了就拿不到值。
 *
 * @param {() => AsyncIterable<any>} stream  真实的流（在捕获上下文里执行）
 * @returns {AsyncGenerator<any>}
 */
export async function* captureCredits(stream) {
  const capture = { id: randomUUID(), credits: undefined, priced: false, unpriced: false }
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
          yield { ...usage, usage: { ...usage.usage, lingxiCredits: amount } }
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
    const id = currentCreditRequestId()
    if (id === undefined) return model
    return {
      ...model,
      headers: { ...model.headers, [CREDIT_REQUEST_HEADER]: id },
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
 * 给 PiAiAdapter 实例套上「智点消耗捕获」。
 *
 * PiAiAdapter 的 prepareCall 返回 `{ model, stream }`，调用方拿到的就是
 * 这个 stream；而 stream(options) 也一样。两处都要包，否则从不同入口
 * （有的宿主走 prepareCall，有的走 stream）会漏。
 *
 * `options.purpose` 有值的调用（标题生成、压缩摘要等）不是一轮对话本身，
 * 或者没有 sessionId 的调用，都直接透传不捕获。
 *
 * @param {object} adapter PiAiAdapter 实例
 */
export function withCreditCapture(adapter) {
  // 测试桩或老宿主可能没有 prepareCall / stream —— 有哪个包哪个，都没有就原样返回
  if (!adapter) return adapter
  const shouldCapture = (options) => options?.sessionId !== undefined && options?.purpose === undefined
  if (typeof adapter.prepareCall === 'function') {
    const originalPrepare = adapter.prepareCall.bind(adapter)
    adapter.prepareCall = async (provider, model, signal) => {
      const call = await originalPrepare(provider, model, signal)
      return {
        ...call,
        stream: (options) => (shouldCapture(options) ? captureCredits(() => call.stream(options)) : call.stream(options)),
      }
    }
  }
  if (typeof adapter.stream === 'function') {
    const originalStream = adapter.stream.bind(adapter)
    adapter.stream = (options) =>
      shouldCapture(options) ? captureCredits(() => originalStream(options)) : originalStream(options)
  }
  return adapter
}
