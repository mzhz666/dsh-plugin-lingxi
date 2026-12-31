/**
 * 第 2 层「真实对话连通性探测」离线测试：lib/lingxi-http.js 的 probeChatWithCredential。
 *
 * 全部用注入的 fetchImpl 假响应，不碰真实网络、不扣真实智点。
 * 覆盖：
 *   - 成功路径：建会话 → 领 run → chat（stream，max_tokens 极小）→ 解析 SSE（choices[].text / usage / finish_reason）
 *     → 删除临时会话；请求形状（model、messages、max_tokens、会话/run 头、各自 cookie）
 *   - 各失败归类：建会话 401/网络错、领 run 429、chat 403（风控 vs 普通）、chat 401、5xx、4xx、流内业务错误帧、
 *     200 但空正文且无结束帧、读流中断、超时；失败也清理会话
 *   - 参数：默认模型 hy4-flash、maxTokens 上限 32、自定义 model/maxTokens/timeoutMs
 *   - 永不抛出：任何失败都返回结果对象
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createLingxiHttp, probeChatWithCredential, PROBE_DEFAULT_MODEL, PROBE_PROMPT, PROBE_TIMEOUT_MS } from '../lib/lingxi-http.js'

const CRED = { ok: true, uid: 'u-123', kso_sid: 'KSO', wps_sid: 'WPS' }
const BASE = 'https://lingxi.wps.cn'

const enc = new TextEncoder()
const sseFrames = (objs) => objs.map((o) => `data: ${JSON.stringify(o)}\n\n`)
const streamOf = (frames) => new ReadableStream({ start(c) { for (const f of frames) c.enqueue(typeof f === 'string' ? enc.encode(f) : f); c.close() } })
const jsonRes = (status, obj, headers = {}) => new Response(typeof obj === 'string' ? obj : JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } })
const sseRes = (frames) => new Response(streamOf(frames), { status: 200, headers: { 'content-type': 'text/event-stream' } })

/**
 * 假上游：记录每个请求（url/method/headers/body），按 stage 配置逐级响应。
 * routes: { session, run, chat } 各为 (req) => Response | Error | { throw: Error }
 */
