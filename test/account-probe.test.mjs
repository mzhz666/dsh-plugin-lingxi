/**
 * 账号连通性体检（第 1 层：只读）的离线测试。
 *
 * 测的是 lib/index.js 里的**同一份源码**：用大括号配平把 classifyProbeHttpStatus /
 * classifyProbeException / summarizeGrowthPlanProbe / probeAccountHealth 抠出来在
 * new Function 里跑；fetch 用注入的桩，不碰网络、不碰真实凭据、不消耗智点。
 *
 * 跑法：`node --test test/account-probe.test.mjs`
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = readFileSync(join(repoRoot, 'lib/index.js'), 'utf8')

function pick(name) {
  let start = src.indexOf(`function ${name}(`)
  if (start < 0) start = src.indexOf(`async function ${name}(`)
  assert.ok(start >= 0, `源码里找不到 ${name}`)
  if (src.slice(start - 6, start) === 'async ') start -= 6
  // 大括号配平，跳过字符串 / 模板字符串 / 注释（源码里有 '\`HTTP \${status}\`' 之类，不能只看字符）
  // 先跳过参数列表（签名里可能有 `= {}` 默认值，不能把那个 `{` 当函数体）
  let paren = 0
  let bodyStart = src.indexOf('(', start)
  for (let k = bodyStart; k < src.length; k++) {
    if (src[k] === '(') paren++
    else if (src[k] === ')') { paren--; if (paren === 0) { bodyStart = src.indexOf('{', k); break } }
  }
  let depth = 0
  let i = bodyStart
  let mode = 'code'
  for (; i < src.length; i++) {
    const ch = src[i]
    const nx = src[i + 1]
    if (mode === 'code') {
      if (ch === '/' && nx === '/') { mode = 'line'; i++; continue }
      if (ch === '/' && nx === '*') { mode = 'block'; i++; continue }
      if (ch === "'") { mode = 'sq'; continue }
      if (ch === '"') { mode = 'dq'; continue }
      if (ch === '\x60') { mode = 'tpl'; continue }
      if (ch === '{') depth++
      else if (ch === '}') { depth--; if (depth === 0) return src.slice(start, i + 1) }
    } else if (mode === 'line') {
      if (ch === '\n') mode = 'code'
    } else if (mode === 'block') {
      if (ch === '*' && nx === '/') { mode = 'code'; i++ }
    } else if (mode === 'sq' || mode === 'dq') {
      if (ch === '\\') { i++; continue }
      if ((mode === 'sq' && ch === "'") || (mode === 'dq' && ch === '"')) mode = 'code'
    } else if (mode === 'tpl') {
      if (ch === '\\') { i++; continue }
      if (ch === '\x60') mode = 'code'
    }
  }
  throw new Error(`${name} 大括号不配平`)
}

const LINGXI_BASE = 'https://lingxi.wps.cn.example'
const code = [
  `const LINGXI_BASE = ${JSON.stringify(LINGXI_BASE)}`,
  `const ACCOUNT_PROBE_PATHS = ${JSON.stringify({ balance: '/api/public/v1/credits/balance', growth: '/api/public/v1/growth_plan' })}`,
  `const ACCOUNT_PROBE_TIMEOUT_MS = 20000`,
  `function accountHeaders(cred) { return { Cookie: 'kso_sid=' + cred.kso_sid + '; wps_sid=' + cred.wps_sid + '; uid=' + cred.uid } }`,
  pick('classifyProbeHttpStatus'),
  pick('classifyProbeException'),
  pick('summarizeGrowthPlanProbe'),
  pick('probeAccountHealth'),
  'return { classifyProbeHttpStatus, classifyProbeException, summarizeGrowthPlanProbe, probeAccountHealth }',
].join('\n')
const { classifyProbeHttpStatus, classifyProbeException, summarizeGrowthPlanProbe, probeAccountHealth } = new Function(code)()

const CRED = { kso_sid: 'K', wps_sid: 'W', uid: '123' }
const jsonRes = (status, obj) => ({ ok: status >= 200 && status < 300, status, text: async () => (typeof obj === 'string' ? obj : JSON.stringify(obj)) })

const BALANCE_OK = { result: 'ok', v7code: 0, data: { enabled: true, total_balance: 6734, total_bonus: 5000 } }
const GROWTH_OK = {
  result: 'ok', v7code: 0,
  data: {
    login_reward: [{ task_key: 'daily_check_in', status: 'claimable', current_reward_tier: 'free', reward_amount: 100 }],
    tasks: [{ task_key: 'daily_expert_mode', status: 'claimable', frequency: 'daily' }, { task_key: 'x', status: 'claimed', frequency: 'one_time' }],
    milestones: [{ task_key: 'm', consecutive_days: 7, today_completed: true, nodes: [{ status: 'claimable', period_key: 'p_d7' }, { status: 'locked' }], pending_rewards: [{ status: 'claimable', period_key: 'p_d7' }, { status: 'claimable', period_key: 'p_d14' }] }],
  },
}

/** 记录请求并按 URL 结尾返回预设响应的 fetch 桩 */
function mockFetch(routes, opts = {}) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', headers: init?.headers })
    const key = Object.keys(routes).find((k) => url.endsWith(k))
    if (!key) return jsonRes(404, { msg: 'no route' })
    const r = routes[key]
    if (typeof r === 'function') return r()
    if (r instanceof Error) throw r
    return r
  }
  return { impl, calls }
}

