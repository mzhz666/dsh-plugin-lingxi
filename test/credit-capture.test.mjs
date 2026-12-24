/**
 * 智点捕获包装（credit-capture）的离线测试：
 * usage 事件被补上 lingxiCredits / lingxiCreditRef / lingxiCreditEstimated，
 * 估算标记只在 markEstimated 时出现。
 *
 * 跑法：`node --test test/credit-capture.test.mjs`
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { captureCredits, recordCredit, currentCreditRequestId } from '../lib/credit-capture.js'

/** 模拟 adapter 流：yield 一些正文块、usage、finish */
async function* fakeStream({ credit, estimated = false, unpriced = false }) {
  yield { type: 'text', text: 'hi' }
  yield { type: 'usage', usage: { input: 1, output: 1, totalTokens: 2 } }
  // shim 回填消耗（和 http-chat 的 recordCredit 调用等价）
  const id = currentCreditRequestId()
  if (unpriced) recordCredit(id, null)
  else recordCredit(id, credit, { estimated })
  yield { type: 'finish', reason: 'stop' }
}

test('实时值：usage 里带上 lingxiCredits 与关联 ref，不带估算标记', async () => {
  const out = []
  for await (const ev of captureCredits(() => fakeStream({ credit: 27 }))) out.push(ev)
  const usage = out.find((e) => e.type === 'usage')
  assert.ok(usage, '必须有 usage 事件')
  assert.equal(usage.usage.lingxiCredits, 27)
  assert.equal(typeof usage.usage.lingxiCreditRef, 'string')
  assert.ok(usage.usage.lingxiCreditRef.length > 10)
  assert.equal(usage.usage.lingxiCreditEstimated, undefined)
  // usage 必须在 finish 之前吐
  const iUsage = out.indexOf(usage)
  const iFinish = out.findIndex((e) => e.type === 'finish')
  assert.ok(iUsage < iFinish)
})

test('并发估算：usage 带 lingxiCreditEstimated=true，值仍保留', async () => {
  const out = []
  for await (const ev of captureCredits(() => fakeStream({ credit: 1.5, estimated: true }))) out.push(ev)
  const usage = out.find((e) => e.type === 'usage')
  assert.equal(usage.usage.lingxiCredits, 1.5)
  assert.equal(usage.usage.lingxiCreditEstimated, true)
})

test('没测出来：lingxiCredits=null，但 ref 仍在（供对账后补上）', async () => {
  const out = []
  for await (const ev of captureCredits(() => fakeStream({ credit: null, unpriced: true }))) out.push(ev)
  const usage = out.find((e) => e.type === 'usage')
  assert.equal(usage.usage.lingxiCredits, null)
  assert.equal(typeof usage.usage.lingxiCreditRef, 'string')
})

// ── 2026-12-23：宿主内部调用（purpose）也捕获；关联头带宿主会话 id 与用途 ──

import { withCreditCapture, withCreditHeader, creditContextOf, CREDIT_REQUEST_HEADER, CREDIT_SESSION_HEADER, CREDIT_PURPOSE_HEADER } from '../lib/credit-capture.js'

test('withCreditCapture：带 purpose 的调用也捕获，usage 里同样有 lingxiCredits/ref', async () => {
  const adapter = { stream: (options) => fakeStream({ credit: 13 }) }
  withCreditCapture(adapter)
  const out = []
  for await (const ev of adapter.stream({ sessionId: 'session-abc', purpose: 'timeline-report' })) out.push(ev)
  const usage = out.find((e) => e.type === 'usage')
  assert.equal(usage.usage.lingxiCredits, 13)
  assert.equal(typeof usage.usage.lingxiCreditRef, 'string')
})

test('withCreditCapture：没有 sessionId 的调用不捕获（透传原流）', async () => {
  const adapter = { stream: (options) => fakeStream({ credit: 13 }) }
  withCreditCapture(adapter)
  const out = []
  for await (const ev of adapter.stream({ purpose: 'session-title' })) out.push(ev)
  const usage = out.find((e) => e.type === 'usage')
  assert.equal(usage.usage.lingxiCredits, undefined)
  assert.equal(usage.usage.lingxiCreditRef, undefined)
})

test('withCreditCapture：prepareCall 路径同样按 sessionId 捕获并带 purpose', async () => {
  const adapter = { prepareCall: async () => ({ model: {}, stream: (options) => fakeStream({ credit: 2 }) }) }
  withCreditCapture(adapter)
  const call = await adapter.prepareCall('lingxi-http', 'x')
  const out = []
  for await (const ev of call.stream({ sessionId: 'session-abc', purpose: 'session-title' })) out.push(ev)
  const usage = out.find((e) => e.type === 'usage')
  assert.equal(usage.usage.lingxiCredits, 2)
})

test('withCreditHeader：请求头带 ref、宿主会话 id 与 purpose；无捕获上下文时什么头都不加', () => {
  assert.equal(currentCreditRequestId(), undefined)
  const base = { stream: (model, ctx, opts) => ({ model, opts }) }
  const api = withCreditHeader(base)
  // 在捕获上下文里调用（current.run 由 captureCredits 内部管理，这里直接借助 recordCredit 探针）
  // 通过 recordCredit 无法进入上下文，所以直接测无上下文：不加头
  const r0 = api.stream({ headers: { a: 'b' } }, {}, {})
  assert.deepEqual(r0.model.headers, { a: 'b' })

  // 进入一次捕获上下文：用 captureCredits 包一个会回调 withCreditHeader 的流
  let captured = null
  const probe = async function* () {
    const model = api.stream({ headers: { a: 'b' } }, {}, {})
    captured = model.model.headers
    yield { type: 'text', text: 'x' }
    yield { type: 'usage', usage: { input: 1, output: 1, totalTokens: 2 } }
    yield { type: 'finish', reason: 'stop' }
  }
  const adapter = { stream: () => probe() }
  withCreditCapture(adapter)
  // 用 options.purpose 触发内部调用；跑一遍
  // eslint-disable-next-line no-unused-vars
  const run = async () => { for await (const _ of adapter.stream({ sessionId: 'session-xyz', purpose: 'timeline-report' })) {} }
  return run().then(() => {
    assert.ok(captured, '应已调用到 withCreditHeader 包装的 api.stream')
    assert.equal(typeof captured[CREDIT_REQUEST_HEADER], 'string')
    assert.equal(captured[CREDIT_SESSION_HEADER], 'session-xyz')
    assert.equal(captured[CREDIT_PURPOSE_HEADER], 'timeline-report')
    assert.equal(captured.a, 'b')
    // creditContextOf 能解出来
    const ctx = creditContextOf({ headers: { [CREDIT_REQUEST_HEADER]: captured[CREDIT_REQUEST_HEADER], [CREDIT_SESSION_HEADER]: captured[CREDIT_SESSION_HEADER], [CREDIT_PURPOSE_HEADER]: captured[CREDIT_PURPOSE_HEADER] } })
    assert.deepEqual(ctx, { id: captured[CREDIT_REQUEST_HEADER], sessionId: 'session-xyz', purpose: 'timeline-report' })
    const plain = creditContextOf({ headers: { [CREDIT_REQUEST_HEADER]: 'id1' } })
    assert.equal(plain.purpose, null)
    assert.equal(plain.id, 'id1')
  })
})

