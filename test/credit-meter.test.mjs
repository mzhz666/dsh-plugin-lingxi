/**
 * 智点实时计量 + 延迟对账（credit-meter）的离线测试。
 *
 * 背景（2026-12-22 实测）：
 *   - `credits/transaction/list/v2` 对以 tool_calls 结束的步骤约 10 分钟后才可见
 *   - `credits/balance` 的 total_balance 在流结束后约 100ms 已扣，差值 = 最终 task_consumed
 * 所以：实时值用余额差，约 10 分钟后用账单按 session_id + run_id 校正。
 *
 * 跑法：`node --test test/credit-meter.test.mjs`
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createCreditMeter } from '../lib/credit-meter.js'

function setup(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lx-credit-meter-'))
  const dataFile = join(dir, 'credits.json')
  const clock = { t: 1_700_000_000_000 }
  const state = {
    balance: opts.balance ?? 1000,
    uid: opts.uid ?? 'u1',
    ledger: opts.ledger ?? [],
    balanceCalls: 0,
    ledgerCalls: 0,
    /** 每次 readBalance 之前要执行的钩子（模拟余额变化 / 延迟落账） */
    onBalance: opts.onBalance ?? null,
  }
  const meter = createCreditMeter({
    dataFile,
    logger: { info() {}, warn() {}, error() {} },
    verbose: false,
    now: () => clock.t,
    sleep: async () => {},
    tuning: {
      autoTimer: false,
      firstCheckDelayMs: opts.firstCheckDelayMs ?? 10 * 60_000,
      retryDelaysMs: opts.retryDelaysMs ?? [60_000, 120_000],
      maxReconcileAgeMs: opts.maxReconcileAgeMs ?? 45 * 60_000,
      balanceRetryDelaysMs: opts.balanceRetryDelaysMs ?? [100, 100, 100],
      ...(opts.tuning ?? {}),
    },
    io: {
      readBalance: async () => {
        state.balanceCalls++
        if (state.onBalance) await state.onBalance(state)
        return { uid: state.uid, balance: state.balance }
      },
      readLedger: async () => {
        state.ledgerCalls++
        return state.ledger
      },
      currentUid: () => state.uid,
    },
  })
  const cleanup = () => {
    meter.dispose()
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
  return { meter, state, clock, dataFile, cleanup }
}

test('顺序请求：每次用余额差拿到精确值，并落对账记录', async () => {
  const { meter, state, clock, dataFile, cleanup } = setup()
  try {
    // 第 1 次：领 run 时上游返回 balance=1000
    const t1 = await meter.begin({ uid: 'u1', ref: 'ref-1', sessionId: 's1', runId: 'r1', display: true, balance: 1000 })
    assert.equal(state.balanceCalls, 0, '有新鲜余额快照时 begin 不应额外打余额')
    state.balance = 1000 - 27 // 模型调用扣了 27
    const o1 = await meter.settle(t1)
    assert.deepEqual(o1, { credits: 27, estimated: false, unresolved: false })

    // 第 2 次：紧跟着的另一步
    clock.t += 1000
    const t2 = await meter.begin({ uid: 'u1', ref: 'ref-2', sessionId: 's2', runId: 'r2', display: true, balance: state.balance })
    state.balance -= 2
    const o2 = await meter.settle(t2)
    assert.deepEqual(o2, { credits: 2, estimated: false, unresolved: false })

    const saved = JSON.parse(readFileSync(dataFile, 'utf8'))
    assert.equal(saved.records.length, 2)
    assert.equal(saved.records[0].ref, 'ref-1')
    assert.equal(saved.records[0].live, 27)
    assert.equal(saved.records[0].settled, false)
    assert.equal(saved.records[0].sessionId, 's1')
    assert.equal(saved.records[0].runId, 'r1')
    assert.equal(saved.records[1].live, 2)
  } finally {
    cleanup()
  }
})