test('classifyProbeHttpStatus：401 过期 / 403 被拒 / 429 限流 / 5xx 上游异常 / 其他 4xx / 2xx 无错', () => {
  assert.equal(classifyProbeHttpStatus(200), null)
  assert.equal(classifyProbeHttpStatus(204), null)
  assert.equal(classifyProbeHttpStatus(401).kind, 'expired')
  assert.match(classifyProbeHttpStatus(401).message, /登录态已过期/)
  assert.equal(classifyProbeHttpStatus(403).kind, 'forbidden')
  assert.equal(classifyProbeHttpStatus(429).kind, 'rate_limited')
  assert.equal(classifyProbeHttpStatus(502).kind, 'upstream')
  assert.equal(classifyProbeHttpStatus(404).kind, 'http')
})

test('classifyProbeException：超时 → timeout；fetch failed / 网络码 → network；其它 → error', () => {
  assert.equal(classifyProbeException(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })).kind, 'timeout')
  assert.equal(classifyProbeException(new Error('fetch failed')).kind, 'network')
  assert.equal(classifyProbeException(Object.assign(new Error('boom'), { cause: { code: 'ECONNRESET' } })).kind, 'network')
  assert.match(classifyProbeException(Object.assign(new Error('x'), { code: 'ENOTFOUND' })).message, /ENOTFOUND/)
  assert.equal(classifyProbeException(new Error('something else')).kind, 'error')
})

test('summarizeGrowthPlanProbe：可领数口径同官方（login+tasks claimable；里程碑 nodes∪pending 按 period_key 去重）', () => {
  const s = summarizeGrowthPlanProbe(GROWTH_OK.data)
  assert.equal(s.tier, 'free')
  assert.equal(s.claimable, 1 + 1 + 2, '登录1 + 每日1 + 里程碑去重后 2（d7 重复、d14 独有）')
  assert.equal(s.todaySigned, false)
  assert.equal(s.consecutiveDays, 7)
  assert.equal(s.todayCompleted, true)
  assert.equal(summarizeGrowthPlanProbe(null), null)
  assert.equal(summarizeGrowthPlanProbe({ login_reward: [] }), null)
  // 订阅档位
  const sub = JSON.parse(JSON.stringify(GROWTH_OK.data)); sub.login_reward[0].current_reward_tier = 'subscriber'; sub.login_reward[0].status = 'claimed'
  const s2 = summarizeGrowthPlanProbe(sub)
  assert.equal(s2.tier, 'subscriber'); assert.equal(s2.todaySigned, true); assert.equal(s2.claimable, 0 + 1 + 2)
  // 其它/未知档位归一成空串
  sub.login_reward[0].current_reward_tier = 'weird'; sub.milestones[0].current_reward_tier = 'weird'
  assert.equal(summarizeGrowthPlanProbe(sub).tier, '')
})