function makeUpstream(routes = {}) {
  const calls = []
  const impl = async (url, init = {}) => {
    const u = String(url)
    const method = init.method ?? 'GET'
    let body = null
    try { body = init.body ? JSON.parse(init.body) : null } catch {}
    const rec = { url: u, method, headers: init.headers ?? {}, body, signal: init.signal }
    calls.push(rec)
    const pick = (stage) => {
      const r = routes[stage]
      return typeof r === 'function' ? r(rec) : r
    }
    if (u === `${BASE}/api/aioffice/v1/cowork/sessions` && method === 'POST') {
      const r = pick('session')
      if (r instanceof Error) throw r
      return r ?? jsonRes(200, { result: 'ok', data: { session_id: 'sid-1' } })
    }
    if (u === `${BASE}/api/public/v1/credits/runs` && method === 'POST') {
      const r = pick('run')
      if (r instanceof Error) throw r
      return r ?? jsonRes(200, { result: 'ok', data: { run_id: 'rid-1', balance: 6734 } })
    }
    if (u === `${BASE}/api/public/v1/agent-runtime/chat/completions` && method === 'POST') {
      const r = pick('chat')
      if (r instanceof Error) throw r
      return r ?? sseRes(sseFrames([
        { code: 'Success', choices: [{ index: 0, text: 'OK', finish_reason: null }] },
        { code: 'Success', choices: [{ index: 0, text: '', finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 } },
      ]))
    }
    if (method === 'DELETE' && u.startsWith(`${BASE}/api/public/v1/sessions/`)) {
      const r = pick('delete')
      if (r instanceof Error) throw r
      return r ?? jsonRes(200, { result: 'ok' })
    }
    return jsonRes(404, { msg: 'unexpected route ' + method + ' ' + u })
  }
  return { impl, calls, of: (part) => calls.filter((c) => c.url.includes(part)) }
}

/** 让 now() 每次调用 +step，产生确定的耗时 */
const clock = (start = 1000, step = 50) => { let t = start; return () => (t += step) }

test('probeChatWithCredential：成功路径 —— 会话→run→chat→解析回复→删除临时会话；请求体/头/模型/极小额', async () => {
  const up = makeUpstream()
  const r = await probeChatWithCredential(CRED, { fetchImpl: up.impl, now: clock() })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.kind, 'ok')
  assert.equal(r.model, PROBE_DEFAULT_MODEL)
  assert.equal(r.model, 'hy4-flash')
  assert.equal(r.reply, 'OK')
  assert.equal(r.finishReason, 'stop')
  assert.equal(r.outputTokens, 1)
  assert.equal(r.inputTokens, 12)
  assert.equal(r.sessionId, 'sid-1')
  assert.equal(r.runId, 'rid-1')
  assert.equal(typeof r.firstTokenMs, 'number')
  assert.equal(typeof r.totalMs, 'number')
  assert.ok(r.totalMs >= 0)
  assert.equal(r.cleaned, true)
  assert.match(r.summary, /对话成功/)
  assert.match(r.summary, /hy4-flash/)
  assert.match(r.summary, /OK/)

  // 调用顺序：建会话 POST → 领 run POST → chat POST → DELETE 会话
  assert.deepEqual(up.calls.map((c) => `${c.method} ${c.url.replace(BASE, '').split('?')[0]}`), [
    'POST /api/aioffice/v1/cowork/sessions',
    'POST /api/public/v1/credits/runs',
    'POST /api/public/v1/agent-runtime/chat/completions',
    'DELETE /api/public/v1/sessions/sid-1',
  ])
  const runCall = up.of('/credits/runs')[0]
  assert.equal(runCall.body.model_id, 'hy4-flash')
  assert.equal(runCall.body.model_provider, 'lingxi')
  assert.equal(runCall.body.session_id, 'sid-1')
  assert.equal(runCall.body.agent_input.expect_model, 'hy4-flash')
  const chatCall = up.of('/chat/completions')[0]
  assert.equal(chatCall.body.model, 'hy4-flash')
  assert.equal(chatCall.body.stream, true)
  assert.ok(chatCall.body.max_tokens >= 1 && chatCall.body.max_tokens <= 32, 'max_tokens 应极小')
  assert.equal(chatCall.body.max_tokens, 8, '默认 8')
  assert.equal(chatCall.body.messages.length, 1)
  assert.equal(chatCall.body.messages[0].role, 'user')
  assert.equal(chatCall.body.messages[0].content, PROBE_PROMPT)
  assert.equal(chatCall.headers['X-Cc-Session-ID'], 'sid-1')
  assert.equal(chatCall.headers['X-Cc-Run-ID'], 'rid-1')
  assert.equal(chatCall.headers['X-Client-Type'], 'lingxi_claw')
  assert.match(chatCall.headers.Cookie, /kso_sid=KSO/)
  assert.match(chatCall.headers.Cookie, /wps_sid=WPS/)
  assert.match(chatCall.headers.Cookie, /uid=u-123/)
  const delCall = up.of('/api/public/v1/sessions/')[0]
  assert.equal(delCall.method, 'DELETE')
  assert.match(delCall.headers.Cookie, /kso_sid=KSO/)
})

test('probeChatWithCredential：自定义 model / maxTokens（上限 32）/ timeoutMs；请求里体现', async () => {
  const up = makeUpstream()
  const r = await probeChatWithCredential(CRED, { fetchImpl: up.impl, model: 'deepseek-v4.1-flash', maxTokens: 999 })
  assert.equal(r.ok, true)
  assert.equal(r.model, 'deepseek-v4.1-flash')
  assert.equal(up.of('/credits/runs')[0].body.model_id, 'deepseek-v4.1-flash')
  assert.equal(up.of('/chat/completions')[0].body.max_tokens, 32, 'maxTokens 上限 32')
  const r2 = await probeChatWithCredential(CRED, { fetchImpl: up.impl, maxTokens: 0 })
  assert.equal(r2.ok, true)
  assert.equal(up.of('/chat/completions')[1].body.max_tokens, 8, '非法 maxTokens 回落 8')
})

test('probeChatWithCredential：建会话 401 → auth；未领 run、未 chat；无会话可删（没有 DELETE）', async () => {
  const up = makeUpstream({ session: jsonRes(401, { message: 'unauthorized' }) })
  const r = await probeChatWithCredential(CRED, { fetchImpl: up.impl })
  assert.equal(r.ok, false); assert.equal(r.kind, 'auth')
  assert.match(r.summary, /建会话失败/); assert.match(r.summary, /401/)
  assert.equal(up.of('/credits/runs').length, 0)
  assert.equal(up.of('/chat/completions').length, 0)
  assert.equal(up.calls.some((c) => c.method === 'DELETE'), false)
})

