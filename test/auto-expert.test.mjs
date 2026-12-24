/**
 * 每日「专家模式对话」任务（daily_expert_mode，+50 智点）的离线测试。
 *
 * 重点验证：
 * 1. 通道选择：HTTP 云端专家优先；HTTP 失败/没点亮才轮到 RPC；只有 RPC 可用时只走 RPC；两者都没有时如实报错不落假记录
 * 2. 两个通道都开着也不冲突：同一账号同一天并发调用只发一次；已 claimable/claimed 不发对话只领取/跳过
 * 3. 本地单飞表：同 key 的并发调用复用同一个 Promise
 * 4. 云端专家流的协议形状：建 cowork_web 会话、WS user.input 带 expect_model=plan_pro / client_ingress=native / headers 在 data 层、解析 run.end
 *
 * 跑法：`node --test test/auto-expert.test.mjs`
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runDailyExpert, runCloudExpertChatOnce, fetchDailyExpertState, EXPERT_TASK_KEY, EXPERT_CLOUD_MODEL } from '../lib/auto-expert.js'

const cred = { ok: true, uid: '219197910', kso_sid: 'k', wps_sid: 'w' }
const day = '2026-12-24'

function tmpFile() {
  const dir = mkdtempSync(join(tmpdir(), 'lx-expert-'))
  return { file: join(dir, 'autoexpert.json'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** 造一个会按调用次数变化的上游任务状态桩；`afterChat` 让任务从 incomplete 变 claimable */
function makeStateStub(initial = 'incomplete') {
  const s = { status: initial, calls: 0 }
  s.fetch = async () => {
    s.calls++
    return { task: { taskKey: EXPERT_TASK_KEY, status: s.status, rewardAmount: 50, periodKey: '20261224' }, milestone: { consecutiveDays: 3 } }
  }
  return s
}

test('两通道都可用：走 HTTP 云端专家，成功后不再碰 RPC（优先走 HTTP）', async () => {
  const t = tmpFile()
  try {
    const state = makeStateStub('incomplete')
    const calls = { http: 0, rpc: 0, claim: 0 }
    const r = await runDailyExpert(cred, {
      date: day,
      accountId: 'u1',
      stateFile: t.file,
      rpc: { ensureReady: async () => {} },
      http: true,
      fetchState: async () => {
        const v = await state.fetch()
        return v
      },
      cloudChat: async () => {
        calls.http++
        state.status = 'claimable'
        return { reply: '你好', usage: { total_tokens: 100 }, creditConsumed: 1, transport: 'http' }
      },
      rpcChat: async () => {
        calls.rpc++
        return { reply: '', usage: null, creditConsumed: 2, transport: 'rpc' }
      },
      claim: async (c, target) => {
        calls.claim++
        assert.equal(target.taskKey, EXPERT_TASK_KEY)
        state.status = 'claimed'
        return { ok: true, rewardAmount: 50 }
      },
      pollMs: 1,
      pollTimes: 2,
    })
    assert.equal(r.ok, true)
    assert.equal(r.claimed, true)
    assert.equal(r.reward, 50)
    assert.equal(r.via, 'http')
    assert.equal(r.cost, 1)
    assert.deepEqual(calls, { http: 1, rpc: 0, claim: 1 })
    const saved = JSON.parse(readFileSync(t.file, 'utf8'))
    assert.equal(saved.days[day].u1.via, 'http')
    assert.equal(saved.days[day].u1.claimed, true)
  } finally {
    t.cleanup()
  }
})