test('probeAccountHealth：两个只读 GET 都正常 → ok，带余额/档位/可领数；请求是 GET、带该账号 cookie、不带 body', async () => {
  const { impl, calls } = mockFetch({ '/credits/balance': jsonRes(200, BALANCE_OK), '/growth_plan': jsonRes(200, GROWTH_OK) })
  let t = 1000
  const r = await probeAccountHealth(CRED, { fetchImpl: impl, now: () => (t += 25) })
  assert.equal(r.ok, true)
  assert.equal(r.kind, 'ok')
  assert.equal(r.balance, 6734)
  assert.equal(r.tier, 'free')
  assert.equal(r.claimable, 4)
  assert.equal(r.consecutiveDays, 7)
  assert.equal(r.checks.length, 2)
  assert.deepEqual(r.checks.map((c) => [c.id, c.ok]), [['balance', true], ['growth', true]])
  assert.match(r.summary, /正常/)
  assert.match(r.summary, /6734/)
  assert.match(r.summary, /体验版/)
  assert.equal(calls.length, 2, '只打两个请求：余额 + 成长计划')
  assert.equal(calls[0].url, LINGXI_BASE + '/api/public/v1/credits/balance')
  assert.equal(calls[1].url, LINGXI_BASE + '/api/public/v1/growth_plan')
  assert.equal(calls.every((c) => c.method === 'GET'), true)
  assert.equal(calls.every((c) => c.headers.Cookie === 'kso_sid=K; wps_sid=W; uid=123'), true)
  assert.equal(calls.every((c) => c.body === undefined), true)
  assert.ok(r.totalMs >= 0)
  assert.equal(typeof r.checkedAt, 'number')
})

test('probeAccountHealth：401 → 登录态过期（expired），不再打成长计划接口', async () => {
  const { impl, calls } = mockFetch({ '/credits/balance': jsonRes(401, { msg: 'unauthorized' }), '/growth_plan': jsonRes(200, GROWTH_OK) })
  const r = await probeAccountHealth(CRED, { fetchImpl: impl })
  assert.equal(r.ok, false)
  assert.equal(r.kind, 'expired')
  assert.equal(r.balance, null)
  assert.match(r.checks[0].message, /登录态已过期/)
  assert.equal(calls.length, 1, '余额接口 401 后不再继续打成长计划')
  assert.ok(r.checks[1], '成长计划那步仍有一条结果行（标记跳过/未完成）')
  assert.equal(r.checks[1].ok, false)
})

test('probeAccountHealth：403 被上游拒绝 → forbidden，带上游 hint/msg', async () => {
  const { impl } = mockFetch({ '/credits/balance': jsonRes(403, { hint: '暂无使用权限', v7code: 403000001 }), '/growth_plan': jsonRes(200, GROWTH_OK) })
  const r = await probeAccountHealth(CRED, { fetchImpl: impl })
  assert.equal(r.ok, false)
  assert.equal(r.kind, 'forbidden')
  assert.match(r.checks[0].message, /HTTP 403/)
  assert.match(r.checks[0].message, /暂无使用权限/)
})

test('probeAccountHealth：余额接口 OK 但成长计划返回非 JSON/失败 → 部分成功：ok=false，摘要区分两个接口', async () => {
  const { impl } = mockFetch({ '/credits/balance': jsonRes(200, BALANCE_OK), '/growth_plan': jsonRes(200, '<html>oops</html>') })
  const r = await probeAccountHealth(CRED, { fetchImpl: impl })
  assert.equal(r.ok, false)
  assert.equal(r.balance, 6734)
  assert.equal(r.tier, '')
  assert.equal(r.claimable, null)
  assert.equal(r.checks[0].ok, true)
  assert.equal(r.checks[1].ok, false)
  assert.equal(r.checks[1].kind, 'bad_body')
  assert.match(r.summary, /余额接口正常（6734 智点）/)
  assert.match(r.summary, /成长计划异常/)
})

