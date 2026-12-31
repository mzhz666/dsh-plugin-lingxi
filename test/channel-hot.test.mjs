/**
 * 通道开关热切换控制器（lib/channel-hot.js）离线测试：
 *   - 启用时创建、停用时释放、重复 apply 幂等
 *   - 有在途请求时停用：旧客户端延迟到最后请求结束才释放，期间新请求不再拿到它
 *   - 停用后立刻又启用：新实例生效，旧实例在途结束后自行释放
 *   - release 幂等；dispose 抛错不影响状态；disposeAll 释放当前与在途旧实例
 * 全部使用假客户端，不启动进程、不碰网络。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createChannelHotSwitch } from '../lib/channel-hot.js'

function harness() {
  const created = { http: [], rpc: [] }
  const disposed = { http: [], rpc: [] }
  let n = 0
  const logger = { info() {}, warn() {} }
  const ch = createChannelHotSwitch({
    logger,
    createHttp: () => {
      const c = { kind: 'http', id: ++n }
      created.http.push(c)
      return c
    },
    createRpc: () => {
      const c = { kind: 'rpc', id: ++n }
      created.rpc.push(c)
      return c
    },
    disposeHttp: (c) => disposed.http.push(c),
    disposeRpc: (c) => disposed.rpc.push(c),
  })
  return { ch, created, disposed, logger }
}

test('初始：httpEnabled 默认 true、rpcEnabled 默认 false → 只创建 HTTP；重复 apply 不重复创建', () => {
  const { ch, created, disposed } = harness()
  const r1 = ch.apply({})
  assert.equal(r1.httpEnabled, true)
  assert.equal(r1.rpcEnabled, false)
  assert.equal(r1.httpCreated, true)
  assert.equal(r1.rpcCreated, false)
  assert.equal(created.http.length, 1)
  assert.equal(created.rpc.length, 0)
  assert.equal(ch.http(), created.http[0])
  assert.equal(ch.rpc(), null)
  assert.equal(disposed.http.length, 0)

  const r2 = ch.apply({ httpEnabled: true, rpcEnabled: false })
  assert.equal(r2.httpCreated, false)
  assert.equal(r2.rpcCreated, false)
  assert.equal(created.http.length, 1)
  assert.equal(ch.http(), created.http[0])
})

test('启用 RPC（热开）：按需创建实例，已有 HTTP 实例保留；apply 接收的是完整开关状态（缺 httpEnabled 按默认 true）', () => {
  const h = harness()
  h.ch.apply({ httpEnabled: true, rpcEnabled: false })
  const r = h.ch.apply({ httpEnabled: true, rpcEnabled: true })
  assert.equal(r.rpcCreated, true)
  assert.equal(r.httpCreated, false)
  assert.equal(h.created.rpc.length, 1)
  assert.equal(h.ch.rpc(), h.created.rpc[0])
  assert.equal(h.ch.http(), h.created.http[0])
  assert.equal(h.disposed.http.length + h.disposed.rpc.length, 0)

  // 缺省 httpEnabled 时按 !== false 语义 = true（调用方应像 index.js 那样传完整状态）
  const d = harness()
  d.ch.apply({})
  assert.equal(d.ch.http() !== null, true)
  assert.equal(d.ch.rpc(), null)
  const both = d.ch.apply({ rpcEnabled: true })
  assert.equal(both.httpEnabled, true)
  assert.equal(both.httpCreated, false)
  assert.equal(both.rpcCreated, true)
})

test('停用空闲 RPC：立即释放并置 null；再启用创建新实例（不是旧实例）', () => {
  const { ch, created, disposed } = harness()
  ch.apply({ httpEnabled: true, rpcEnabled: true })
  const old = ch.rpc()
  const off = ch.apply({ httpEnabled: true, rpcEnabled: false })
  assert.equal(off.rpcDisposed, true)
  assert.equal(off.rpcDeferred, false)
  assert.equal(ch.rpc(), null)
  assert.deepEqual(disposed.rpc, [old])
  const on = ch.apply({ httpEnabled: true, rpcEnabled: true })
  assert.equal(on.rpcCreated, true)
  assert.notEqual(ch.rpc(), old)
  assert.equal(created.rpc.length, 2)
  assert.equal(disposed.rpc.length, 1)
})

test('在途请求期间停用：旧实例不立即释放；release 归零后才释放；新请求拿到 null', () => {
  const { ch, disposed } = harness()
  ch.apply({ httpEnabled: true, rpcEnabled: true })
  const oldHttp = ch.http()
  const oldRpc = ch.rpc()
  const releaseHttp = ch.track('http', oldHttp)
  const releaseRpc1 = ch.track('rpc', oldRpc)
  const releaseRpc2 = ch.track('rpc', oldRpc)
  assert.equal(ch.inFlightOf('http', oldHttp), 1)
  assert.equal(ch.inFlightOf('rpc', oldRpc), 2)

  const off = ch.apply({ httpEnabled: false, rpcEnabled: false })
  assert.equal(off.httpDeferred, true)
  assert.equal(off.httpDisposed, false)
  assert.equal(off.rpcDeferred, true)
  assert.equal(off.rpcDisposed, false)
  assert.equal(ch.http(), null)
  assert.equal(ch.rpc(), null)
  assert.equal(disposed.http.length, 0)
  assert.equal(disposed.rpc.length, 0)

  releaseHttp()
  assert.deepEqual(disposed.http, [oldHttp])
  assert.equal(ch.inFlightOf('http', oldHttp), 0)
  releaseRpc1()
  assert.equal(disposed.rpc.length, 0)
  assert.equal(ch.inFlightOf('rpc', oldRpc), 1)
  releaseRpc2()
  assert.deepEqual(disposed.rpc, [oldRpc])
})

test('release 幂等：重复调用只减一次，不会提前/重复释放', () => {
  const { ch, disposed } = harness()
  ch.apply({ httpEnabled: true, rpcEnabled: false })
  const c = ch.http()
  const r1 = ch.track('http', c)
  const r2 = ch.track('http', c)
  assert.equal(ch.inFlightOf('http', c), 2)
  r1()
  r1()
  assert.equal(ch.inFlightOf('http', c), 1)
  assert.equal(disposed.http.length, 0)
  ch.apply({ httpEnabled: false })
  assert.equal(disposed.http.length, 0) // 还有 r2 在途
  r2()
  r2()
  assert.equal(ch.inFlightOf('http', c), 0)
  assert.deepEqual(disposed.http, [c])
})

test('在途期间停用又马上启用：新实例生效；旧实例在途结束才释放，且不会误释放新实例', () => {
  const { ch, created, disposed } = harness()
  ch.apply({ httpEnabled: true, rpcEnabled: true })
  const oldRpc = ch.rpc()
  const releaseOld = ch.track('rpc', oldRpc)
  ch.apply({ httpEnabled: true, rpcEnabled: false })
  assert.equal(ch.rpc(), null)
  assert.equal(disposed.rpc.length, 0)
  const on = ch.apply({ httpEnabled: true, rpcEnabled: true })
  assert.equal(on.rpcCreated, true)
  const newRpc = ch.rpc()
  assert.notEqual(newRpc, oldRpc)
  assert.equal(disposed.rpc.length, 0)
  // 新实例也在途一个：旧实例释放不影响新实例
  const releaseNew = ch.track('rpc', newRpc)
  releaseOld()
  assert.deepEqual(disposed.rpc, [oldRpc])
  assert.equal(ch.rpc(), newRpc)
  assert.equal(ch.inFlightOf('rpc', newRpc), 1)
  // 当前实例 release 归零不会被释放
  releaseNew()
  assert.equal(ch.inFlightOf('rpc', newRpc), 0)
  assert.deepEqual(disposed.rpc, [oldRpc])
  assert.equal(ch.rpc(), newRpc)
})

test('track(null/undefined) 返回安全的 no-op release', () => {
  const { ch } = harness()
  const r1 = ch.track('http', null)
  const r2 = ch.track('rpc', undefined)
  r1(); r1(); r2()
  assert.equal(ch.inFlightOf('http', null), 0)
})

test('dispose 抛错只记日志不抛出，状态照常清理', () => {
  const disposed = []
  const warnings = []
  const ch = createChannelHotSwitch({
    logger: { warn: (m) => warnings.push(m) },
    createHttp: () => ({ id: 'h' }),
    createRpc: () => ({ id: 'r' }),
    disposeHttp: (c) => {
      disposed.push(['http', c.id])
      throw new Error('http dispose boom')
    },
    disposeRpc: (c) => {
      disposed.push(['rpc', c.id])
      throw new Error('rpc dispose boom')
    },
  })
  ch.apply({ httpEnabled: true, rpcEnabled: true })
  const res = ch.apply({ httpEnabled: false, rpcEnabled: false })
  assert.equal(res.httpDisposed, true)
  assert.equal(res.rpcDisposed, true)
  assert.equal(ch.http(), null)
  assert.equal(ch.rpc(), null)
  assert.equal(disposed.length, 2)
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /释放 http 客户端失败/)
  assert.match(warnings[1], /释放 rpc 客户端失败/)
})

test('disposeAll：释放当前实例与在途旧实例，并清空计数；之后可重新 apply', () => {
  const { ch, created, disposed } = harness()
  ch.apply({ httpEnabled: true, rpcEnabled: true })
  const oldHttp = ch.http()
  const keepHttp = ch.track('http', oldHttp)
  ch.apply({ httpEnabled: false, rpcEnabled: true })
  // 旧 http 在途未释放；当前 http=null、rpc 存在
  assert.equal(disposed.http.length, 0)
  const rpcNow = ch.rpc()
  // 在途期间把 http 重新开了，造出第二个 http 实例 + 一个当前 rpc
  ch.apply({ httpEnabled: true, rpcEnabled: true })
  const newHttp = ch.http()
  assert.notEqual(newHttp, oldHttp)
  assert.equal(created.http.length, 2)
  ch.disposeAll()
  assert.ok(disposed.http.includes(oldHttp))
  assert.ok(disposed.http.includes(newHttp))
  assert.ok(disposed.rpc.includes(rpcNow))
  assert.equal(ch.http(), null)
  assert.equal(ch.rpc(), null)
  assert.equal(ch.inFlightOf('http', oldHttp), 0)
  keepHttp() // disposeAll 后旧 release 再调也不应报错/重复释放
  assert.equal(disposed.http.filter((c) => c === oldHttp).length, 1)
  // 之后可重新启用
  const again = ch.apply({ httpEnabled: true, rpcEnabled: true })
  assert.equal(again.httpCreated, true)
  assert.equal(again.rpcCreated, true)
})

// ── 路由层：POST /channels 写盘后立刻调用 applyChannelPatch（lib/index.js）──
import { readFileSync as rfsRoute } from 'node:fs'
import { dirname as dirnRoute, join as pjoinRoute } from 'node:path'
import { fileURLToPath as f2uRoute } from 'node:url'
const indexSrcRoute = rfsRoute(pjoinRoute(dirnRoute(f2uRoute(import.meta.url)), '..', 'lib', 'index.js'), 'utf8')

function channelsRouteRun(overrides = {}) {
  const i = indexSrcRoute.indexOf('path: `${ROUTE_BASE}/channels`')
  assert.ok(i > 0, '找不到 /channels 路由')
  const runStart = indexSrcRoute.indexOf('async run(req, res) {', i)
  let depth = 0
  let j = indexSrcRoute.indexOf('{', runStart)
  for (; j < indexSrcRoute.length; j++) {
    if (indexSrcRoute[j] === '{') depth++
    else if (indexSrcRoute[j] === '}') {
      depth--
      if (depth === 0) break
    }
  }
  const fnSrc = indexSrcRoute.slice(runStart, j + 1).replace(/^async run\(/, 'async function(')
  const env = {
    ROUTE_BASE: '/plugins/dsh-plugin-lingxi',
    deps: { getChannelState: () => ({ httpEnabled: true, rpcEnabled: false }) },
    readJsonBody: async (req) => req.body ?? {},
    writeChannelSettings: () => true,
    json: (res, status, body) => {
      res.status = status
      res.body = body
    },
    ...overrides,
  }
  const keys = Object.keys(env)
  return { run: new Function(...keys, `return ${fnSrc}`)(...keys.map((k) => env[k])) }
}

test('路由 /channels POST：合法 patch → 先写盘再 applyChannelPatch，200 ok + restartRequired=false', async () => {
  const log = []
  const appliedRes = { httpEnabled: true, rpcEnabled: true, httpCreated: false, rpcCreated: true, httpDisposed: false, rpcDisposed: false, httpDeferred: false, rpcDeferred: false }
  const { run } = channelsRouteRun({
    deps: {
      getChannelState: () => ({ httpEnabled: true, rpcEnabled: false }),
      applyChannelPatch: (patch) => {
        log.push(['apply', patch])
        return appliedRes
      },
      logger: { info() {} },
    },
    writeChannelSettings: (patch) => {
      log.push(['write', patch])
      return true
    },
  })
  const res = {}
  await run({ method: 'POST', body: { rpcEnabled: true } }, res)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.restartRequired, false)
  assert.deepEqual(res.body.applied, appliedRes)
  assert.deepEqual(res.body.saved, { rpcEnabled: true })
  assert.deepEqual(log, [['write', { rpcEnabled: true }], ['apply', { rpcEnabled: true }]])
})

test('路由 /channels POST：两条都关 → 400，既不写盘也不 apply', async () => {
  let wrote = 0
  let canceled = 0
  const { run } = channelsRouteRun({
    deps: { getChannelState: () => ({ httpEnabled: true, rpcEnabled: false }), applyChannelPatch: () => { canceled++ } },
    writeChannelSettings: () => { wrote++ },
  })
  const res = {}
  await run({ method: 'POST', body: { httpEnabled: false } }, res)
  assert.equal(res.status, 400)
  assert.equal(res.body.ok, false)
  assert.equal(wrote, 0)
  assert.equal(canceled, 0)
})

test('路由 /channels POST：缺少布尔字段 → 400，不写盘', async () => {
  let wrote = 0
  const { run } = channelsRouteRun({ writeChannelSettings: () => { wrote++ } })
  const res = {}
  await run({ method: 'POST', body: {} }, res)
  assert.equal(res.status, 400)
  assert.equal(wrote, 0)
})

test('路由 /channels POST：运行中热应用抛错 → 500 ok:false + saved + restartRequired:true，错误说明已保存需重启', async () => {
  const { run } = channelsRouteRun({
    deps: {
      getChannelState: () => ({ httpEnabled: true, rpcEnabled: false }),
      applyChannelPatch: () => { throw new Error('boom') },
      logger: { warn() {}, info() {} },
    },
  })
  const res = {}
  await run({ method: 'POST', body: { rpcEnabled: true } }, res)
  assert.equal(res.status, 500)
  assert.equal(res.body.ok, false)
  assert.equal(res.body.restartRequired, true)
  assert.deepEqual(res.body.saved, { rpcEnabled: true })
  assert.match(res.body.error, /已保存/)
  assert.match(res.body.error, /boom/)
})

test('路由 /channels：GET 返回 getChannelState；旧 deps 没有 applyChannelPatch 时返回 restartRequired:true 兜底', async () => {
  const { run } = channelsRouteRun({ deps: { getChannelState: () => ({ httpEnabled: true, rpcEnabled: true, httpAvailable: true, rpcAvailable: true }) } })
  let res = {}
  await run({ method: 'GET' }, res)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.rpcEnabled, true)
  res = {}
  await run({ method: 'POST', body: { rpcEnabled: false, httpEnabled: true } }, res)
  assert.equal(res.status, 200)
  assert.equal(res.body.restartRequired, true)
  assert.equal(res.body.applied, null)
})