test('HTTP 云端专家失败：回退到 RPC 并成功领取', async () => {
  const t = tmpFile()
  try {
    const state = makeStateStub('incomplete')
    const calls = { http: 0, rpc: 0 }
    const r = await runDailyExpert(cred, {
      date: day,
      accountId: 'u1',
      stateFile: t.file,
      rpc: { ensureReady: async () => {} },
      fetchState: () => state.fetch(),
      cloudChat: async () => {
        calls.http++
        throw new Error('WebSocket 握手失败')
      },
      rpcChat: async () => {
        calls.rpc++
        state.status = 'claimable'
        return { reply: 'ok', usage: { total_tokens: 3 }, creditConsumed: 2, transport: 'rpc' }
      },
      claim: async () => {
        state.status = 'claimed'
        return { ok: true, rewardAmount: 50 }
      },
      pollMs: 1,
      pollTimes: 2,
    })
    assert.equal(r.ok, true)
    assert.equal(r.claimed, true)
    assert.equal(r.via, 'rpc')
    assert.equal(r.cost, 2)
    assert.deepEqual(calls, { http: 1, rpc: 1 })
  } finally {
    t.cleanup()
  }
})

test('HTTP 云端专家回了话但任务没点亮：继续用 RPC 兜底，成功即停', async () => {
  const t = tmpFile()
  try {
    const state = makeStateStub('incomplete')
    const calls = { http: 0, rpc: 0 }
    const r = await runDailyExpert(cred, {
      date: day,
      accountId: 'u1',
      stateFile: t.file,
      rpc: { ensureReady: async () => {} },
      fetchState: () => state.fetch(),
      cloudChat: async () => {
        calls.http++
        return { reply: '嗯', usage: { total_tokens: 5 }, creditConsumed: 1, transport: 'http' }
      },
      rpcChat: async () => {
        calls.rpc++
        state.status = 'claimable'
        return { reply: 'ok', usage: { total_tokens: 3 }, creditConsumed: 2, transport: 'rpc' }
      },
      claim: async () => {
        state.status = 'claimed'
        return { ok: true, rewardAmount: 50 }
      },
      pollMs: 1,
      pollTimes: 2,
    })
    assert.equal(r.ok, true)
    assert.equal(r.via, 'rpc')
    assert.deepEqual(calls, { http: 1, rpc: 1 })
  } finally {
    t.cleanup()
  }
})

test('只有 RPC 可用（HTTP 关闭或不可用）时只走 RPC', async () => {
  const t = tmpFile()
  try {
    for (const variant of [{ http: false }, { httpAvailable: false }]) {
      const state = makeStateStub('incomplete')
      const calls = { http: 0, rpc: 0 }
      const r = await runDailyExpert(cred, {
        date: day,
        accountId: 'u' + Math.random(),
        stateFile: t.file,
        rpc: { ensureReady: async () => {} },
        ...variant,
        fetchState: () => state.fetch(),
        cloudChat: async () => {
          calls.http++
          throw new Error('不应被调用')
        },
        rpcChat: async () => {
          calls.rpc++
          state.status = 'claimable'
          return { reply: 'ok', usage: null, creditConsumed: 2, transport: 'rpc' }
        },
        claim: async () => {
          state.status = 'claimed'
          return { ok: true, rewardAmount: 50 }
        },
        pollMs: 1,
        pollTimes: 1,
      })
      assert.equal(r.ok, true, JSON.stringify(variant))
      assert.equal(r.via, 'rpc')
      assert.deepEqual(calls, { http: 0, rpc: 1 })
    }
  } finally {
    t.cleanup()
  }
})

test('两个通道都不可用：如实报错，不落成功记录', async () => {
  const t = tmpFile()
  try {
    const r = await runDailyExpert(cred, { date: day, accountId: 'u1', stateFile: t.file, http: false, httpAvailable: false })
    assert.equal(r.ok, false)
    assert.match(r.error, /通道都不可用/)
    const saved = JSON.parse(readFileSync(t.file, 'utf8'))
    assert.equal(saved.days[day].u1.ok, false)
  } finally {
    t.cleanup()
  }
})

