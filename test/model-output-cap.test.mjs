/**
 * 默认输出上限按模型真实能力取值（两个通道）的离线测试：
 *   - lib/model-limits.js：outputReserveOf / resolveModelMaxOutputTokens / pickRequestMaxTokens
 *   - lib/http-chat.js：DSH 未传 max_tokens 时用 resolveMaxTokens(modelId) 的结果；
 *     显式 max_tokens / max_completion_tokens 优先；取不到能力时退回 defaultMaxTokens
 *   - lib/appserver-rpc.js：buildRunStartParams 在给了 maxTokens 时写顶层 max_tokens，未给则省略
 * 不联网、不启动 RPC 进程、不消耗智点。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  outputReserveOf,
  resolveModelMaxOutputTokens,
  pickRequestMaxTokens,
  MODEL_OUTPUT_FALLBACK_TOKENS,
} from '../lib/model-limits.js'
import { handleHttpChat } from '../lib/http-chat.js'
import { buildRunStartParams } from '../lib/appserver-rpc.js'

// 2026-12-31 只读查询到的上游真实目录片段（/api/aioffice/v1/sessions/plans）
const LIVE_DIR = [
  { model_name: 'deepseek-v4.1-flash-1214', max_context_tokens: 1048576, max_new_tokens: 393216 },
  { model_name: 'deepseek-v4-pro-0813', max_context_tokens: 1048576, max_new_tokens: 393216 },
  { model_name: 'qwen3.8_flash', max_context_tokens: 1048576, max_new_tokens: 131072 },
  { model_name: 'qwen4_max', max_context_tokens: 1000000, max_new_tokens: 262144 },
  { model_name: 'doubao-seed-2-2-turbo-261215', max_context_tokens: 1048576, max_new_tokens: 262144 },
  { model_name: 'kimi-k3.1-pro', max_context_tokens: 1048576, max_new_tokens: 1048576 },
  { model_name: 'hy4', max_context_tokens: 1048576, max_new_tokens: 65536 },
  { model_name: 'hy4-flash', max_context_tokens: 1048576, max_new_tokens: 65536 },
  { model_name: 'no-declared-output', max_context_tokens: 1048576 },
  { model_name: 'zero-window-bad-output', max_context_tokens: 0, max_new_tokens: 0 },
]
const FALLBACK_TABLE = [{ model_name: 'legacy-fallback-model', max_context_tokens: 1048576, max_new_tokens: 131072 }]

test('outputReserveOf：上游 max_new_tokens 有效 → min(max_new_tokens, floor(W×0.25))；缺省/非法用 fallback 且仍受 W×0.25 限制', () => {
  assert.equal(outputReserveOf(1048576, 393216), 262144)
  assert.equal(outputReserveOf(1048576, 131072), 131072)
  assert.equal(outputReserveOf(1000000, 262144), 250000)
  assert.equal(outputReserveOf(262144, 262144), 65536)
  assert.equal(outputReserveOf(1048576, 1048576), 262144)
  assert.equal(outputReserveOf(1048576, 0), 8192)
  assert.equal(outputReserveOf(1048576, undefined), 8192)
  assert.equal(outputReserveOf(20000, undefined), 5000)
  assert.equal(outputReserveOf(20000, undefined, 4096), 4096)
  assert.equal(outputReserveOf(1000, undefined, 4096), 250)
  assert.equal(outputReserveOf(0, 393216), 8192) // 窗口未知 → fallback
  assert.equal(outputReserveOf(1048576, 393216, 4096), 262144)
  assert.equal(MODEL_OUTPUT_FALLBACK_TOKENS, 8192)
})

test('resolveModelMaxOutputTokens：按真实上游目录逐模型取值（deepseek-v4.1-flash-1214 = 262144，不再是 8192）', () => {
  const opts = { fallback: 8192, fallbackModels: FALLBACK_TABLE, defaultContextWindow: 1048576 }
  assert.equal(resolveModelMaxOutputTokens(LIVE_DIR, 'deepseek-v4.1-flash-1214', opts), 262144)
  assert.equal(resolveModelMaxOutputTokens(LIVE_DIR, 'deepseek-v4-pro-0813', opts), 262144)
  assert.equal(resolveModelMaxOutputTokens(LIVE_DIR, 'qwen3.8_flash', opts), 131072)
  assert.equal(resolveModelMaxOutputTokens(LIVE_DIR, 'qwen4_max', opts), 250000)
  assert.equal(resolveModelMaxOutputTokens(LIVE_DIR, 'doubao-seed-2-2-turbo-261215', opts), 262144)
  assert.equal(resolveModelMaxOutputTokens(LIVE_DIR, 'kimi-k3.1-pro', opts), 262144)
  assert.equal(resolveModelMaxOutputTokens(LIVE_DIR, 'hy4', opts), 65536)
  assert.equal(resolveModelMaxOutputTokens(LIVE_DIR, 'hy4-flash', opts), 65536)
  // 条目没有 max_new_tokens → fallback 8192（仍受窗口 25% 限制）
  assert.equal(resolveModelMaxOutputTokens(LIVE_DIR, 'no-declared-output', opts), 8192)
  // 条目 max_new_tokens=0、context=0 → fallback 8192（defaultContextWindow 生效）
  assert.equal(resolveModelMaxOutputTokens(LIVE_DIR, 'zero-window-bad-output', opts), 8192)
})

test('resolveModelMaxOutputTokens：主目录找不到查 fallbackModels；都找不到/空 id 才退回 fallback', () => {
  const opts = { fallback: 8192, fallbackModels: FALLBACK_TABLE }
  assert.equal(resolveModelMaxOutputTokens(LIVE_DIR, 'legacy-fallback-model', opts), 131072)
  assert.equal(resolveModelMaxOutputTokens([], 'legacy-fallback-model', opts), 131072)
  assert.equal(resolveModelMaxOutputTokens(LIVE_DIR, 'unknown-model-xyz', opts), 8192)
  assert.equal(resolveModelMaxOutputTokens([], 'unknown-model-xyz', { fallback: 1234 }), 1234)
  assert.equal(resolveModelMaxOutputTokens(LIVE_DIR, '', opts), 8192)
  assert.equal(resolveModelMaxOutputTokens(null, 'hy4', opts), 8192)
  // 支持 id 字段（已归一化对象）
  assert.equal(resolveModelMaxOutputTokens([{ id: 'x', max_context_tokens: 1048576, max_new_tokens: 65536 }], 'x', opts), 65536)
})

test('pickRequestMaxTokens：优先级 显式 max_tokens / max_completion_tokens > 模型真实能力 > fallback > none', () => {
  const resolve = (id) => (id === 'deepseek-v4.1-flash-1214' ? 262144 : 0)
  // 1) 显式优先（标题生成 64），即使模型能力更大
  assert.deepEqual(pickRequestMaxTokens({ body: { max_tokens: 64 }, modelId: 'deepseek-v4.1-flash-1214', resolveMaxTokens: resolve, fallbackTokens: 8192 }), { value: 64, source: 'explicit' })
  assert.deepEqual(pickRequestMaxTokens({ body: { max_completion_tokens: 32 }, modelId: 'deepseek-v4.1-flash-1214', resolveMaxTokens: resolve, fallbackTokens: 8192 }), { value: 32, source: 'explicit' })
  // 2) DSH 未传（主对话）→ 模型真实能力
  assert.deepEqual(pickRequestMaxTokens({ body: {}, modelId: 'deepseek-v4.1-flash-1214', resolveMaxTokens: resolve, fallbackTokens: 8192 }), { value: 262144, source: 'model-capability' })
  // 3) resolver 拿不到 → fallback（HTTP 有 8192 / 4096，RPC 传 null → none）
  assert.deepEqual(pickRequestMaxTokens({ body: {}, modelId: 'unknown', resolveMaxTokens: resolve, fallbackTokens: 8192 }), { value: 8192, source: 'default' })
  assert.deepEqual(pickRequestMaxTokens({ body: {}, modelId: 'unknown', resolveMaxTokens: resolve, fallbackTokens: null }), { value: null, source: 'none' })
  // resolver 抛错不抛出，走兜底
  assert.deepEqual(pickRequestMaxTokens({ body: {}, modelId: 'x', resolveMaxTokens: () => { throw new Error('boom') }, fallbackTokens: 4096 }), { value: 4096, source: 'default' })
  // 非法显式值忽略：0 / 负数 / NaN / 非数字字符串
  assert.deepEqual(pickRequestMaxTokens({ body: { max_tokens: 0, max_completion_tokens: -5 }, modelId: 'deepseek-v4.1-flash-1214', resolveMaxTokens: resolve, fallbackTokens: 8192 }), { value: 262144, source: 'model-capability' })
  assert.deepEqual(pickRequestMaxTokens({ body: { max_tokens: 'abc' }, modelId: 'hy4', resolveMaxTokens: () => 65536, fallbackTokens: 8192 }), { value: 65536, source: 'model-capability' })
  // 小数向下取整；resolver 返回 0 视为无效
  assert.deepEqual(pickRequestMaxTokens({ body: { max_tokens: 64.9 }, modelId: 'x', resolveMaxTokens: resolve, fallbackTokens: 8192 }), { value: 64, source: 'explicit' })
  assert.deepEqual(pickRequestMaxTokens({ body: {}, modelId: 'zero', resolveMaxTokens: () => 0, fallbackTokens: 8192 }), { value: 8192, source: 'default' })
})

// ── HTTP handler 实际发出的 req.maxTokens ──
function mkRes() {
  return {
    writableEnded: false,
    headersSent: false,
    statusCode: 0,
    chunks: [],
    on() { return this },
    writeHead(status) { this.statusCode = status; this.headersSent = true; return this },
    write(c) { this.chunks.push(String(c)); return true },
    end(c) { if (c) this.chunks.push(String(c)); this.writableEnded = true; return this },
  }
}
async function runHttp({ body, depsExtra = {} }) {
  const seen = []
  const client = {
    async* run(req) {
      seen.push(req)
      yield { type: 'text', text: 'OK' }
      yield { type: 'end', finishReason: 'stop', usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }
    },
  }
  const res = mkRes()
  const req = {}
  const deps = {
    client,
    logger: { info() {}, warn() {} },
    verbose: false,
    toolsEnabled: false,
    isToolAllowed: () => true,
    defaultMaxTokens: 8192,
    ...depsExtra,
  }
  await handleHttpChat(req, res, { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }], stream: true, ...body }, deps)
  return { seen, res }
}

test('HTTP handleHttpChat：DSH 未传 max_tokens → 用 resolveMaxTokens(modelId) 的真实能力值（deepseek-v4.1-flash-1214 → 262144）', async () => {
  const resolveMaxTokens = (id) => resolveModelMaxOutputTokens(LIVE_DIR, id, { fallback: 8192, fallbackModels: FALLBACK_TABLE, defaultContextWindow: 1048576 })
  const { seen, res } = await runHttp({ body: {}, depsExtra: { resolveMaxTokens } })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].maxTokens, 262144)
  assert.equal(res.statusCode, 200)
  assert.ok(res.chunks.join('').includes('[DONE]'))

  const q = await runHttp({ body: { model: 'qwen3.8_flash' }, depsExtra: { resolveMaxTokens } })
  assert.equal(q.seen[0].maxTokens, 131072)
  const h = await runHttp({ body: { model: 'hy4-flash' }, depsExtra: { resolveMaxTokens } })
  assert.equal(h.seen[0].maxTokens, 65536)
})

test('HTTP handleHttpChat：显式 body.max_tokens / max_completion_tokens 优先（如标题 64），不被模型能力覆盖', async () => {
  const resolveMaxTokens = () => 262144
  const a = await runHttp({ body: { max_tokens: 64 }, depsExtra: { resolveMaxTokens } })
  assert.equal(a.seen[0].maxTokens, 64)
  const b = await runHttp({ body: { max_completion_tokens: 32 }, depsExtra: { resolveMaxTokens } })
  assert.equal(b.seen[0].maxTokens, 32)
})

test('HTTP handleHttpChat：取不到模型能力（无 resolver / resolver 抛错 / 返回 0）→ 退回 defaultMaxTokens（旧行为）', async () => {
  const a = await runHttp({ body: {}, depsExtra: {} })
  assert.equal(a.seen[0].maxTokens, 8192)
  const b = await runHttp({ body: {}, depsExtra: { resolveMaxTokens: () => { throw new Error('no catalog') } } })
  assert.equal(b.seen[0].maxTokens, 8192)
  const c = await runHttp({ body: {}, depsExtra: { resolveMaxTokens: () => 0, defaultMaxTokens: 4096 } })
  assert.equal(c.seen[0].maxTokens, 4096)
})

// ── appserver-rpc：run/start 请求体 ──
test('buildRunStartParams：给了 maxTokens → 顶层带 max_tokens（整数）；同时保留 action/prompt/model/agent_input', () => {
  const p = buildRunStartParams({
    sid: 'sid-1',
    text: 'hello',
    model: { provider: 'lingxi', model_name: 'deepseek-v4.1-flash-1214' },
    effort: 'high',
    maxTokens: 262144,
  })
  assert.equal(p.action, 'chat')
  assert.equal(p.session_id, 'sid-1')
  assert.equal(p.prompt, 'hello')
  assert.deepEqual(p.model, { provider: 'lingxi', model_name: 'deepseek-v4.1-flash-1214' })
  assert.equal(p.max_tokens, 262144)
  assert.equal(p.agent_input.text, 'hello')
  assert.equal(p.agent_input.reasoning_effort, 'high')
  assert.deepEqual(p.agent_input.skills, [])
  // max_tokens 只在顶层，不在 agent_input 里重复
  assert.equal('max_tokens' in p.agent_input, false)
  // 小数取整
  assert.equal(buildRunStartParams({ sid: 's', text: 't', model: {}, maxTokens: 100.9 }).max_tokens, 100)
})

test('buildRunStartParams：未给 / 非法 maxTokens（undefined/null/0/负/NaN）→ 整个 max_tokens 字段省略（探测/专家对话保持原样）', () => {
  for (const bad of [undefined, null, 0, -1, NaN, 'abc', Infinity]) {
    const p = buildRunStartParams({ sid: 's', text: 't', model: {}, maxTokens: bad })
    assert.equal(Object.prototype.hasOwnProperty.call(p, 'max_tokens'), false, 'should omit for ' + String(bad))
  }
  const base = buildRunStartParams({ sid: 's', text: 't', model: {} })
  assert.equal(Object.prototype.hasOwnProperty.call(base, 'max_tokens'), false)
  assert.equal(base.agent_input.reasoning_effort, undefined)
  assert.deepEqual(base.agent_input.skills, [])
})