test('probeChatWithCredential：建会话网络错 → network；永不抛', async () => {
  const boom = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
  const up = makeUpstream({ session: boom })
  const r = await probeChatWithCredential(CRED, { fetchImpl: up.impl })
  assert.equal(r.ok, false); assert.equal(r.kind, 'network'); assert.match(r.summary, /ECONNREFUSED/)
})

test('probeChatWithCredential：建会话 200 但无 session_id → bad_body', async () => {
  const up = makeUpstream({ session: jsonRes(200, { result: 'ok', data: {} }) })
  const r = await probeChatWithCredential(CRED, { fetchImpl: up.impl })
  assert.equal(r.ok, false); assert.equal(r.kind, 'bad_body'); assert.match(r.summary, /session_id/)
})

test('probeChatWithCredential：领 run 429 → rate_limited；已建的会话仍被 DELETE 清理', async () => {
  const up = makeUpstream({ run: jsonRes(429, { message: 'too many requests' }) })
  const r = await probeChatWithCredential(CRED, { fetchImpl: up.impl })
  assert.equal(r.ok, false); assert.equal(r.kind, 'rate_limited'); assert.match(r.summary, /领 run 失败/); assert.match(r.summary, /429/)
  assert.equal(up.of('/chat/completions').length, 0)
  assert.equal(up.of('/api/public/v1/sessions/').length, 1, '会话必须被清理')
  assert.equal(r.cleaned, true)
})

test('probeChatWithCredential：领 run 500 → upstream；会话被清理', async () => {
  const up = makeUpstream({ run: jsonRes(502, { message: 'bad gateway' }) })
  const r = await probeChatWithCredential(CRED, { fetchImpl: up.impl })
  assert.equal(r.ok, false); assert.equal(r.kind, 'upstream'); assert.match(r.summary, /领 run 失败/); assert.match(r.summary, /502/)
  assert.equal(up.of('/api/public/v1/sessions/').length, 1)
})

test('probeChatWithCredential：chat 403 风控信号（无权限/PermissionDenied 或 x-waf 头）→ risk；普通 403 → auth', async () => {
  const a = makeUpstream({ chat: jsonRes(403, { message: '无权限', detail: 'PermissionDenied' }, { 'x-waf': 'ksec' }) })
  const ra = await probeChatWithCredential(CRED, { fetchImpl: a.impl })
  assert.equal(ra.ok, false); assert.equal(ra.kind, 'risk'); assert.match(ra.summary, /风控/); assert.match(ra.summary, /403/)
  assert.equal(a.of('/api/public/v1/sessions/').length, 1, 'chat 失败也清理会话')
  const b = makeUpstream({ chat: jsonRes(403, { message: 'forbidden' }) })
  const rb = await probeChatWithCredential(CRED, { fetchImpl: b.impl })
  assert.equal(rb.ok, false); assert.equal(rb.kind, 'auth'); assert.match(rb.summary, /403/)
})

test('probeChatWithCredential：chat 401 → auth；429 → rate_limited；400 → bad_request；503 → upstream；会话都清理', async () => {
  for (const [status, kind] of [[401, 'auth'], [429, 'rate_limited'], [400, 'bad_request'], [503, 'upstream']]) {
    const up = makeUpstream({ chat: jsonRes(status, { message: 'err ' + status }) })
    const r = await probeChatWithCredential(CRED, { fetchImpl: up.impl })
    assert.equal(r.ok, false, 'status ' + status); assert.equal(r.kind, kind, 'status ' + status + ' → ' + r.kind + ' ' + r.summary)
    assert.equal(up.of('/api/public/v1/sessions/').length, 1, 'status ' + status + ' 后应清理会话')
    assert.equal(r.cleaned, true)
  }
})

test('probeChatWithCredential：流里出现业务错误帧 → stream_error；即使之前有部分正文也不算成功', async () => {
  const up = makeUpstream({ chat: sseRes(sseFrames([
    { code: 'Success', choices: [{ index: 0, text: 'O', finish_reason: null }] },
    { code: 'ContentFiltered', message: '内容被拦截' },
  ])) })
  const r = await probeChatWithCredential(CRED, { fetchImpl: up.impl })
  assert.equal(r.ok, false); assert.equal(r.kind, 'stream_error'); assert.match(r.summary, /ContentFiltered/); assert.match(r.summary, /内容被拦截/)
  assert.equal(r.cleaned, true)
})

