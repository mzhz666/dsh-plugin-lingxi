/**
 * 第 2 层「真实对话探测」RPC 分支的离线测试：
 *   - lib/rpc-probe.js 的 probeChatWithRpc（注入假 RPC，不启动 lingxi.exe、不碰网络、不扣智点）
 *   - lib/index.js 的 POST /accounts/chat-probe 选路：只有 rpcEnabled === true 才走 RPC；默认 HTTP；未启用时显式 rpc → 400
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  probeChatWithRpc,
  RPC_PROBE_DEFAULT_MODEL,
  RPC_PROBE_PROMPT,
  RPC_PROBE_TIMEOUT_MS,
} from '../lib/rpc-probe.js'

const CRED = { ok: true, accountId: '111', uid: 'u-111', wps_sid: 'WPS-SID', kso_sid: 'KSO-SID' }

function makeFakeRpc(plan = {}) {
  const calls = []
  const rpc = {
    disposed: false,
    async ensureReady() {
      calls.push({ m: 'ensureReady' })
      if (plan.ensureReady) return plan.ensureReady()
      return { serverInfo: { name: 'fake-app-server', version: '0.0.0' }, capabilities: {} }
    },
    async openSession() {
      calls.push({ m: 'openSession' })
      if (plan.openSession) return plan.openSession()
      return 'sid-1'
    },
    async *run(sid, req) {
      calls.push({ m: 'run', sid, req })
      if (plan.run) yield* plan.run(sid, req)
    },
    async dropSession(sid) {
      calls.push({ m: 'dropSession', sid })
      if (plan.dropSession) return plan.dropSession(sid)
      return true
    },
    dispose() {
      calls.push({ m: 'dispose' })
      rpc.disposed = true
      if (plan.dispose) plan.dispose()
    },
  }
  return { rpc, calls }
}

function setup(plan = {}) {
  const { rpc, calls } = makeFakeRpc(plan)
  let sawOptions = null
  const createRpc = (o) => {
    sawOptions = o
    return rpc
  }
  return { rpc, calls, createRpc, getOptions: () => sawOptions }
}

async function* happyRun() {
  yield { type: 'reasoning', text: 'thinking...' }
  yield { type: 'text', text: 'O' }
  yield { type: 'text', text: 'K' }
  yield { type: 'usage', usage: { input_tokens: 12, output_tokens: 2, total_tokens: 14 } }
  yield { type: 'end', creditConsumed: 1, sessionCreditConsumed: 1, runId: 'run-1' }
}

test('probeChatWithRpc：成功路径 —— ensureReady → openSession → run(prompt/模型) → 收正文/usage/run.end → dropSession → dispose', async () => {
  const s = setup({ run: happyRun })
  const r = await probeChatWithRpc(CRED, { createRpc: s.createRpc })
  assert.equal(r.ok, true)
  assert.equal(r.kind, 'ok')
  assert.equal(r.via, 'rpc')
  assert.equal(r.model, 'hy4-flash')
  assert.equal(r.reply, 'OK')
  assert.equal(r.chunks, 2)
  assert.equal(r.outputTokens, 2)
  assert.equal(r.inputTokens, 12)
  assert.equal(r.creditConsumed, 1)
  assert.equal(r.runId, 'run-1')
  assert.equal(r.sessionId, 'sid-1')
  assert.equal(r.finishReason, null)
  assert.equal(r.cleaned, true)
  assert.equal(typeof r.firstTokenMs, 'number')
  assert.equal(typeof r.totalMs, 'number')
  assert.ok(r.totalMs >= r.firstTokenMs)
  assert.ok(r.elapsedMs >= 0)
  assert.match(r.summary, /RPC 对话成功/)
  assert.match(r.summary, /回复 "OK"/)
  assert.match(r.summary, /扣 1 智点/)
  assert.deepEqual(
    s.calls.map((c) => c.m),
    ['ensureReady', 'openSession', 'run', 'dropSession', 'dispose'],
  )
  const run = s.calls.find((c) => c.m === 'run')
  assert.equal(run.sid, 'sid-1')
  assert.equal(run.req.text, RPC_PROBE_PROMPT)
  assert.deepEqual(run.req.model, { provider: 'lingxi', model_name: 'hy4-flash' })
  assert.ok(run.req.signal && typeof run.req.signal.aborted === 'boolean')
  assert.equal(s.rpc.disposed, true)
  assert.equal(s.calls.find((c) => c.m === 'dropSession').sid, 'sid-1')
})

test('probeChatWithRpc：临时实例只认传入的账号凭据（getCredential 返回同一个 cred），不读全局当前账号', async () => {
  const s = setup({ run: happyRun })
  const cred2 = { ok: true, accountId: '222', uid: 'u-222', wps_sid: 'OTHER-WPS', kso_sid: 'OTHER-KSO' }
  const r = await probeChatWithRpc(cred2, { createRpc: s.createRpc })
  assert.equal(r.ok, true)
  const opts = s.getOptions()
  assert.equal(typeof opts.getCredential, 'function')
  assert.equal(opts.getCredential(), cred2)
  assert.equal(opts.getCredential().wps_sid, 'OTHER-WPS')
})

test('probeChatWithRpc：自定义 model / prompt；usage 的 prompt_tokens/completion_tokens 也能读', async () => {
  const s = setup({
    run: async function* () {
      yield { type: 'text', text: 'OK' }
      yield { type: 'usage', usage: { prompt_tokens: 7, completion_tokens: 1, total_tokens: 8 } }
      yield { type: 'end', creditConsumed: null, runId: 'run-2' }
    },
  })
  const r = await probeChatWithRpc(CRED, { createRpc: s.createRpc, model: 'hy4', prompt: 'just reply OK' })
  assert.equal(r.ok, true)
  assert.equal(r.model, 'hy4')
  assert.equal(r.inputTokens, 7)
  assert.equal(r.outputTokens, 1)
  assert.equal(r.creditConsumed, null)
  assert.match(r.summary, /RPC 对话成功 · hy4 /)
  assert.doesNotMatch(r.summary, /扣 .* 智点/)
  const run = s.calls.find((c) => c.m === 'run')
  assert.equal(run.req.text, 'just reply OK')
  assert.deepEqual(run.req.model, { provider: 'lingxi', model_name: 'hy4' })
})

test('probeChatWithRpc：凭据无效 / 缺 wps_sid → auth；不创建 RPC 实例', async () => {
  let created = 0
  const createRpc = () => {
    created++
    return makeFakeRpc().rpc
  }
  const a = await probeChatWithRpc({ ok: false, message: '已过期' }, { createRpc })
  assert.equal(a.ok, false)
  assert.equal(a.kind, 'auth')
  assert.match(a.summary, /灵犀登录态不可用：已过期/)
  const b = await probeChatWithRpc({ ok: true, uid: 'u' }, { createRpc })
  assert.equal(b.ok, false)
  assert.equal(b.kind, 'auth')
  assert.match(b.summary, /缺少 wps_sid/)
  assert.equal(created, 0)
})

test('probeChatWithRpc：握手失败（没装客户端 / 登录失败）→ unavailable；不建会话、不 dispose 空引用崩溃（有 dispose）', async () => {
  const s = setup({
    ensureReady: () => {
      throw new Error('未找到灵犀本地服务 lingxi.exe')
    },
  })
  const r = await probeChatWithRpc(CRED, { createRpc: s.createRpc })
  assert.equal(r.ok, false)
  assert.equal(r.kind, 'unavailable')
  assert.match(r.summary, /^RPC 通道未就绪：未找到灵犀本地服务/)
  assert.equal(r.cleaned, null)
  assert.equal(r.sessionId, null)
  assert.deepEqual(
    s.calls.map((c) => c.m),
    ['ensureReady', 'dispose'],
  )
  assert.equal(s.rpc.disposed, true)
})

test('probeChatWithRpc：握手超时 → timeout（含清理 dispose，cleaned=null）', async () => {
  const s = setup({ ensureReady: () => new Promise(() => {}) })
  const r = await probeChatWithRpc(CRED, { createRpc: s.createRpc, timeoutMs: 30 })
  assert.equal(r.ok, false)
  assert.equal(r.kind, 'timeout')
  assert.match(r.summary, /RPC 通道未就绪：RPC 握手超时/)
  assert.equal(r.cleaned, null)
  assert.equal(s.rpc.disposed, true)
  assert.deepEqual(
    s.calls.map((c) => c.m),
    ['ensureReady', 'dispose'],
  )
})

test('probeChatWithRpc：openSession 抛错 → 失败但 dispose；返回空 session_id → bad_body', async () => {
  const s1 = setup({
    openSession: () => {
      throw new Error('session/start failed')
    },
  })
  const r1 = await probeChatWithRpc(CRED, { createRpc: s1.createRpc })
  assert.equal(r1.ok, false)
  assert.equal(r1.kind, 'error')
  assert.match(r1.summary, /RPC 建会话失败：session\/start failed/)
  assert.equal(r1.cleaned, null)
  assert.equal(s1.rpc.disposed, true)
  assert.equal(s1.calls.some((c) => c.m === 'run'), false)

  const s2 = setup({ openSession: async () => '' })
  const r2 = await probeChatWithRpc(CRED, { createRpc: s2.createRpc })
  assert.equal(r2.ok, false)
  assert.equal(r2.kind, 'bad_body')
  assert.match(r2.summary, /未返回 session_id/)
  assert.equal(r2.cleaned, null)
  assert.equal(s2.rpc.disposed, true)
  assert.equal(s2.calls.some((c) => c.m === 'dropSession'), false)
})

test('probeChatWithRpc：run 抛 RpcError → upstream；临时会话仍清理、进程仍 dispose', async () => {
  const err = Object.assign(new Error('model hy4-flash not available'), { name: 'RpcError', code: -32000 })
  const s = setup({
    run: async function* () {
      throw err
    },
  })
  const r = await probeChatWithRpc(CRED, { createRpc: s.createRpc })
  assert.equal(r.ok, false)
  assert.equal(r.kind, 'upstream')
  assert.match(r.summary, /RPC 对话失败：model hy4-flash not available/)
  assert.equal(r.sessionId, 'sid-1')
  assert.equal(r.cleaned, true)
  assert.equal(s.calls.some((c) => c.m === 'dropSession' && c.sid === 'sid-1'), true)
  assert.equal(s.rpc.disposed, true)
})

test('probeChatWithRpc：事件流里出现 error 事件 → stream_error（即使之前已有部分正文也不算成功）；会话仍清理', async () => {
  const s = setup({
    run: async function* () {
      yield { type: 'text', text: 'O' }
      yield { type: 'error', message: 'upstream busy' }
    },
  })
  const r = await probeChatWithRpc(CRED, { createRpc: s.createRpc })
  assert.equal(r.ok, false)
  assert.equal(r.kind, 'stream_error')
  assert.equal(r.summary, 'upstream busy')
  assert.equal(r.reply, 'O')
  assert.equal(r.chunks, 1)
  assert.equal(r.cleaned, true)
  assert.equal(s.rpc.disposed, true)
})

test('probeChatWithRpc：只有 run/end 没有正文（类似被截断）→ ok，回复空正文、chunks=0、finishReason=null', async () => {
  const s = setup({
    run: async function* () {
      yield { type: 'end', creditConsumed: 0, runId: 'run-3' }
    },
  })
  const r = await probeChatWithRpc(CRED, { createRpc: s.createRpc })
  assert.equal(r.ok, true)
  assert.equal(r.kind, 'ok')
  assert.equal(r.reply, '')
  assert.equal(r.chunks, 0)
  assert.equal(r.finishReason, null)
  assert.match(r.summary, /（空正文）/)
  assert.match(r.summary, /扣 0 智点/)
  assert.equal(r.cleaned, true)
})

test('probeChatWithRpc：事件流既无正文又无 run/end → empty；会话仍清理', async () => {
  const s = setup({
    run: async function* () {
      // 什么事件都没有
    },
  })
  const r = await probeChatWithRpc(CRED, { createRpc: s.createRpc })
  assert.equal(r.ok, false)
  assert.equal(r.kind, 'empty')
  assert.match(r.summary, /既没有回复内容也没有 run\/end/)
  assert.equal(r.cleaned, true)
  assert.equal(s.rpc.disposed, true)
})

test('probeChatWithRpc：对话超时（runTimer abort → 流退出且已中止）→ timeout；会话仍清理', async () => {
  const s = setup({
    run: async function* (_sid, req) {
      await new Promise((resolve) => {
        if (req.signal.aborted) return resolve()
        req.signal.addEventListener('abort', resolve, { once: true })
      })
    },
  })
  const r = await probeChatWithRpc(CRED, { createRpc: s.createRpc, timeoutMs: 30 })
  assert.equal(r.ok, false)
  assert.equal(r.kind, 'timeout')
  assert.match(r.summary, /请求超时/)
  assert.equal(r.cleaned, true)
  assert.equal(s.calls.some((c) => c.m === 'dropSession'), true)
  assert.equal(s.rpc.disposed, true)
})

test('probeChatWithRpc：dropSession 返回 false 或抛错 → 结果仍是 ok，cleaned=false；dispose 抛错不影响返回', async () => {
  const s1 = setup({ run: happyRun, dropSession: async () => false, dispose: () => { throw new Error('dispose boom') } })
  const r1 = await probeChatWithRpc(CRED, { createRpc: s1.createRpc })
  assert.equal(r1.ok, true)
  assert.equal(r1.cleaned, false)

  const s2 = setup({
    run: happyRun,
    dropSession: async () => {
      throw new Error('cleanup boom')
    },
  })
  const r2 = await probeChatWithRpc(CRED, { createRpc: s2.createRpc })
  assert.equal(r2.ok, true)
  assert.equal(r2.cleaned, false)
})

test('probeChatWithRpc：构造临时 RPC 实例时抛错 → error；永不向调用方抛出', async () => {
  const r = await probeChatWithRpc(CRED, {
    createRpc: () => {
      throw new Error('spawn options bad')
    },
  })
  assert.equal(r.ok, false)
  assert.equal(r.kind, 'error')
  assert.match(r.summary, /RPC 探测失败：spawn options bad/)
})

test('probeChatWithRpc：不传 createRpc 时用的是真实 createAppServerRpc —— 这里只校验常量与函数形状，不实际启动进程', () => {
  assert.equal(typeof probeChatWithRpc, 'function')
  assert.equal(RPC_PROBE_DEFAULT_MODEL, 'hy4-flash')
  assert.equal(RPC_PROBE_PROMPT, 'Reply with exactly: OK')
  assert.equal(RPC_PROBE_TIMEOUT_MS, 60_000)
})

// ── 路由层：POST /accounts/chat-probe 的选路（lib/index.js）──
const here = dirname(fileURLToPath(import.meta.url))
const indexSrc = readFileSync(join(here, '..', 'lib', 'index.js'), 'utf8')

function routeRunFn(envOverrides = {}) {
  const i = indexSrc.indexOf('path: `${ROUTE_BASE}/accounts/chat-probe`')
  assert.ok(i > 0, '找不到 /accounts/chat-probe 路由')
  const runStart = indexSrc.indexOf('async run(req, res) {', i)
  let depth = 0
  let j = indexSrc.indexOf('{', runStart)
  for (; j < indexSrc.length; j++) {
    if (indexSrc[j] === '{') depth++
    else if (indexSrc[j] === '}') {
      depth--
      if (depth === 0) break
    }
  }
  const fnSrc = indexSrc.slice(runStart, j + 1).replace(/^async run\(/, 'async function(')
  const env = {
    ROUTE_BASE: '/plugins/dsh-plugin-lingxi',
    deps: { credPath: 'X', logger: { info() {} } },
    readJsonBody: async (req) => req.body ?? {},
    defaultCredentialFile: () => '/x',
    readCredentialStore: () => ({
      ok: true,
      store: {
        accounts: [{ id: '111', uid: '111', nickname: '主号', note: '', kso_sid: 'KSO', wps_sid: 'WPS' }],
        activeId: '111',
      },
    }),
    credentialFromAccount: (a) => ({ ok: true, accountId: a.id, uid: a.uid, kso_sid: a.kso_sid, wps_sid: a.wps_sid }),
    probeChatWithCredential: async () => ({ ok: true, kind: 'ok', summary: 'http ok', model: 'hy4-flash', elapsedMs: 10, cleaned: true }),
    probeChatWithRpc: async () => ({ ok: true, kind: 'ok', via: 'rpc', summary: 'rpc ok', model: 'hy4-flash', elapsedMs: 12, cleaned: true, creditConsumed: 1 }),
    PROBE_DEFAULT_MODEL: 'hy4-flash',
    json: (res, status, body) => {
      res.status = status
      res.body = body
    },
    ...envOverrides,
  }
  const keys = Object.keys(env)
  return new Function(...keys, `return ${fnSrc}`)(...keys.map((k) => env[k]))
}

async function callRoute(env, body) {
  const run = routeRunFn(env)
  const res = {}
  await run({ body }, res)
  return res
}

function harnessWith({ channelState, rpcEnabledState } = {}) {
  const httpCalls = []
  const rpcCalls = []
  const env = {
    deps: {
      credPath: 'X',
      logger: { info() {} },
      verbose: false,
      getChannelState: () => (channelState !== undefined ? channelState : { rpcEnabled: rpcEnabledState === true }),
      getRpcOptions: () => ({ root: 'R-ROOT', exePath: 'E-EXE', clientVersion: '9.9.9' }),
    },
    probeChatWithCredential: async (cred, opts) => {
      httpCalls.push({ cred, opts })
      return { ok: true, kind: 'ok', summary: 'http ok', model: opts.model, elapsedMs: 5, cleaned: true }
    },
    probeChatWithRpc: async (cred, opts) => {
      rpcCalls.push({ cred, opts })
      return { ok: true, kind: 'ok', via: 'rpc', summary: 'rpc ok', model: opts.model, elapsedMs: 6, cleaned: true, creditConsumed: 1 }
    },
  }
  return { env, httpCalls, rpcCalls }
}

test('路由 /accounts/chat-probe：RPC 未启用（rpcEnabled=false）→ 默认走 HTTP，不调用 RPC 分支', async () => {
  const h = harnessWith({ channelState: { rpcEnabled: false } })
  const res = await callRoute(h.env, { id: '111' })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(h.httpCalls.length, 1)
  assert.equal(h.rpcCalls.length, 0)
  assert.equal(h.httpCalls[0].opts.model, 'hy4-flash')
  assert.equal(h.httpCalls[0].opts.maxTokens, 8)
  const row = res.body.results[0]
  assert.equal(row.via, 'http')
  assert.equal(row.ok, true)
  assert.equal(row.id, '111')
})

test('路由 /accounts/chat-probe：没有 getChannelState（旧调用/测试环境）也按未启用处理 → HTTP', async () => {
  const h = harnessWith()
  h.env.deps = { credPath: 'X', logger: { info() {} } }
  const res = await callRoute(h.env, { id: '111' })
  assert.equal(res.status, 200)
  assert.equal(h.httpCalls.length, 1)
  assert.equal(h.rpcCalls.length, 0)
  assert.equal(res.body.results[0].via, 'http')
})

test('路由 /accounts/chat-probe：RPC 未启用时显式 via=rpc → 400（不探测、不启动 RPC）', async () => {
  const h = harnessWith({ channelState: { rpcEnabled: false } })
  const res = await callRoute(h.env, { id: '111', via: 'rpc' })
  assert.equal(res.status, 400)
  assert.equal(res.body.ok, false)
  assert.match(res.body.error, /RPC 通道未启用/)
  assert.equal(h.httpCalls.length, 0)
  assert.equal(h.rpcCalls.length, 0)
})

test('路由 /accounts/chat-probe：非法 via → 400，不调用任何探测', async () => {
  const h = harnessWith({ channelState: { rpcEnabled: true } })
  const res = await callRoute(h.env, { id: '111', via: 'grpc' })
  assert.equal(res.status, 400)
  assert.equal(res.body.ok, false)
  assert.match(res.body.error, /via 只支持/)
  assert.equal(h.httpCalls.length, 0)
  assert.equal(h.rpcCalls.length, 0)
})

test('路由 /accounts/chat-probe：RPC 启用（rpcEnabled=true）→ 默认走 RPC 分支，带上 rpc 配置；不调用 HTTP', async () => {
  const h = harnessWith({ channelState: { rpcEnabled: true } })
  const res = await callRoute(h.env, { id: '111' })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.count, 1)
  assert.equal(h.rpcCalls.length, 1)
  assert.equal(h.httpCalls.length, 0)
  const seen = h.rpcCalls[0]
  assert.equal(seen.cred.accountId, '111')
  assert.equal(seen.opts.model, 'hy4-flash')
  assert.equal(seen.opts.root, 'R-ROOT')
  assert.equal(seen.opts.exePath, 'E-EXE')
  assert.equal(seen.opts.clientVersion, '9.9.9')
  assert.equal(seen.opts.logger, h.env.deps.logger)
  const row = res.body.results[0]
  assert.equal(row.id, '111')
  assert.equal(row.via, 'rpc')
  assert.equal(row.ok, true)
  assert.equal(row.creditConsumed, 1)
  assert.equal(row.model, 'hy4-flash')
  assert.equal(typeof row.checkedAt, 'number')
})

test('路由 /accounts/chat-probe：rpcEnabled=true 时 via=auto 也走 RPC；显式 via=http 仍可强制走 HTTP', async () => {
  const h1 = harnessWith({ channelState: { rpcEnabled: true } })
  const r1 = await callRoute(h1.env, { id: '111', via: 'auto' })
  assert.equal(r1.status, 200)
  assert.equal(h1.rpcCalls.length, 1)
  assert.equal(h1.httpCalls.length, 0)
  assert.equal(r1.body.results[0].via, 'rpc')

  const h2 = harnessWith({ channelState: { rpcEnabled: true } })
  const r2 = await callRoute(h2.env, { id: '111', via: 'http', model: 'hy4', maxTokens: 16 })
  assert.equal(r2.status, 200)
  assert.equal(h2.httpCalls.length, 1)
  assert.equal(h2.rpcCalls.length, 0)
  assert.equal(h2.httpCalls[0].opts.model, 'hy4')
  assert.equal(h2.httpCalls[0].opts.maxTokens, 16)
  assert.equal(r2.body.results[0].via, 'http')
})

test('路由 /accounts/chat-probe：RPC 分支探测失败仍是 200 + ok:true + results[0].ok=false（via=rpc）；缺 id / 账号不存在仍是 4xx', async () => {
  const h = harnessWith({ channelState: { rpcEnabled: true } })
  h.env.probeChatWithRpc = async () => ({ ok: false, kind: 'timeout', via: 'rpc', summary: '请求超时（60 秒内没有完成）', elapsedMs: 60000, cleaned: false })
  const res = await callRoute(h.env, { id: '111' })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.results[0].ok, false)
  assert.equal(res.body.results[0].kind, 'timeout')
  assert.equal(res.body.results[0].via, 'rpc')

  const res400 = await callRoute(h.env, {})
  assert.equal(res400.status, 400)
  const res404 = await callRoute(h.env, { id: 'nope' })
  assert.equal(res404.status, 404)
})

test('路由 /accounts/chat-probe：RPC 分支内部抛错 → 500 { ok:false, error }', async () => {
  const h = harnessWith({ channelState: { rpcEnabled: true } })
  h.env.probeChatWithRpc = async () => {
    throw new Error('rpc boom')
  }
  const res = await callRoute(h.env, { id: '111' })
  assert.equal(res.status, 500)
  assert.equal(res.body.ok, false)
  assert.match(res.body.error, /rpc boom/)
})