test('probeAccountHealth：结果里 result!="ok" → upstream 失败；缺 total_balance → bad_body', async () => {
  const a = await probeAccountHealth(CRED, { fetchImpl: mockFetch({ '/credits/balance': jsonRes(200, { result: 'error', msg: '服务繁忙' }), '/growth_plan': jsonRes(200, GROWTH_OK) }).impl })
  assert.equal(a.ok, false); assert.equal(a.kind, 'upstream'); assert.match(a.checks[0].message, /服务繁忙/)
  const b = await probeAccountHealth(CRED, { fetchImpl: mockFetch({ '/credits/balance': jsonRes(200, { result: 'ok', data: {} }), '/growth_plan': jsonRes(200, GROWTH_OK) }).impl })
  assert.equal(b.ok, false); assert.equal(b.checks[0].kind, 'bad_body'); assert.match(b.checks[0].message, /total_balance/)
})

test('probeAccountHealth：网络异常不抛出，归类为 network；两个接口都挂时摘要取第一个失败原因', async () => {
  const boom = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
  const { impl } = mockFetch({ '/credits/balance': boom, '/growth_plan': boom })
  const r = await probeAccountHealth(CRED, { fetchImpl: impl })
  assert.equal(r.ok, false)
  assert.equal(r.kind, 'network')
  assert.match(r.summary, /网络不通/)
  assert.equal(r.checks.length, 2)
})

test('probeAccountHealth：超时异常 → timeout；summary 取 timeout 文案', async () => {
  const timeout = () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }) }
  const r = await probeAccountHealth(CRED, { fetchImpl: timeout })
  assert.equal(r.ok, false)
  assert.equal(r.kind, 'timeout')
  assert.match(r.summary, /超时/)
})

test('probeAccountHealth：订阅账号的摘要写「订阅用户」；耗时与 checkedAt 来自注入的 now', async () => {
  const sub = JSON.parse(JSON.stringify(GROWTH_OK)); sub.data.login_reward[0].current_reward_tier = 'subscriber'
  const { impl } = mockFetch({ '/credits/balance': jsonRes(200, BALANCE_OK), '/growth_plan': jsonRes(200, sub) })
  let t = 5000
  const r = await probeAccountHealth(CRED, { fetchImpl: impl, now: () => (t += 40) })
  assert.equal(r.ok, true)
  assert.equal(r.tier, 'subscriber')
  assert.match(r.summary, /订阅用户/)
  assert.equal(r.checkedAt, t)
  assert.ok(r.totalMs > 0)
  assert.ok(r.checks.every((c) => c.ms >= 0))
})