test('上游已经 claimable：只领奖励，不发任何对话（即使两通道都开着）', async () => {
  const t = tmpFile()
  try {
    const state = makeStateStub('claimable')
    const calls = { http: 0, rpc: 0, claim: 0 }
    const r = await runDailyExpert(cred, {
      date: day,
      accountId: 'u1',
      stateFile: t.file,
      rpc: { ensureReady: async () => { throw new Error('不应 ensureReady') } },
      fetchState: () => state.fetch(),
      cloudChat: async () => { calls.http++; return {} },
      rpcChat: async () => { calls.rpc++; return {} },
      claim: async () => { calls.claim++; state.status = 'claimed'; return { ok: true, rewardAmount: 50 } },
      pollMs: 1,
      pollTimes: 1,
    })
    assert.equal(r.ok, true)
    assert.equal(r.claimed, true)
    assert.deepEqual(calls, { http: 0, rpc: 0, claim: 1 })
  } finally {
    t.cleanup()
  }
})

test('上游已经 claimed：跳过且不发请求', async () => {
  const t = tmpFile()
  try {
    const state = makeStateStub('claimed')
    const calls = { http: 0, rpc: 0 }
    const r = await runDailyExpert(cred, {
      date: day,
      accountId: 'u1',
      stateFile: t.file,
      rpc: {},
      fetchState: () => state.fetch(),
      cloudChat: async () => { calls.http++; return {} },
      rpcChat: async () => { calls.rpc++; return {} },
    })
    assert.equal(r.ok, true)
    assert.equal(r.skipped, true)
    assert.equal(r.reason, 'already-claimed')
    assert.deepEqual(calls, { http: 0, rpc: 0 })
  } finally {
    t.cleanup()
  }
})

test('本地已有成功记录（非 force）：直接跳过，不打任何请求', async () => {
  const t = tmpFile()
  try {
    const first = await runDailyExpert(cred, {
      date: day,
      accountId: 'u1',
      stateFile: t.file,
      rpc: {},
      fetchState: async () => ({ task: { taskKey: EXPERT_TASK_KEY, status: 'claimable', rewardAmount: 50 }, milestone: {} }),
      claim: async () => ({ ok: true, rewardAmount: 50 }),
      cloudChat: async () => { throw new Error('不应调用') },
      rpcChat: async () => { throw new Error('不应调用') },
    })
    assert.equal(first.claimed, true)
    let touched = 0
    const second = await runDailyExpert(cred, {
      date: day,
      accountId: 'u1',
      stateFile: t.file,
      rpc: {},
      fetchState: async () => { touched++; return null },
    })
    assert.equal(second.skipped, true)
    assert.equal(second.reason, 'already')
    assert.equal(touched, 0)
  } finally {
    t.cleanup()
  }
})

test('两个通道都开着时并发触发两次：只发出一次专家对话（单飞）', async () => {
  const t = tmpFile()
  try {
    const state = makeStateStub('incomplete')
    const calls = { http: 0, rpc: 0, claim: 0 }
    const opts = {
      date: day,
      accountId: 'u1',
      stateFile: t.file,
      rpc: { ensureReady: async () => {} },
      fetchState: () => state.fetch(),
      cloudChat: async () => {
        calls.http++
        await new Promise((r) => setTimeout(r, 30))
        state.status = 'claimable'
        return { reply: 'hi', usage: null, creditConsumed: 1, transport: 'http' }
      },
      rpcChat: async () => { calls.rpc++; return { reply: '', usage: null, creditConsumed: 2, transport: 'rpc' } },
      claim: async () => { calls.claim++; state.status = 'claimed'; return { ok: true, rewardAmount: 50 } },
      pollMs: 1,
      pollTimes: 1,
    }
    const [a, b] = await Promise.all([runDailyExpert(cred, opts), runDailyExpert(cred, opts)])
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    assert.equal(calls.http, 1, 'HTTP 只应发一次')
    assert.equal(calls.rpc, 0)
    assert.equal(calls.claim, 1)
  } finally {
    t.cleanup()
  }
})

