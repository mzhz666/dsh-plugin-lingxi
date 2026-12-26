/**
 * 体验版每月智点领取的**交互流程**（在插件自己的回环小窗口里完成极验）。
 *
 * 上游 `manual_claim` 状态下必须过极验（Geetest v4）人机验证：
 *   1. `POST /privileges/monthly/status` → `status: 'manual_claim'` + `captcha.captcha_id`
 *   2. 页面用官方 `gt4.js` 渲染滑块，用户**亲自**拖动通过
 *   3. `getValidate()` 的四个字段 → `POST /privileges/monthly/claim`
 *
 * 这里起的临时 HTTP 服务只监听 127.0.0.1 的随机端口，路径里带一次性随机 token；
 * 页面不接触任何 Cookie/凭据，验证结果回传给插件进程后由它带着登录态提交。
 * 不缓存、不重放验证结果；每次领取都重新开窗验证。
 *
 * @module monthly-claim-flow
 */

import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  GEETEST_SCRIPT_URL,
  isSafeCaptchaId,
  renderMonthlyCaptchaPage,
  fetchMonthlyStatus,
  autoClaimMonthly,
  claimMonthlyPrivilege,
} from './monthly-privilege.js'

/** 当前进行中的领取流程（同一时间只允许一个窗口） */
let activeFlow = null

/** 与 index.js 的 BROWSER_CANDIDATES 一致：优先本机 Edge / Chrome */
export function defaultBrowserPath() {
  const pf = process.env.ProgramFiles
  const pf86 = process.env['ProgramFiles(x86)']
  const candidates = [
    pf86 && `${pf86}\\Microsoft\\Edge\\Application\\msedge.exe`,
    pf && `${pf}\\Microsoft\\Edge\\Application\\msedge.exe`,
    pf && `${pf}\\Google\\Chrome\\Application\\chrome.exe`,
    pf86 && `${pf86}\\Google\\Chrome\\Application\\chrome.exe`,
  ]
  for (const p of candidates) {
    try {
      if (p && existsSync(p)) return p
    } catch {
      /* 候选路径不可读，继续下一个 */
    }
  }
  return null
}

/** 测试用：当前是否有流程在跑 */
export function isMonthlyFlowActive() {
  return activeFlow !== null
}

function readBody(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    let raw = ''
    let bytes = 0
    req.on('data', (c) => {
      bytes += c.length
      if (bytes > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      raw += c
    })
    req.on('end', () => resolve(raw))
    req.on('error', reject)
  })
}

/**
 * 执行一次「领取每月体验版智点」。
 *
 * @param {object} cred 当前账号凭据（含 kso_sid / wps_sid / uid）
 * @param {{ logger?: object, timeoutMs?: number, browserPath?: string|null, fetchImpl?: typeof fetch }} [opts]
 * @returns {Promise<{ok:boolean, already?:boolean, grantedAmount?:number, rewardAmount?:number, status?:string, message?:string, error?:string, reason?:string}>}
 */
export async function runMonthlyClaim(cred, opts = {}) {
  const { logger, fetchImpl } = opts
  if (activeFlow) return { ok: false, reason: 'busy', error: '已有一个领取窗口在等待验证，请先完成或关闭它' }

  const flow = { cancelled: false, finish: null }
  activeFlow = flow
  try {
    return await runFlow(cred, opts, flow)
  } finally {
    activeFlow = null
  }
}

