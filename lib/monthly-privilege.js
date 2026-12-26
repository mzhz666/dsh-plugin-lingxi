/**
 * 灵犀「体验版每月免费权益」（每月 800 智点）领取客户端。
 *
 * ## 上游接口（2026-12-26 从灵犀桌面客户端 2.0.0 的 renderer 包与实时抓包确认）
 *
 * | 用途 | 方法与路径 | 说明 |
 * |---|---|---|
 * | 查状态 | `POST /api/public/v1/privileges/monthly/status` | 返回 `{ status, auto_claim_enabled, reward_amount, granted_amount, next_claim_at?, captcha? }` |
 * | 自动发放 | `POST /api/public/v1/privileges/monthly/auto_claim` | 仅 `status === 'auto_claim'` 时有意义 |
 * | 手动领取 | `POST /api/public/v1/privileges/monthly/claim` | 需要极验（Geetest v4）验证结果 |
 *
 * 该接口与成长计划（`/growth_plan`）无关，是独立的「付费页 / 体验版每月免费权益」入口：
 * 桌面客户端在付费页看到 `manual_claim` 时渲染一个极验组件，用户拖动滑块通过后把
 * `getValidate()` 的四个字段放进 `captcha_params`（JSON 字符串）提交：
 *
 * ```json
 * { "captcha_type": "geetest",
 *   "captcha_params": "{\"lot_number\":\"…\",\"captcha_output\":\"…\",\"pass_token\":\"…\",\"gen_time\":\"…\"}" }
 * ```
 *
 * 2026-12-26 实测本机账号：`status = manual_claim`、`reward_amount = 800`、
 * `auto_claim_enabled = false`、`captcha = { type: 'geetest', captcha_id: '65767a88…' }`；
 * 直接调 `auto_claim` 仍返回 `manual_claim / granted_amount = 0`，说明这一步必须过人机验证，
 * 插件能做的是：提供状态查询、在浏览器窗口里渲染与官方客户端相同的极验组件、
 * 用户亲自完成验证后由插件代为提交并回读余额。
 *
 * @module monthly-privilege
 */

const BASE = 'https://lingxi.wps.cn'
const MONTHLY_PATH = '/api/public/v1/privileges/monthly'

/** 页面里用来展示的 HTML 转义 */
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

/** 极验 v4 官方加载脚本（与灵犀客户端 `scriptUrl` 一致） */
export const GEETEST_SCRIPT_URL = 'https://static.geetest.com/v4/gt4.js'

/** 等待用户完成验证的默认时长 */
export const MONTHLY_CAPTCHA_TIMEOUT_MS = 180000

/** 形如极验 captcha_id 的安全字符串（会嵌进页面脚本，必须严格校验） */
export function isSafeCaptchaId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(id)
}

/**
 * 把上游返回的 `data` 归一化。
 * @param {any} data
 */
export function normalizeMonthly(data) {
  const d = data && typeof data === 'object' ? data : {}
  const rawCaptcha = d.captcha && typeof d.captcha === 'object' ? d.captcha : null
  const captcha =
    rawCaptcha && typeof rawCaptcha.type === 'string' && typeof rawCaptcha.captcha_id === 'string'
      ? { type: rawCaptcha.type, captchaId: rawCaptcha.captcha_id }
      : null
  return {
    status: typeof d.status === 'string' ? d.status : '',
    autoClaimEnabled: d.auto_claim_enabled === true,
    rewardAmount: Number(d.reward_amount) > 0 ? Number(d.reward_amount) : 0,
    grantedAmount: Number(d.granted_amount) > 0 ? Number(d.granted_amount) : 0,
    nextClaimAt: typeof d.next_claim_at === 'string' ? d.next_claim_at : null,
    captcha,
  }
}

/**
 * 由极验 `getValidate()` 结果组装领取请求体。字段不全或非法返回 null。
 * @param {any} validate
 * @returns {{captcha_type:string, captcha_params:string}|null}
 */
export function buildCaptchaPayload(validate) {
  if (!validate || typeof validate !== 'object') return null
  const params = {}
  for (const field of ['lot_number', 'captcha_output', 'pass_token', 'gen_time']) {
    const v = validate[field]
    if (typeof v !== 'string' || v.length === 0 || v.length > 8192) return null
    params[field] = v
  }
  return { captcha_type: 'geetest', captcha_params: JSON.stringify(params) }
}

