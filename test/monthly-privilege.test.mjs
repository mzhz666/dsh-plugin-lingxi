/**
 * 体验版每月智点（`lib/monthly-privilege.js` / `lib/monthly-claim-flow.js`）离线测试。
 *
 * 上游接口形状来自 2026-12-26 对灵犀桌面客户端 2.0.0 renderer 包（`/api/public/v1/privileges/monthly`）
 * 与实时抓包：
 *   status → { status: 'manual_claim', auto_claim_enabled: false, reward_amount: 800, granted_amount: 0,
 *              captcha: { type: 'geetest', captcha_id: '…' } }
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeMonthly,
  buildCaptchaPayload,
  isSafeCaptchaId,
  renderMonthlyCaptchaPage,
  fetchMonthlyStatus,
  autoClaimMonthly,
  claimMonthlyPrivilege,
} from '../lib/monthly-privilege.js'
import { runMonthlyClaim } from '../lib/monthly-claim-flow.js'

const VALIDATE = {
  captcha_id: '65767a88b6c469df16c289c529778a91',
  lot_number: '864eeeda881647ebaaa09730d45772c0',
  captcha_output: 'HJ6EIxbw0GhN1LuQ3OGzDgNRjHxvb1tDNwfqKDV2tukkmAD0muP_v6GiDQYvYJBpVLnyWvYho_1XE',
  pass_token: '9e849ad7c04a038cc184cbe956ca1c63f63ab6597d6f00c18059b1abe9d1f402',
  gen_time: '1798298921',
}
const MANUAL = {
  data: {
    status: 'manual_claim',
    auto_claim_enabled: false,
    reward_amount: 800,
    granted_amount: 0,
    captcha: { type: 'geetest', captcha_id: VALIDATE.captcha_id },
  },
  result: 'ok',
  v7code: 0,
}
const CRED = { kso_sid: 'k', wps_sid: 'w', uid: '219197910' }

function mockFetch(routes) {
  const calls = []
  const impl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers })
    for (const [suffix, handler] of routes) {
      if (url.endsWith(suffix)) {
        const out = typeof handler === 'function' ? handler(init) : handler
        return { ok: out.status ? out.status < 400 : true, status: out.status ?? 200, text: async () => JSON.stringify(out.body ?? out) }
      }
    }
    throw new Error('unexpected url ' + url)
  }
  return { impl, calls }
}

test('normalizeMonthly 解析真实返回形状', () => {
  const m = normalizeMonthly(MANUAL.data)
  assert.equal(m.status, 'manual_claim')
  assert.equal(m.autoClaimEnabled, false)
  assert.equal(m.rewardAmount, 800)
  assert.equal(m.grantedAmount, 0)
  assert.deepEqual(m.captcha, { type: 'geetest', captchaId: VALIDATE.captcha_id })
  // 缺字段 / 脏数据不抛
  assert.equal(normalizeMonthly(null).status, '')
  assert.equal(normalizeMonthly({ captcha: { type: 'geetest' } }).captcha, null)
})

test('isSafeCaptchaId 只接受字母数字下划线连字符', () => {
  assert.equal(isSafeCaptchaId(VALIDATE.captcha_id), true)
  for (const bad of ['', 'a', 'x'.repeat(129), "abc';alert(1)//", 'abc<span>', null, 123]) assert.equal(isSafeCaptchaId(bad), false)
})

test('buildCaptchaPayload 产出官方客户端同款请求体', () => {
  const p = buildCaptchaPayload(VALIDATE)
  assert.deepEqual(Object.keys(p).sort(), ['captcha_params', 'captcha_type'])
  assert.equal(p.captcha_type, 'geetest')
  assert.deepEqual(JSON.parse(p.captcha_params), {
    lot_number: VALIDATE.lot_number,
    captcha_output: VALIDATE.captcha_output,
    pass_token: VALIDATE.pass_token,
    gen_time: VALIDATE.gen_time,
  })
  // 少字段 → null；含 passthrough 那种空 data → null
  assert.equal(buildCaptchaPayload({ ...VALIDATE, pass_token: '' }), null)
  assert.equal(buildCaptchaPayload({ passthrough: true }), null)
  assert.equal(buildCaptchaPayload(null), null)
})

test('fetchMonthlyStatus：POST /status 带登录 Cookie，解析 manual_claim', async () => {
  const { impl, calls } = mockFetch([['/privileges/monthly/status', { body: MANUAL }]])
  const st = await fetchMonthlyStatus(CRED, { fetchImpl: impl })
  assert.equal(st.status, 'manual_claim')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].url, 'https://lingxi.wps.cn/api/public/v1/privileges/monthly/status')
  assert.match(calls[0].headers.Cookie, /kso_sid=k; wps_sid=w; uid=219197910/)
})

test('fetchMonthlyStatus：非 ok / 网络失败返回 null', async () => {
  const { impl } = mockFetch([['/status', { status: 500, body: { result: 'error' } }]])
  assert.equal(await fetchMonthlyStatus(CRED, { fetchImpl: impl }), null)
  assert.equal(await fetchMonthlyStatus(CRED, { fetchImpl: async () => { throw new Error('net') } }), null)
})

test('claimMonthlyPrivilege：把验证结果作为 captcha_params 提交', async () => {
  const claimed = { data: { status: 'claimed', auto_claim_enabled: false, reward_amount: 800, granted_amount: 800, next_claim_at: '2027-01-01T00:00:00+08:00' }, result: 'ok', v7code: 0 }
  const { impl, calls } = mockFetch([['/privileges/monthly/claim', { body: claimed }]])
  const r = await claimMonthlyPrivilege(CRED, VALIDATE, { fetchImpl: impl })
  assert.equal(r.ok, true)
  assert.equal(r.status, 'claimed')
  assert.equal(r.grantedAmount, 800)
  assert.equal(r.nextClaimAt, '2027-01-01T00:00:00+08:00')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].body.captcha_type, 'geetest')
  assert.equal(JSON.parse(calls[0].body.captcha_params).lot_number, VALIDATE.lot_number)
})

test('claimMonthlyPrivilege：验证结果不完整不发出请求', async () => {
  const { impl, calls } = mockFetch([['/claim', { body: { result: 'ok', v7code: 0, data: { status: 'claimed' } } }]])
  const r = await claimMonthlyPrivilege(CRED, { lot_number: 'x' }, { fetchImpl: impl })
  assert.equal(r.ok, false)
  assert.equal(calls.length, 0)
})

test('claimMonthlyPrivilege：上游拒绝时返回错误消息', async () => {
  const { impl } = mockFetch([['/claim', { body: { result: 'error', v7code: 403, msg: '验证码校验失败' } }]])
  const r = await claimMonthlyPrivilege(CRED, VALIDATE, { fetchImpl: impl })
  assert.equal(r.ok, false)
  assert.equal(r.error, '验证码校验失败')
})

test('renderMonthlyCaptchaPage：嵌 captchaId，拒绝带脚本字符的 id', () => {
  const html = renderMonthlyCaptchaPage({ captchaId: VALIDATE.captcha_id, rewardAmount: 800 })
  assert.match(html, /https:\/\/static\.geetest\.com\/v4\/gt4\.js/)
  assert.match(html, new RegExp(`var captchaId = "${VALIDATE.captcha_id}"`))
  assert.match(html, /getValidate\(\)/)
  assert.match(html, /fetch\('validate'/)
  assert.match(html, /\+800 智点/)
  assert.throws(() => renderMonthlyCaptchaPage({ captchaId: "x';alert(1)//" }), /invalid captcha id/)
})

test('runMonthlyClaim：已领取（claimed）直接返回 already，不开窗', async () => {
  const { impl, calls } = mockFetch([['/status', { body: { data: { ...MANUAL.data, status: 'claimed', granted_amount: 800 }, result: 'ok', v7code: 0 } }]])
  let opened = false
  const r = await runMonthlyClaim(CRED, { fetchImpl: impl, browserPath: null, onReady: () => { opened = true } })
  assert.equal(r.ok, true)
  assert.equal(r.already, true)
  assert.equal(opened, false)
  assert.equal(calls.length, 1)
})

test('runMonthlyClaim：auto_claim 白名单账号直接由上游发放', async () => {
  const { impl, calls } = mockFetch([
    ['/status', { body: { data: { ...MANUAL.data, status: 'auto_claim', captcha: null }, result: 'ok', v7code: 0 } }],
    ['/auto_claim', { body: { data: { ...MANUAL.data, status: 'claimed', granted_amount: 800, captcha: null }, result: 'ok', v7code: 0 } }],
  ])
  const r = await runMonthlyClaim(CRED, { fetchImpl: impl, browserPath: null })
  assert.equal(r.ok, true)
  assert.equal(r.grantedAmount, 800)
  assert.deepEqual(calls.map((c) => c.url.split('/').pop()), ['status', 'auto_claim'])
})

test('runMonthlyClaim：manual_claim 时起临时页并把验证结果提交领取（端到端，不碰真实网络）', async () => {
  const claimed = { data: { status: 'claimed', auto_claim_enabled: false, reward_amount: 800, granted_amount: 800 }, result: 'ok', v7code: 0 }
  const { impl, calls } = mockFetch([
    ['/status', { body: MANUAL }],
    ['/claim', { body: claimed }],
  ])
  let pageUrl = null
  let pageHtml = ''
  const r = await runMonthlyClaim(CRED, {
    fetchImpl: impl,
    browserPath: null,
    timeoutMs: 5000,
    onReady: (u) => {
      pageUrl = u
      // 模拟浏览器窗口：先取页面，再把极验的 getValidate() 结果 POST 回同一个一次性前缀下的 /validate
      ;(async () => {
        const page = await fetch(u)
        pageHtml = await page.text()
        const base = u.slice(0, u.lastIndexOf('/', u.length - 1))
        const res = await fetch(base + '/validate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(VALIDATE) })
        const j = await res.json()
        assert.equal(j.ok, true)
      })().catch((e) => { pageHtml = 'ERR:' + e.message })
    },
  })
  assert.equal(r.ok, true)
  assert.equal(r.grantedAmount, 800)
  assert.deepEqual(calls.map((c) => c.url.split('/').pop()), ['status', 'claim'])
  assert.equal(JSON.parse(calls[1].body.captcha_params).lot_number, VALIDATE.lot_number)
  assert.ok(pageUrl)
  assert.match(pageHtml, /gt4\.js/)
  assert.match(pageHtml, new RegExp(VALIDATE.captcha_id))
})

test('runMonthlyClaim：拿到页面但没提交验证 → 超时返回', async () => {
  const { impl } = mockFetch([['/status', { body: MANUAL }]])
  const r = await runMonthlyClaim(CRED, { fetchImpl: impl, browserPath: null, timeoutMs: 300 })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'timeout')
})

test('runMonthlyClaim：并发第二个请求返回 busy', async () => {
  const { impl } = mockFetch([['/status', { body: MANUAL }], ['/claim', { body: { data: { status: 'claimed', granted_amount: 800 }, result: 'ok', v7code: 0 } }]])
  const first = runMonthlyClaim(CRED, {
    fetchImpl: impl,
    browserPath: null,
    timeoutMs: 5000,
    onReady: (u) => {
      ;(async () => {
        await new Promise((r) => setTimeout(r, 80))
        const base = u.slice(0, u.lastIndexOf('/', u.length - 1))
        await fetch(base + '/validate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(VALIDATE) })
      })().catch(() => {})
    },
  })
  await new Promise((r) => setTimeout(r, 30))
  const second = await runMonthlyClaim(CRED, { fetchImpl: impl, browserPath: null })
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'busy')
  const r = await first
  assert.equal(r.ok, true)
})

test('runMonthlyClaim：没有可领权益时返回错误', async () => {
  const { impl } = mockFetch([['/status', { body: { data: { ...MANUAL.data, status: 'not_eligible', captcha: null }, result: 'ok', v7code: 0 } }]])
  const r = await runMonthlyClaim(CRED, { fetchImpl: impl, browserPath: null })
  assert.equal(r.ok, false)
  assert.match(r.error, /not_eligible/)
})