async function runFlow(cred, opts, flow) {
  const { logger, fetchImpl } = opts
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 180000

  // 1) 先查当前状态
  const st = await fetchMonthlyStatus(cred, { fetchImpl })
  if (!st) return { ok: false, error: '读取每月权益状态失败（凭据可能已过期）' }
  if (st.status === 'claimed' || st.grantedAmount > 0) {
    return {
      ok: true,
      already: true,
      grantedAmount: st.grantedAmount,
      rewardAmount: st.rewardAmount,
      status: st.status,
      message: '本月体验版智点已经领过了',
    }
  }

  // 2) 白名单账号（auto_claim）：直接让上游自动发放，无需验证
  if (st.status === 'auto_claim') {
    const r = await autoClaimMonthly(cred, { fetchImpl })
    if (!r.ok) return { ok: false, error: r.error || '自动发放失败' }
    if (r.grantedAmount > 0 || r.status === 'claimed') {
      return {
        ok: true,
        already: false,
        grantedAmount: r.grantedAmount,
        rewardAmount: r.rewardAmount || st.rewardAmount,
        status: 'claimed',
        message: '已领取本月体验版智点',
      }
    }
    // 自动没发成、转人工验证
    if (r.status !== 'manual_claim') return { ok: false, error: '每月权益状态异常：' + (r.status || '未知') }
    st.status = 'manual_claim'
    st.captcha = r.captcha
    if (r.rewardAmount > 0) st.rewardAmount = r.rewardAmount
  }

  // 3) 需要人机验证
  if (st.status !== 'manual_claim') {
    return { ok: false, error: '当前账号没有可领取的每月体验版权益（状态：' + (st.status || '未知') + '）' }
  }
  if (!st.captcha || st.captcha.type !== 'geetest' || !isSafeCaptchaId(st.captcha.captchaId)) {
    return { ok: false, error: '上游要求验证，但没有返回可用的极验配置' }
  }

  const token = randomBytes(18).toString('hex')
  const prefix = `/m/${token}`
  const html = renderMonthlyCaptchaPage({ captchaId: st.captcha.captchaId, rewardAmount: st.rewardAmount || 800 })

  /** 等用户完成验证（或超时 / 关窗） */
  const outcome = await new Promise((resolve) => {
    let settled = false
    let child = null
    let profileDir = null
    let timer = null

    const finish = (r) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        server.close()
        server.closeAllConnections?.()
      } catch {}
      try {
        child?.kill()
      } catch {}
      if (profileDir) {
        const dir = profileDir
        setTimeout(() => {
          try {
            rmSync(dir, { recursive: true, force: true })
          } catch {}
        }, 2500)
      }
      resolve(r)
    }
    flow.finish = finish
    flow.abort = (reason) => finish({ ok: false, reason: reason || 'cancelled', error: '已取消领取' })

    const server = createServer(async (req, res) => {
      const send = (status, headers, body) => {
        res.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers })
        res.end(body)
      }
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (!url.pathname.startsWith(prefix)) return send(404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'not found')
        const sub = url.pathname.slice(prefix.length) || '/'
        if (req.method === 'GET' && (sub === '/' || sub === '/index.html')) {
          return send(200, { 'Content-Type': 'text/html; charset=utf-8' }, html)
        }
        if (req.method === 'POST' && sub === '/validate') {
          if (settled) return send(200, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify({ ok: false, error: '窗口已完成或已关闭' }))
          let body = null
          try {
            body = JSON.parse(await readBody(req))
          } catch {
            return send(400, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify({ ok: false, error: 'bad body' }))
          }
          logger?.info?.('dsh-connect-lingxi: 正在提交每月体验版智点领取')
          const r = await claimMonthlyPrivilege(cred, body, { fetchImpl })
          if (r.ok) {
            const granted = r.grantedAmount > 0 ? r.grantedAmount : st.rewardAmount
            logger?.info?.(`dsh-connect-lingxi: 每月体验版智点领取成功 +${granted}`)
            send(
              200,
              { 'Content-Type': 'application/json; charset=utf-8' },
              JSON.stringify({ ok: true, message: `已领取本月体验版智点 +${granted}`, grantedAmount: granted }),
            )
            finish({ ok: true, already: false, grantedAmount: granted, rewardAmount: st.rewardAmount, status: r.status || 'claimed', message: `已领取本月体验版智点 +${granted}` })
          } else {
            logger?.warn?.(`dsh-connect-lingxi: 每月体验版智点领取失败 — ${r.error}`)
            send(200, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify({ ok: false, error: r.error || '领取失败，请重试' }))
          }
          return
        }
        if (req.method === 'POST' && sub === '/cancel') {
          send(200, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify({ ok: true }))
          finish({ ok: false, reason: 'cancelled', error: '已取消领取' })
          return
        }
        send(404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'not found')
      } catch (e) {
        try {
          send(500, { 'Content-Type': 'text/plain; charset=utf-8' }, 'error')
        } catch {}
      }
    })

    server.on('error', (e) => finish({ ok: false, error: '无法启动验证窗口：' + String(e?.message ?? e) }))
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      const pageUrl = `http://127.0.0.1:${port}${prefix}/`
      flow.pageUrl = pageUrl
      try {
        opts.onReady?.(pageUrl)
      } catch {}
      timer = setTimeout(() => finish({ ok: false, reason: 'timeout', error: `等待验证超时（${Math.round(timeoutMs / 1000)} 秒），请重新点「领取」` }), timeoutMs)

      const browser = opts.browserPath === undefined ? defaultBrowserPath() : opts.browserPath
      if (!browser) {
        // 没有可用的 Edge / Chrome：不自动开窗口，把地址交给调用方（仍等待用户手动打开或超时）
        flow.manualUrl = pageUrl
        return
      }
      try {
        profileDir = mkdtempSync(join(tmpdir(), 'lingxi-monthly-'))
        child = spawn(
          browser,
          [
            `--app=${pageUrl}`,
            `--user-data-dir=${profileDir}`,
            '--no-first-run',
            '--no-default-browser-check',
            '--window-size=480,680',
          ],
          { stdio: 'ignore' },
        )
        child.on('exit', () => {
          // 用户直接关掉验证窗口 → 视为取消
          setTimeout(() => finish({ ok: false, reason: 'cancelled', error: '验证窗口已关闭，未完成领取' }), 300)
        })
        child.on('error', (e) => finish({ ok: false, error: '无法打开验证窗口：' + String(e?.message ?? e) }))
      } catch (e) {
        finish({ ok: false, error: '无法打开验证窗口：' + String(e?.message ?? e) })
      }
    })
  })
  return outcome
}