test('内部调用（display=false）照常参与计量但不落对账记录', async () => {
  const { meter, state, dataFile, cleanup } = setup()
  const readRecords = () => {
    try {
      return JSON.parse(readFileSync(dataFile, 'utf8')).records
    } catch {
      return []
    }
  }
  try {
    const t1 = await meter.begin({ uid: 'u1', ref: null, sessionId: 's1', runId: 'r1', display: false, balance: 1000 })
    state.balance -= 1 // 例如标题生成
    const o1 = await meter.settle(t1)
    assert.equal(o1.credits, 1)
    assert.deepEqual(readRecords(), [])

    const t2 = await meter.begin({ uid: 'u1', ref: 'ref-2', sessionId: 's2', runId: 'r2', display: true, balance: state.balance })
    state.balance -= 5
    await meter.settle(t2)
    const records = readRecords()
    assert.equal(records.length, 1)
    assert.equal(records[0].live, 5)
  } finally {
    cleanup()
  }
})

test('并发同时结束：余额差被均分并标估算，等账单校正', async () => {
  const { meter, state, cleanup } = setup({ firstCheckDelayMs: 600_000 })
  try {
    // A 在途时 B 也进来；两者几乎同时结束，只看到一次余额下降 3
    const tA = await meter.begin({ uid: 'u1', ref: 'A', sessionId: 'sA', runId: 'rA', display: true, balance: 1000 })
    const tB = await meter.begin({ uid: 'u1', ref: 'B', sessionId: 'sB', runId: 'rB', display: true, balance: 900 })
    assert.equal(state.balanceCalls, 0, '在途时 B 的 begin 不应覆盖基线')
    state.balance = 997 // 两次共扣 3
    const [oA, oB] = await Promise.all([meter.settle(tA), meter.settle(tB)])
    assert.equal(oA.credits, 1.5)
    assert.equal(oB.credits, 1.5)
    assert.equal(oA.estimated, true)
    assert.equal(oB.estimated, true)
  } finally {
    cleanup()
  }
})

test('采样时余额还没落账：重试直到差值出现', async () => {
  let n = 0
  const { meter, state, cleanup } = setup({
    onBalance: async (s) => {
      n++
      // 前两次采样余额没变，第三次才扣
      if (n === 3) s.balance = 1000 - 1
    },
  })
  try {
    const t = await meter.begin({ uid: 'u1', ref: 'ref', sessionId: 's', runId: 'r', display: true, balance: 1000 })
    const o = await meter.settle(t)
    assert.equal(o.credits, 1)
    assert.equal(o.estimated, false)
    assert.equal(state.balanceCalls, 3)
  } finally {
    cleanup()
  }
})

test('余额增加（签到/充值）不被当成负消耗', async () => {
  let n = 0
  const { meter, state, cleanup } = setup({
    onBalance: async (s) => {
      n++
      if (n === 1) s.balance = 1100 // 第一次采样前余额反而涨了
      if (n === 2) s.balance = 1100 - 4 // 真正扣费
    },
  })
  try {
    const t = await meter.begin({ uid: 'u1', ref: 'ref', sessionId: 's', runId: 'r', display: true, balance: 1000 })
    const o = await meter.settle(t)
    assert.equal(o.credits, 4)
  } finally {
    cleanup()
  }
})