async function monthlyRequest(cred, sub, opts = {}) {
  const method = opts.method ?? 'POST'
  const headers = {
    'Content-Type': 'application/json',
    'X-Client-Type': 'wps-pc',
    'X-Client-Channel': 'lingxiapp',
    'X-Biz-Type': 'lingxi',
    'X-Client-Product': 'lingxi',
    'X-Client-Language': 'zh-CN',
    'User-Agent': 'Lingxi/1.3.41',
    Cookie: `kso_sid=${cred.kso_sid}; wps_sid=${cred.wps_sid}; uid=${cred.uid}`,
  }
  const fetchImpl = opts.fetchImpl ?? fetch
  try {
    const res = await fetchImpl(`${BASE}${MONTHLY_PATH}${sub}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20000),
    })
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      /* 非 JSON */
    }
    return { ok: res.ok, status: res.status, json }
  } catch (e) {
    return { ok: false, status: 0, json: null, error: String(e?.message ?? e) }
  }
}

function upstreamError(r) {
  return r?.json?.hint || r?.json?.msg || r?.error || `HTTP ${r?.status ?? 0}`
}

/**
 * 查询每月体验版权益状态（只读，无副作用）。
 * @returns {Promise<ReturnType<typeof normalizeMonthly>|null>} 失败返回 null
 */
export async function fetchMonthlyStatus(cred, opts = {}) {
  const r = await monthlyRequest(cred, '/status', opts)
  if (!r.ok || r.json?.result !== 'ok' || r.json?.v7code !== 0 || !r.json?.data) return null
  return normalizeMonthly(r.json.data)
}

/**
 * 尝试自动发放（仅当账号处于 `auto_claim` 白名单时上游会发放）。
 * @returns {Promise<{ok:true, status:string, autoClaimEnabled:boolean, rewardAmount:number, grantedAmount:number, nextClaimAt:string|null, captcha:object|null, raw:object}|{ok:false, error:string}>}
 */
export async function autoClaimMonthly(cred, opts = {}) {
  const r = await monthlyRequest(cred, '/auto_claim', opts)
  if (!r.ok || r.json?.result !== 'ok' || r.json?.v7code !== 0 || !r.json?.data) {
    return { ok: false, error: upstreamError(r) }
  }
  return { ok: true, ...normalizeMonthly(r.json.data), raw: r.json.data }
}

/**
 * 用极验验证结果提交手动领取。
 * @returns {Promise<{ok:true, status:string, autoClaimEnabled:boolean, rewardAmount:number, grantedAmount:number, nextClaimAt:string|null, captcha:object|null, raw:object}|{ok:false, error:string}>}
 */
export async function claimMonthlyPrivilege(cred, validate, opts = {}) {
  const payload = buildCaptchaPayload(validate)
  if (!payload) return { ok: false, error: '验证结果不完整或格式不正确' }
  const r = await monthlyRequest(cred, '/claim', { ...opts, method: 'POST', body: payload })
  if (!r.ok || r.json?.result !== 'ok' || r.json?.v7code !== 0 || !r.json?.data) {
    return { ok: false, error: upstreamError(r) }
  }
  return { ok: true, ...normalizeMonthly(r.json.data), raw: r.json.data }
}

/**
 * 渲染验证窗口页面（由插件临时起的回环 HTTP 服务提供）。
 *
 * 页面只做两件事：加载极验 v4、把 `getValidate()` 的四项回传给同一服务的 `/validate`。
 * 不含任何凭据；Cookie 只存在插件进程里。
 *
 * @param {{captchaId:string, rewardAmount?:number}} opts
 */
export function renderMonthlyCaptchaPage({ captchaId, rewardAmount = 800 }) {
  if (!isSafeCaptchaId(captchaId)) throw new Error('invalid captcha id')
  const amount = Number(rewardAmount) > 0 ? Math.floor(Number(rewardAmount)) : 800
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>灵犀 · 领取每月体验版智点</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    background: #f3f5fa; color: #1b2233; }
  @media (prefers-color-scheme: dark) { body { background: #14161c; color: #e8eaf0; } .card { background: #1d2029 !important; border-color: #2c3140 !important; } .sub, .hint { color: #9aa3b5 !important; } }
  .card { width: 420px; max-width: calc(100vw - 32px); background: #fff; border: 1px solid #e3e7f0;
    border-radius: 16px; padding: 28px 28px 22px; text-align: center; box-shadow: 0 10px 32px rgba(20, 30, 60, .08); }
  .badge { width: 52px; height: 52px; margin: 0 auto 12px; border-radius: 14px; display: flex; align-items: center; justify-content: center;
    font-size: 26px; color: #fff; background: linear-gradient(135deg, #5b6cff, #8a5cff); }
  h1 { font-size: 19px; margin: 0 0 6px; font-weight: 600; }
  .sub { margin: 0 0 18px; font-size: 13px; color: #69738a; }
  .sub b { color: #4f5fe8; font-size: 15px; }
  @media (prefers-color-scheme: dark) { .sub b { color: #9aa7ff; } }
  #captcha-box { min-height: 56px; margin: 0 0 12px; display: flex; justify-content: center; }
  .status { margin: 8px 0 6px; font-size: 13px; color: #4b5568; min-height: 18px; }
  .status.ok { color: #188a52; font-weight: 600; }
  .status.err { color: #c43b3b; }
  @media (prefers-color-scheme: dark) { .status { color: #b7c0d3; } .status.ok { color: #55d89a; } .status.err { color: #ff8a8a; } }
  .hint { font-size: 12px; color: #8b93a5; line-height: 1.6; margin: 6px 0 0; }
  .retry { margin-top: 12px; padding: 7px 22px; border: none; border-radius: 8px; background: #4f5fe8; color: #fff; font-size: 13px; cursor: pointer; }
</style>
</head>
<body>
<main class="card">
  <div class="badge">✦</div>
  <h1>领取本月体验版智点</h1>
  <p class="sub">灵犀体验版每月免费权益 · <b>+${amount} 智点</b></p>
  <div id="captcha-box"></div>
  <p id="status" class="status">正在加载安全验证…</p>
  <p class="hint">请在下方完成滑块验证，通过后智点会自动领取到当前登录的账号。<br>这个窗口只会打开这一次，领取完成后自动关闭。</p>
  <button id="retry" class="retry" hidden>重新验证</button>
</main>
<script src="${GEETEST_SCRIPT_URL}"></script>
<script>
(function () {
  var captchaId = ${JSON.stringify(captchaId)};
  var statusEl = document.getElementById('status');
  var retryEl = document.getElementById('retry');
  var busy = false;
  function setStatus(text, cls) { statusEl.textContent = text; statusEl.className = 'status' + (cls ? ' ' + cls : ''); }
  function fail(text) { setStatus(text, 'err'); retryEl.hidden = false; }
  retryEl.addEventListener('click', function () { window.location.reload(); });
  if (typeof window.initGeetest4 !== 'function') { fail('验证组件加载失败，请检查网络后重试'); return; }
  window.initGeetest4({ captchaId: captchaId, product: 'bind', language: 'zh-CN' }, function (cap) {
    try { cap.appendTo('#captcha-box'); } catch (e) {}
    cap.onReady(function () { setStatus('请完成下方安全验证'); try { cap.showCaptcha(); } catch (e) {} });
    cap.onSuccess(function () {
      var v = null;
      try { v = cap.getValidate(); } catch (e) {}
      if (!v || !v.lot_number || !v.captcha_output || !v.pass_token || !v.gen_time) { fail('验证结果不完整，请重新验证'); return; }
      busy = true;
      setStatus('验证通过，正在领取…');
      fetch('validate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (j && j.ok) {
            setStatus((j.message || '领取成功') + '，窗口稍后自动关闭', 'ok');
            setTimeout(function () { try { window.close(); } catch (e) {} }, 4000);
          } else {
            fail((j && j.error) || '领取失败，请重试');
          }
        })
        .catch(function () { fail('领取请求失败，请确认 DSH 仍在运行后重试'); });
    });
    cap.onFail(function () { if (!busy) setStatus('验证未通过，请重试', 'err'); });
    cap.onClose(function () { if (!busy) { setStatus('已关闭验证', 'err'); try { fetch('cancel', { method: 'POST' }); } catch (e) {} } });
    cap.onError(function (e) { if (!busy) fail('验证组件出错：' + ((e && e.message) || '未知错误')); });
  });
})();
</script>
</body>
</html>
`
}