test('probeChatWithCredential：200 但没有任何正文也没有 finish_reason → empty', async () => {
  const up = makeUpstream({ chat: sseRes(sseFrames([{ code: 'Success', choices: [{ index: 0, text: '', finish_reason: null }] }])) })
  const r = await probeChatWithCredential(CRED, { fetchImpl: up.impl })
  assert.equal(r.ok, false); assert.equal(r.kind, 'empty'); assert.match(r.summary, /没有任何回复内容或结束帧/)
})

test('probeChatWithCredential：只有 finish_reason 没有正文（如被 max_tokens 截断）→ ok，reply 为空、chunks=0', async () => {
  const up = makeUpstream({ chat: sseRes(sseFrames([{ code: 'Success', choices: [{ index: 0, text: '', finish_reason: 'length' }] }])) })
  const r = await probeChatWithCredential(CRED, { fetchImpl: up.impl })
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.finishReason, 'length'); assert.equal(r.reply, ''); assert.equal(r.chunks, 0)
  assert.match(r.summary, /空正文/)
})

test('probeChatWithCredential：读流中途断掉 → network；会话仍清理（永不抛）', async () => {
  const broken = new ReadableStream({
    start(c) { c.enqueue(enc.encode('data: {"code":"Success","choices":[{"index":0,"text":"O"}]}\n\n')); },
    pull() { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } }) },
  })
  const up = makeUpstream({ chat: () => new Response(broken, { status: 200 }) })
  const r = await probeChatWithCredential(CRED, { fetchImpl: up.impl })
  assert.equal(r.ok, false); assert.equal(r.kind, 'network'); assert.match(r.summary, /读取回复流中断/); assert.match(r.summary, /ECONNRESET/)
  assert.equal(up.of('/api/public/v1/sessions/').length, 1)
})

test('probeChatWithCredential：fetch 抛 TimeoutError → timeout', async () => {
  const te = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
  const up = makeUpstream({ chat: te })
  const r = await probeChatWithCredential(CRED, { fetchImpl: up.impl })
  assert.equal(r.ok, false); assert.equal(r.kind, 'timeout'); assert.match(r.summary, /超时/)
})

test('probeChatWithCredential：DELETE 清理失败不影响已成功的结果（cleaned=false，ok 仍 true）', async () => {
  const up = makeUpstream({ delete: jsonRes(500, { message: 'cleanup failed' }) })
  const r = await probeChatWithCredential(CRED, { fetchImpl: up.impl })
  assert.equal(r.ok, true); assert.equal(r.cleaned, false)
  assert.equal(r.reply, 'OK')
})

test('probeChatWithCredential：不碰真实 fetch（不传 fetchImpl 会打网络 —— 这里只验证常量与函数形状，不发请求）', () => {
  assert.equal(typeof probeChatWithCredential, 'function')
  assert.equal(PROBE_DEFAULT_MODEL, 'hy4-flash')
  assert.equal(typeof PROBE_PROMPT, 'string')
  assert.ok(PROBE_TIMEOUT_MS >= 30_000)
})

test('probeChatWithCredential：只用指定凭据 —— 请求头里带的是传入的 cookie，不依赖 createLingxiHttp 的当前凭据', async () => {
  const up = makeUpstream()
  const cred2 = { ok: true, uid: 'u-999', kso_sid: 'KSO2', wps_sid: 'WPS2' }
  const r = await probeChatWithCredential(cred2, { fetchImpl: up.impl })
  assert.equal(r.ok, true)
  for (const c of up.calls) {
    assert.match(c.headers.Cookie, /kso_sid=KSO2/)
    assert.match(c.headers.Cookie, /wps_sid=WPS2/)
    assert.match(c.headers.Cookie, /uid=u-999/)
  }
})

test('createLingxiHttp 仍正常创建（新增导出没破坏模块）', () => {
  const c = createLingxiHttp({ getCredential: () => CRED, logger: { info() {}, warn() {} }, creditMeter: { tuning: { autoTimer: false }, dataFile: undefined } })
  assert.equal(typeof c.measureModel, 'function')
  assert.equal(typeof c.run, 'function')
})