test('单飞按 uid 合并：定时任务传 accountId、手动入口传别的 accountId 但同一 uid → 只发一次', async () => {
  const t = tmpFile()
  try {
    const state = makeStateStub('incomplete')
    let httpCalls = 0
    const common = {
      date: day,
      stateFile: t.file,
      rpc: {},
      fetchState: () => state.fetch(),
      cloudChat: async () => {
        httpCalls++
        await new Promise((r) => setTimeout(r, 20))
        state.status = 'claimable'
        return { reply: 'ok', usage: null, creditConsumed: 1, transport: 'http' }
      },
      claim: async () => { state.status = 'claimed'; return { ok: true, rewardAmount: 50 } },
      pollMs: 1,
      pollTimes: 1,
    }
    const [a, b] = await Promise.all([
      runDailyExpert(cred, { ...common, accountId: 'acc-a' }),
      runDailyExpert(cred, { ...common, accountId: 'acc-b' }),
    ])
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    assert.equal(httpCalls, 1)
  } finally {
    t.cleanup()
  }
})

test('单飞是同一账号同一天；不同账号互不影响', async () => {
  const t = tmpFile()
  try {
    const mk = (id) => {
      const state = makeStateStub('incomplete')
      return runDailyExpert({ ...cred, uid: id }, {
        date: day,
        accountId: id,
        stateFile: t.file,
        rpc: {},
        fetchState: () => state.fetch(),
        cloudChat: async () => { state.status = 'claimable'; return { reply: 'x', usage: null, creditConsumed: 1, transport: 'http' } },
        claim: async () => { state.status = 'claimed'; return { ok: true, rewardAmount: 50 } },
        pollMs: 1,
        pollTimes: 1,
      })
    }
    const [a, b] = await Promise.all([mk('u1'), mk('u2')])
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    const saved = JSON.parse(readFileSync(t.file, 'utf8'))
    assert.equal(saved.days[day].u1.claimed, true)
    assert.equal(saved.days[day].u2.claimed, true)
  } finally {
    t.cleanup()
  }
})