// ── 路由层：从源码抠出 /accounts/probe 的 run()，验证按 id / 全部 / 404 / 串行 / 空存储 ──
/** 取出 /accounts/probe 路由的 `async run(req, res) { … }` 源码 */
function probeRunSrc() {
  const i = src.indexOf("path: `${ROUTE_BASE}/accounts/probe`")
  assert.ok(i > 0, '找不到 /accounts/probe 路由')
  const runStart = src.indexOf('async run(req, res) {', i)
  assert.ok(runStart > i)
  let depth = 0, j = src.indexOf('{', runStart)
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}') { depth--; if (depth === 0) break } }
  return src.slice(runStart, j + 1)
}
const PROBE_KEYS = ['ROUTE_BASE', 'deps', 'readJsonBody', 'defaultCredentialFile', 'readCredentialStore', 'credentialFromAccount', 'probeAccountHealth', 'json', 'setTimeout']
/** 用给定环境构造 run(req, res)。注意 run 是对象方法简写，源码里作为函数体合法。 */
function makeProbeRun(overrides) {
  const env = {
    ROUTE_BASE: '/plugins/dsh-plugin-lingxi',
    deps: { credPath: 'X', logger: { info() {} } },
    readJsonBody: async (req) => req.body ?? {},
    defaultCredentialFile: () => '/x',
    readCredentialStore: () => ({ ok: true, store: { accounts: [], activeId: null } }),
    credentialFromAccount: (a) => ({ ok: true, accountId: a.id, uid: a.uid, kso_sid: a.kso_sid, wps_sid: a.wps_sid }),
    probeAccountHealth: async () => ({ ok: true, kind: 'ok', summary: 'stub', totalMs: 1, checkedAt: 2, checks: [] }),
    json: (res, status, body) => { res.status = status; res.body = body },
    setTimeout,
    ...overrides,
  }
  // 源码里是对象方法简写 `async run(req, res) {…}`：转成函数表达式再返回
  const fnSrc = probeRunSrc().replace(/^async run\(/, 'async function(')
  return new Function(...PROBE_KEYS, `return ${fnSrc}`)(...PROBE_KEYS.map((k) => env[k]))
}

test('路由 /accounts/probe：POST { id } 只体检该账号，返回 results 带账号元数据与 probe 字段；不存在 → 404；不带 id → 按存储顺序全部、串行（间隔约 300ms）', async () => {
  const accounts = [
    { id: '111', uid: '111', nickname: '主号', note: '', kso_sid: 'a', wps_sid: 'b' },
    { id: '222', uid: '222', nickname: '小号', note: '测试', kso_sid: 'c', wps_sid: 'd' },
  ]
  const probed = []
  const runFn = makeProbeRun({
    readCredentialStore: () => ({ ok: true, store: { accounts, activeId: '111' } }),
    probeAccountHealth: async (cred) => {
      probed.push(cred.accountId)
      return { ok: true, kind: 'ok', summary: '正常 · 余额 1 智点 · 体验版，可领 0 项', totalMs: 5, checkedAt: 1798700000000, balance: 1, tier: 'free', claimable: 0, consecutiveDays: 0, checks: [] }
    },
  })
  // 按 id
  let res = {}
  await runFn({ body: { id: '222' } }, res)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.count, 1)
  assert.equal(res.body.results.length, 1)
  assert.equal(res.body.results[0].id, '222')
  assert.equal(res.body.results[0].nickname, '小号')
  assert.equal(res.body.results[0].note, '测试')
  assert.equal(res.body.results[0].summary.startsWith('正常'), true)
  assert.deepEqual(probed, ['222'])
  // 不存在的 id → 404，不发任何体检
  res = {}
  await runFn({ body: { id: 'nope' } }, res)
  assert.equal(res.status, 404)
  assert.equal(res.body.ok, false)
  assert.deepEqual(probed, ['222'], '404 时不会去体检任何账号')
  // 不带 id → 全部
  probed.length = 0
  res = {}
  const t0 = Date.now()
  await runFn({ body: {} }, res)
  assert.equal(res.status, 200)
  assert.equal(res.body.count, 2)
  assert.deepEqual(res.body.results.map((r) => r.id), ['111', '222'])
  assert.deepEqual(probed, ['111', '222'], '串行按存储顺序')
  assert.ok(Date.now() - t0 >= 280, '两个账号之间约有 300ms 间隔')
})

test('路由 /accounts/probe：读不到存储（空账号）→ 200 { count: 0, results: [] }，不调用体检；probe 抛错 → 500 且不崩', async () => {
  const runEmpty = makeProbeRun({
    readCredentialStore: () => ({ ok: false, store: { accounts: [], activeId: null }, message: '尚未登录' }),
    probeAccountHealth: async () => { throw new Error('should not be called') },
  })
  const res = {}
  await runEmpty({}, res)
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, { ok: true, count: 0, results: [] })

  const runBoom = makeProbeRun({
    readCredentialStore: () => ({ ok: true, store: { accounts: [{ id: '1', uid: '1' }], activeId: '1' } }),
    probeAccountHealth: async () => { throw new Error('kaboom') },
  })
  const res2 = {}
  await runBoom({ body: { id: '1' } }, res2)
  assert.equal(res2.status, 500)
  assert.equal(res2.body.ok, false)
  assert.match(res2.body.error, /kaboom/)
})

test('probeAccountHealth：只打只读 GET（无 POST/PUT/DELETE），不含任何 claim / monthly / tasks 路径', async () => {
  const { impl, calls } = mockFetch({ '/credits/balance': jsonRes(200, BALANCE_OK), '/growth_plan': jsonRes(200, GROWTH_OK) })
  await probeAccountHealth(CRED, { fetchImpl: impl })
  const urls = calls.map((c) => c.url)
  assert.equal(urls.some((u) => /claim|monthly|\/tasks|login|logout/i.test(u)), false, JSON.stringify(urls))
  assert.equal(calls.every((c) => c.method === 'GET'), true)
  assert.equal(urls.length, 2)
})