test('对账：约 10 分钟后按 session_id + run_id 取 task_consumed 覆盖估算值', async () => {
  const { meter, state, clock, cleanup } = setup({
    firstCheckDelayMs: 600_000,
    ledger: [
      // 别的会话，不能串
      { session_id: 'sX', action_id: 'rX', task_consumed: 9, type: 'expense' },
      { session_id: 'sA', action_id: 'rOther', task_consumed: 8, type: 'expense' },
      // 正确的记录（同 session + 同 action_id/run_id）
      { session_id: 'sA', action_id: 'rA', task_consumed: 27, actual_deducted: 27, amount: -27, type: 'expense' },
    ],
  })
  try {
    const t = await meter.begin({ uid: 'u1', ref: 'A', sessionId: 'sA', runId: 'rA', display: true, balance: 1000 })
    state.balance = 998.5
    const o = await meter.settle(t)
    assert.equal(o.credits, 1.5)
    assert.equal(o.estimated, false, '单个 participant 不算估算（但值仍以账单为准）')

    // 刚结束：还没到检查时间，tick 不该打账单
    await meter.tick()
    assert.equal(state.ledgerCalls, 0)
    assert.equal(meter.status(['A']).A.settled, false)
    assert.equal(meter.status(['A']).A.live, 1.5)

    clock.t += 600_001
    await meter.tick()
    assert.equal(state.ledgerCalls, 1)
    const st = meter.status(['A']).A
    assert.equal(st.settled, true)
    assert.equal(st.credits, 27, '账单权威值必须覆盖实时估算值')
    assert.equal(st.live, 1.5, '实时值仍可查（对照用）')
  } finally {
    cleanup()
  }
})

test('对账未命中：记录重试次数并排下一次检查；超龄后放弃', async () => {
  const { meter, state, clock, cleanup } = setup({
    firstCheckDelayMs: 1000,
    retryDelaysMs: [500, 1000],
    maxReconcileAgeMs: 5000,
    ledger: [],
  })
  try {
    const t = await meter.begin({ uid: 'u1', ref: 'A', sessionId: 'sA', runId: 'rA', display: true, balance: 1000 })
    state.balance = 1000 - 1
    await meter.settle(t)

    clock.t += 1001
    await meter.tick()
    assert.equal(state.ledgerCalls, 1)
    const st1 = meter.status(['A']).A
    assert.equal(st1.settled, false)
    assert.equal(st1.gaveUp, false)

    // 未到下一次检查时间：不再打账单
    clock.t += 100
    await meter.tick()
    assert.equal(state.ledgerCalls, 1)

    // 到点再查，仍未命中
    clock.t += 500
    await meter.tick()
    assert.equal(state.ledgerCalls, 2)
    assert.equal(meter.status(['A']).A.settled, false)

    // 超龄：放弃
    clock.t += 6000
    await meter.tick()
    assert.equal(meter.status(['A']).A.gaveUp, true)
  } finally {
    cleanup()
  }
})

test('对账成功后会落盘；重建 meter 仍能查到结算结果', async () => {
  const first = setup({
    firstCheckDelayMs: 1000,
    ledger: [{ session_id: 'sA', action_id: 'rA', task_consumed: 2, type: 'expense' }],
  })
  try {
    const t = await first.meter.begin({ uid: 'u1', ref: 'A', sessionId: 'sA', runId: 'rA', display: true, balance: 1000 })
    first.state.balance -= 2
    await first.meter.settle(t)
    first.clock.t += 1001
    await first.meter.tick()
    assert.equal(first.meter.status(['A']).A.settled, true)

    // 重建（模拟 DSH 重启）
    const again = createCreditMeter({
      dataFile: first.dataFile,
      logger: { info() {}, warn() {} },
      tuning: { autoTimer: false },
      io: { readBalance: async () => null, readLedger: async () => [], currentUid: () => 'u1' },
    })
    const st = again.status(['A']).A
    assert.equal(st.settled, true)
    assert.equal(st.credits, 2)
    again.dispose()
  } finally {
    first.cleanup()
  }
})

test('归属：外部（无 participant）扣费不会算到下一个请求头上', async () => {
  const { meter, state, cleanup } = setup()
  try {
    // 请求开始前，别人（如官方客户端）扣了 7；但我们的 begin 带了新鲜的 run 余额 993
    const t = await meter.begin({ uid: 'u1', ref: 'A', sessionId: 'sA', runId: 'rA', display: true, balance: 993 })
    state.balance = 993 - 2
    const o = await meter.settle(t)
    assert.equal(o.credits, 2, '基线来自本次 run 的余额快照，外部旧扣费不混入')
  } finally {
    cleanup()
  }
})