// ── 路由层：POST /accounts/chat-probe（lib/index.js）──
import { readFileSync as rfs } from 'node:fs'
import { dirname as dirn, join as pjoin } from 'node:path'
import { fileURLToPath as f2u } from 'node:url'
const indexSrc = rfs(pjoin(dirn(f2u(import.meta.url)), '..', 'lib', 'index.js'), 'utf8')
function chatProbeRunFn(overrides = {}) {
  const i = indexSrc.indexOf("path: `${ROUTE_BASE}/accounts/chat-probe`")
  assert.ok(i > 0, '找不到 /accounts/chat-probe 路由')
  const runStart = indexSrc.indexOf('async run(req, res) {', i)
  let depth = 0, j = indexSrc.indexOf('{', runStart)
  for (; j < indexSrc.length; j++) { if (indexSrc[j] === '{') depth++; else if (indexSrc[j] === '}') { depth--; if (depth === 0) break } }
  const fnSrc = indexSrc.slice(runStart, j + 1).replace(/^async run\(/, 'async function(')
  const env = {
    ROUTE_BASE: '/plugins/dsh-plugin-lingxi',
    deps: { credPath: 'X', logger: { info() {} } },
    readJsonBody: async (req) => req.body ?? {},
    defaultCredentialFile: () => '/x',
    readCredentialStore: () => ({ ok: true, store: { accounts: [{ id: '111', uid: '111', nickname: '主号', note: '', kso_sid: 'K', wps_sid: 'W' }], activeId: '111' } }),
    credentialFromAccount: (a) => ({ ok: true, accountId: a.id, uid: a.uid, kso_sid: a.kso_sid, wps_sid: a.wps_sid }),
    probeChatWithCredential: async () => ({ ok: true, kind: 'ok', summary: '对话成功 · hy4-flash 回复 "OK"', model: 'hy4-flash', elapsedMs: 10 }),
    PROBE_DEFAULT_MODEL: 'hy4-flash',
    json: (res, status, body) => { res.status = status; res.body = body },
    ...overrides,
  }
  const keys = Object.keys(env)
  return { run: new Function(...keys, `return ${fnSrc}`)(...keys.map((k) => env[k])), keys }
}

test('路由 /accounts/chat-probe：缺 id → 400；账号不存在 → 404（都不调用探测）', async () => {
  let called = 0
  const { run } = chatProbeRunFn({ probeChatWithCredential: async () => { called++; return { ok: true } } })
  let res = {}
  await run({ body: {} }, res)
  assert.equal(res.status, 400); assert.equal(res.body.ok, false)
  res = {}
  await run({ body: { id: 'nope' } }, res)
  assert.equal(res.status, 404); assert.equal(res.body.ok, false)
  assert.equal(called, 0)
})

test('路由 /accounts/chat-probe：POST { id } → 200 { ok:true, count:1, results:[{ id, uid, nickname, note, ...probe, checkedAt }] }，默认模型 hy4-flash', async () => {
  const seen = []
  const { run } = chatProbeRunFn({ probeChatWithCredential: async (cred, opts) => { seen.push({ cred, opts }); return { ok: true, kind: 'ok', summary: '对话成功', model: opts.model, elapsedMs: 12, cleaned: true } } })
  const res = {}
  await run({ body: { id: '111' } }, res)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true); assert.equal(res.body.count, 1)
  const row = res.body.results[0]
  assert.equal(row.id, '111'); assert.equal(row.uid, '111'); assert.equal(row.nickname, '主号'); assert.equal(row.note, '')
  assert.equal(row.ok, true); assert.equal(row.kind, 'ok'); assert.equal(row.summary, '对话成功'); assert.equal(row.model, 'hy4-flash')
  assert.equal(typeof row.checkedAt, 'number')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].cred.accountId, '111')
  assert.equal(seen[0].opts.model, 'hy4-flash')
  assert.equal(seen[0].opts.maxTokens, 8)
})

test('路由 /accounts/chat-probe：可传 model / maxTokens；探测结果失败仍返回 200 + ok:true + results[0].ok=false', async () => {
  const seen = []
  const { run } = chatProbeRunFn({ probeChatWithCredential: async (cred, opts) => { seen.push(opts); return { ok: false, kind: 'risk', summary: '被风控拒绝' } } })
  const res = {}
  await run({ body: { id: '111', model: 'deepseek-v4.1-flash', maxTokens: 16 } }, res)
  assert.equal(res.status, 200); assert.equal(res.body.ok, true)
  assert.equal(res.body.results[0].ok, false); assert.equal(res.body.results[0].kind, 'risk')
  assert.equal(seen[0].model, 'deepseek-v4.1-flash'); assert.equal(seen[0].maxTokens, 16)
})

test('路由 /accounts/chat-probe：probe 内部抛错 → 500 { ok:false, error } 不崩', async () => {
  const { run } = chatProbeRunFn({ probeChatWithCredential: async () => { throw new Error('kaboom') } })
  const res = {}
  await run({ body: { id: '111' } }, res)
  assert.equal(res.status, 500); assert.equal(res.body.ok, false); assert.match(res.body.error, /kaboom/)
})