test('npx技能：runCloudExpertChatOnce 发的是官方云端专家形状（建 cowork_web 会话 → WS plan_pro/native → run.end → DELETE）', async () => {
  const sent = []
  const deleted = []
  const fetchStub = async (url, init) => {
    sent.push({ url, method: init?.method, body: init?.body, headers: init?.headers })
    if (url.endsWith('/api/aioffice/v1/cowork/sessions')) {
      return { ok: true, status: 200, json: async () => ({ result: 'ok', data: { session_id: 'sid-123' } }) }
    }
    if (init?.method === 'DELETE') {
      deleted.push(url)
      return { ok: true, status: 200, json: async () => ({}) }
    }
    throw new Error('unexpected fetch ' + url)
  }
  let wsUrl = ''
  let wsHeaders = null
  let sentFrame = null
  const connectStub = (url, opts) => {
    wsUrl = url
    wsHeaders = opts.headers
    const handle = {
      send(text) {
        sentFrame = JSON.parse(text)
        // 模拟服务端回包
        queueMicrotask(() => {
          opts.onMessage(JSON.stringify({ event: 'run.start', data: { id: 'r1' } }))
          opts.onMessage(JSON.stringify({ event: 'component.content', data: { type: 'c_text', delta: '你好' } }))
          opts.onMessage(JSON.stringify({ event: 'component.end', data: { type: 'c_token_usage', full_content: { usage: { input_tokens: 100, output_tokens: 2, total_tokens: 102 } } } }))
          opts.onMessage(JSON.stringify({ event: 'run.end', data: { id: 'r1', credit_consumed: 1 } }))
        })
      },
      destroy() {},
    }
    queueMicrotask(() => opts.onOpen())
    return handle
  }
  const r = await runCloudExpertChatOnce(cred, { fetch: fetchStub, connectWebSocket: connectStub, timeoutMs: 5000 })
  // 建会话请求
  const create = sent.find((x) => x.url.endsWith('/api/aioffice/v1/cowork/sessions'))
  assert.ok(create, '应 POST /api/aioffice/v1/cowork/sessions')
  assert.deepEqual(JSON.parse(create.body), { session_type: 'cowork_web' })
  assert.match(create.headers.Cookie, /kso_sid=k; wps_sid=w; uid=219197910/)
  // WS 地址与头
  assert.equal(wsUrl, 'wss://lingxi.wps.cn/api/aioffice/v1/cowork/sessions/sid-123/sandbox/completions/ws')
  assert.match(wsHeaders.Cookie, /kso_sid=k/)
  assert.equal(wsHeaders['x-kso-app-name'], 'win-lingxi-desktop')
  assert.equal(wsHeaders['x-kso-device-id'], create.headers.Cookie.match(/x-kso-device-id=([0-9a-f]+)/)[1])
  // 发的帧形状
  assert.equal(sentFrame.event, 'user.input')
  assert.equal(sentFrame.data.agent_input.text, '好')
  assert.equal(sentFrame.data.agent_input.expect_model, EXPERT_CLOUD_MODEL)
  assert.equal(sentFrame.data.agent_input.expect_model, 'plan_pro')
  assert.equal(sentFrame.data.agent_input.current_mode, 'agent')
  assert.equal(sentFrame.data.agent_input.client_ingress, 'native')
  assert.equal(sentFrame.data.agent_input.permission_mode, 'default')
  assert.deepEqual(sentFrame.data.headers, { client_type: 'lingxi_claw', open_position: 'clawapp' })
  // 返回值
  assert.equal(r.transport, 'http')
  assert.equal(r.reply, '你好')
  assert.equal(r.creditConsumed, 1)
  assert.deepEqual(r.usage, { input_tokens: 100, output_tokens: 2, total_tokens: 102 })
  assert.equal(r.sessionId, 'sid-123')
  // 清理会话
  assert.deepEqual(deleted, ['https://lingxi.wps.cn/api/public/v1/sessions/sid-123'])
})

test('云端专家：流里报 error 事件/timeout 时抛错且仍尝试 DELETE 清理', async () => {
  const deleted = []
  const fetchStub = async (url, init) => {
    if (url.endsWith('/api/aioffice/v1/cowork/sessions')) return { ok: true, status: 200, json: async () => ({ result: 'ok', data: { session_id: 'sid-9' } }) }
    if (init?.method === 'DELETE') { deleted.push(url); return { ok: true, status: 200 } }
    throw new Error('unexpected')
  }
  const connectStub = (url, opts) => {
    const handle = { send() { queueMicrotask(() => opts.onMessage(JSON.stringify({ event: 'error', data: { message: 'boom' } }))) }, destroy() {} }
    queueMicrotask(() => opts.onOpen())
    return handle
  }
  await assert.rejects(() => runCloudExpertChatOnce(cred, { fetch: fetchStub, connectWebSocket: connectStub, timeoutMs: 5000 }), /云端专家流报错/)
  assert.deepEqual(deleted, ['https://lingxi.wps.cn/api/public/v1/sessions/sid-9'])
})

test('fetchDailyExpertState：成长计划里取 daily_expert_mode 与连续活跃里程碑', async () => {
  const prevFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        result: 'ok',
        v7code: 0,
        data: {
          login_reward: [],
          tasks: [{ task_key: 'daily_expert_mode', status: 'claimable', reward_amount: 50, period_key: '20261224' }],
          milestones: [{ task_key: 'expert_dialogue_milestone', consecutive_days: 4, today_completed: true, nodes: [] }],
        },
      }),
  })
  try {
    const s = await fetchDailyExpertState(cred)
    assert.equal(s.task.status, 'claimable')
    assert.equal(s.done, true)
    assert.equal(s.claimed, false)
    assert.equal(s.milestone.consecutiveDays, 4)
  } finally {
    globalThis.fetch = prevFetch
  }
})