test('归属：过期的 run 余额快照不会把中间结算的扣费算到自己头上', async () => {
  const { meter, state, cleanup } = setup()
  try {
    // 第一次请求扣 1，基线变成 999
    const t0 = await meter.begin({ uid: 'u1', ref: 'X', sessionId: 'sX', runId: 'rX', display: true, balance: 1000 })
    state.balance = 999
    await meter.settle(t0)
    // 第二个请求领 run 时快照还是 1000（发生在第一笔扣费之前），现在才 begin
    state.balance = 999 - 4
    const t = await meter.begin({ uid: 'u1', ref: 'A', sessionId: 'sA', runId: 'rA', display: true, balance: 1000 })
    const o = await meter.settle(t)
    assert.equal(o.credits, 4, '不能把第一笔 1 智点算进本次')
  } finally {
    cleanup()
  }
})

test('discard：非 200 的请求不落对账、不污染下一个请求', async () => {
  const { meter, state, dataFile, cleanup } = setup()
  try {
    const t1 = await meter.begin({ uid: 'u1', ref: 'bad', sessionId: 's1', runId: 'r1', display: true, balance: 1000 })
    meter.discard(t1)
    // discard 后 active 归零 → 下一次 begin 可用新鲜余额快照做基线
    const t2 = await meter.begin({ uid: 'u1', ref: 'ok', sessionId: 's2', runId: 'r2', display: true, balance: 998 })
    state.balance = 998 - 3
    const o2 = await meter.settle(t2)
    assert.equal(o2.credits, 3)
    const saved = JSON.parse(readFileSync(dataFile, 'utf8'))
    assert.equal(saved.records.length, 1)
    assert.equal(saved.records[0].ref, 'ok')
  } finally {
    cleanup()
  }
})

test('没有基线时 begin 会补采一次余额，但 settle 仍不误报', async () => {
  const { meter, state, cleanup } = setup()
  try {
    // 不传 balance：begin 自己采一次基线
    const t = await meter.begin({ uid: 'u1', ref: 'A', sessionId: 'sA', runId: 'rA', display: true })
    assert.equal(state.balanceCalls, 1)
    state.balance -= 6
    const o = await meter.settle(t)
    assert.equal(o.credits, 6)
  } finally {
    cleanup()
  }
})

// ── 宿主内部调用（标题/时间线/压缩…）的记账：2026-12-23 新增 ──

test('内部调用带 purpose：落成 kind=internal 记录，带宿主会话 id 与开始时间', async () => {
  const { meter, state, clock, dataFile, cleanup } = setup()
  try {
    const startedAt = clock.t
    const t = await meter.begin({
      uid: 'u1', ref: 'i1', sessionId: 'up1', runId: 'r1', display: false, balance: 1000,
      purpose: 'timeline-report', hostSessionId: 'session-abc', startedAt,
    })
    state.balance -= 13
    const o = await meter.settle(t)
    assert.deepEqual(o, { credits: 13, estimated: false, unresolved: false })
    const rec = JSON.parse(readFileSync(dataFile, 'utf8')).records[0]
    assert.equal(rec.kind, 'internal')
    assert.equal(rec.purpose, 'timeline-report')
    assert.equal(rec.hostSessionId, 'session-abc')
    assert.equal(rec.startedAt, startedAt)
    assert.equal(rec.live, 13)
    assert.equal(rec.settled, false)
    // status(refs) 不能把内部调用混进主步骤
    assert.deepEqual(meter.status(['i1']), {})
    // sessionStatus 按宿主会话返回（未对账前 settled=false、credits=null、live=13）
    const list = meter.sessionStatus('session-abc')
    assert.equal(list.length, 1)
    assert.equal(list[0].credits, null)
    assert.equal(list[0].live, 13)
    assert.equal(list[0].settled, false)
    assert.equal(list[0].purpose, 'timeline-report')
    assert.deepEqual(meter.sessionStatus('session-other'), [])
    assert.deepEqual(meter.sessionStatus(''), [])
  } finally {
    cleanup()
  }
})

test('内部调用照常对账：约 10 分钟后按 session_id + run_id 取 task_consumed', async () => {
  const { meter, state, clock, cleanup } = setup({
    firstCheckDelayMs: 1000,
    ledger: [
      { session_id: 'up1', action_id: 'r1', task_consumed: 13, type: 'expense' },
      { session_id: 'up2', action_id: 'r2', task_consumed: 1, type: 'expense' },
    ],
  })
  try {
    const t1 = await meter.begin({ uid: 'u1', ref: 'i1', sessionId: 'up1', runId: 'r1', display: false, balance: 1000, purpose: 'timeline-report', hostSessionId: 'hs', startedAt: clock.t })
    state.balance -= 13
    await meter.settle(t1)
    const t2 = await meter.begin({ uid: 'u1', ref: 'i2', sessionId: 'up2', runId: 'r2', display: false, balance: state.balance, purpose: 'session-title', hostSessionId: 'hs', startedAt: clock.t })
    state.balance -= 1
    await meter.settle(t2)
    clock.t += 1001
    await meter.tick()
    const list = meter.sessionStatus('hs')
    assert.equal(list.length, 2)
    assert.equal(list.find((x) => x.ref === 'i1').settled, true)
    assert.equal(list.find((x) => x.ref === 'i1').credits, 13)
    assert.equal(list.find((x) => x.ref === 'i1').live, 13)
    assert.equal(list.find((x) => x.ref === 'i2').credits, 1)
    assert.equal(list.find((x) => x.ref === 'i2').purpose, 'session-title')
  } finally {
    cleanup()
  }
})

test('内部调用与主步骤并发同时结束：均分估算后各自按账单校正；无 purpose 的普通步骤行为不变', async () => {
  const { meter, state, clock, cleanup } = setup({
    firstCheckDelayMs: 1000,
    ledger: [
      { session_id: 'sA', action_id: 'rA', task_consumed: 5, type: 'expense' },
      { session_id: 'upT', action_id: 'rT', task_consumed: 1, type: 'expense' },
    ],
  })
  try {
    const tA = await meter.begin({ uid: 'u1', ref: 'A', sessionId: 'sA', runId: 'rA', display: true, balance: 1000 })
    const tT = await meter.begin({ uid: 'u1', ref: 'T', sessionId: 'upT', runId: 'rT', display: false, balance: 900, purpose: 'session-title', hostSessionId: 'hs', startedAt: clock.t })
    state.balance = 994 // 共 6，均分 3/3
    const [oA, oT] = await Promise.all([meter.settle(tA), meter.settle(tT)])
    assert.equal(oA.credits, 3)
    assert.equal(oA.estimated, true)
    assert.equal(oT.credits, 3)
    assert.equal(oT.estimated, true)
    // 实时：主步骤显示约 3，内部调用实时 3（估算）
    assert.equal(meter.status(['A']).A.live, 3)
    assert.equal(meter.sessionStatus('hs')[0].estimated, true)
    clock.t += 1001
    await meter.tick()
    assert.equal(meter.status(['A']).A.credits, 5)
    assert.equal(meter.sessionStatus('hs')[0].credits, 1)
  } finally {
    cleanup()
  }
})

test('没有 purpose、display=false 的调用（测速 / 无从归属）仍不落记录', async () => {
  const { meter, state, dataFile, cleanup } = setup()
  try {
    const t = await meter.begin({ uid: 'u1', ref: 'p1', sessionId: 'sp', runId: 'rp', display: false, balance: 1000 })
    state.balance -= 2
    const o = await meter.settle(t)
    assert.equal(o.credits, 2)
    assert.deepEqual(meter.sessionStatus('hs'), [])
    let recs = []
    try { recs = JSON.parse(readFileSync(dataFile, 'utf8')).records } catch {}
    assert.equal(recs.length, 0)
  } finally {
    cleanup()
  }
})

test('重建 meter 后内部调用记录仍能从文件恢复并继续对账', async () => {
  const first = setup({ firstCheckDelayMs: 5000 })
  try {
    const t = await first.meter.begin({ uid: 'u1', ref: 'i1', sessionId: 'up1', runId: 'r1', display: false, balance: 1000, purpose: 'session-title', hostSessionId: 'hs', startedAt: first.clock.t - 10 })
    first.state.balance -= 1
    await first.meter.settle(t)
    const again = createCreditMeter({
      dataFile: first.dataFile,
      logger: { info() {}, warn() {} },
      now: () => first.clock.t,
      tuning: { autoTimer: false, firstCheckDelayMs: 5000 },
      io: { readBalance: async () => null, readLedger: async () => [{ session_id: 'up1', action_id: 'r1', task_consumed: 1, type: 'expense' }], currentUid: () => 'u1' },
    })
    try {
      const list = again.sessionStatus('hs')
      assert.equal(list.length, 1)
      assert.equal(list[0].purpose, 'session-title')
      assert.equal(list[0].settled, false)
      await again.tick() // 未到 nextCheckAt
      assert.equal(again.sessionStatus('hs')[0].settled, false)
      first.clock.t += 6000
      await again.tick()
      assert.equal(again.sessionStatus('hs')[0].settled, true)
      assert.equal(again.sessionStatus('hs')[0].credits, 1)
    } finally {
      again.dispose()
    }
  } finally {
    first.cleanup()
  }
})

/**
 * 极简端到端桩：用真实 http-chat + 真实 lingxi-http.run + 真实 credit-meter，
 * webServer 桩换成直接调用 handleHttpChat，上游 fetch 换成假响应。
 * 验证：带 purpose 的宿主内部调用一路传到最后，落成 kind:'internal' 记录。
 */
import { handleHttpChat } from '../lib/http-chat.js'
import { createLingxiHttp } from '../lib/lingxi-http.js'
import { EventEmitter } from 'node:events'

function fakeReq(headers, body) {
  const req = new EventEmitter()
  req.headers = headers
  req.method = 'POST'
  req.url = '/v1-http/chat/completions'
  return { req, body }
}
function fakeRes() {
  return {
    chunks: [],
    status: 0,
    headersSent: false,
    writableEnded: false,
    writeHead(code, h) { this.status = code; this.headersSent = true; return this },
    write(s) { this.chunks.push(String(s)); return true },
    end(s) { if (s !== undefined) this.chunks.push(String(s)); this.writableEnded = true; return this },
    on() {}, once() {}, emit() {},
  }
}

test('端到端（离线桩）：带 purpose 的内部调用经 http-chat → lingxi-http → meter，落成 kind=internal 并带宿主会话与发起时间', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lx-e2e-'))
  const dataFile = join(dir, 'credits.json')
  let balance = 1000
  const state = { deduct: 0, chats: 0, runs: 0 }
  const realFetch = globalThis.fetch
  const sse = (text) => [
    `data: ${JSON.stringify({ model: { name: 'fake' }, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`,
  ]
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    const method = init?.method ?? 'GET'
    if (u.endsWith('/api/public/v1/credits/balance')) return new Response(JSON.stringify({ result: 'ok', v7code: 0, data: { total_balance: balance } }), { status: 200 })
    if (u.endsWith('/api/aioffice/v1/cowork/sessions') && method === 'POST') return new Response(JSON.stringify({ result: 'ok', data: { session_id: 'up-sess-' + state.runs } }), { status: 200 })
    if (u.endsWith('/api/public/v1/credits/runs') && method === 'POST') {
      state.runs++
      return new Response(JSON.stringify({ result: 'ok', data: { run_id: 'up-run-' + state.runs, balance } }), { status: 200 })
    }
    if (u.endsWith('/api/public/v1/agent-runtime/chat/completions') && method === 'POST') {
      state.chats++
      balance -= state.deduct
      const frames = sse('ok')
      return new Response(new ReadableStream({ start(c) { for (const f of frames) c.enqueue(new TextEncoder().encode(f)); c.close() } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (method === 'DELETE') return new Response('{}', { status: 200 })
    return new Response('{}', { status: 200 })
  }
  try {
    const cred = { ok: true, uid: 'u1', kso_sid: 'k', wps_sid: 'w' }
    const client = createLingxiHttp({
      logger: { info() {}, warn() {} },
      verbose: false,
      getCredential: () => cred,
      creditMeter: { dataFile, tuning: { autoTimer: false, firstCheckDelayMs: 60_000 } },
    })
    const deps = { client, logger: { info() {}, warn() {} }, verbose: false, toolsEnabled: false, isToolAllowed: () => true, defaultMaxTokens: 4096 }

    // A. 主对话步骤（无 purpose）
    state.deduct = 5
    {
      const { req, body } = fakeReq({
        'x-dsh-lingxi-credit-request': 'ref-step-1',
        'x-dsh-lingxi-credit-session': encodeURIComponent('session-host-1'),
      }, { model: 'deepseek-v4.1-flash-1214', stream: false, messages: [{ role: 'user', content: 'hi' }] })
      const res = fakeRes()
      await handleHttpChat(req, res, body, deps)
      assert.equal(res.status, 200, '主步骤应 200: ' + res.chunks.join('').slice(0, 300))
    }
    // B. 宿主内部调用（时间线报告）：同会话，带 purpose
    state.deduct = 13
    {
      const { req, body } = fakeReq({
        'x-dsh-lingxi-credit-request': 'ref-internal-1',
        'x-dsh-lingxi-credit-session': encodeURIComponent('session-host-1'),
        'x-dsh-lingxi-credit-purpose': encodeURIComponent('timeline-report'),
      }, { model: 'deepseek-v4.1-flash-1214', stream: false, messages: [{ role: 'user', content: 'Write a Timeline report' }] })
      const res = fakeRes()
      await handleHttpChat(req, res, body, deps)
      assert.equal(res.status, 200, '内部调用应 200: ' + res.chunks.join('').slice(0, 300))
    }
    const saved = JSON.parse(readFileSync(dataFile, 'utf8')).records
    console.log('   E2E records:', saved.map((r) => `${r.ref}:${r.kind ?? 'step'}:${r.live}:${r.purpose ?? '-'}:${r.hostSessionId ?? '-'}`).join(' | '))
    assert.equal(state.chats, 2)
    const step = saved.find((r) => r.ref === 'ref-step-1')
    const internal = saved.find((r) => r.ref === 'ref-internal-1')
    assert.ok(step, '主步骤记录应存在')
    assert.equal(step.kind, undefined)
    assert.equal(step.live, 5)
    assert.ok(internal, '内部调用记录应存在')
    assert.equal(internal.kind, 'internal')
    assert.equal(internal.purpose, 'timeline-report')
    assert.equal(internal.hostSessionId, 'session-host-1')
    assert.equal(internal.live, 13)
    assert.equal(typeof internal.startedAt, 'number')
    assert.ok(internal.startedAt <= internal.at, '发起时间应不晚于落账时间')
    // sessionStatus 返回内部调用；status(refs) 不混入
    const st = client.creditMeter.sessionStatus('session-host-1')
    assert.equal(st.length, 1)
    assert.equal(st[0].ref, 'ref-internal-1')
    assert.equal(st[0].live, 13)
    assert.equal(st[0].purpose, 'timeline-report')
    assert.deepEqual(client.creditMeter.status(['ref-internal-1']), {})
    assert.equal(client.creditMeter.status(['ref-step-1'])['ref-step-1'].live, 5)
  } finally {
    globalThis.fetch = realFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

