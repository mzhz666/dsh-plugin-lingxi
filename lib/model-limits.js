/**
 * 模型输出能力 → 单次请求默认 max_tokens。
 *
 * ## 为什么要有这个模块
 *
 * 上游模型目录（HTTP `/sessions/plans` 与 RPC `model/list`）给每个模型声明了
 * `max_context_tokens` 与 `max_new_tokens`。DSH 的 pi-ai 适配器只有在调用方
 * 显式给出请求级 `maxTokens` 时才会往请求体写顶层 `max_tokens`；主对话默认没有
 * 请求级上限，于是 HTTP handler 以前落到固定默认 `LINGXI_MAX_TOKENS = 8192`，
 * 模型思考到 8192 token 就被截断（`finish_reason: length` → DSH「已达到输出 token 上限」）。
 *
 * 现在两个通道的默认上限都按当前模型的真实能力取值：
 *   - HTTP：`handleHttpChat` 通过 `resolveMaxTokens(modelId)` 取；
 *   - RPC：`handleRpcChat` 通过 `resolveMaxTokens(modelId)` 取并传给 `run/start.max_tokens`。
 *
 * ## 取值公式（与 DSH 模型描述符 `toRpcPiModel().maxTokens` 同口径）
 *
 * ```
 * O = min(上游 max_new_tokens, floor(contextWindow × 0.25))
 * O = min(fallback, floor(contextWindow × 0.25))   // 上游 max_new_tokens 缺失/无效
 * ```
 *
 * 取 25% 上限的原因：DSH `compaction-basic` 用 `O` 计算上下文压力阈值
 * `floor(min(W × 0.8, W − O − B))`；部分模型 `max_new_tokens` 等于甚至超过整个窗口，
 * 不收紧会让 `W − O − B` 变负、整轮直接抛 `TargetPressureConfigError`。
 * 真实目录里 deepseek-v4.1-flash-1214 为 W=1048576、max_new_tokens=393216 → 262144。
 *
 * 仅当模型完全不在目录（含兜底表）里、拿不到任何能力信息时，才退回 `fallback`（8192）。
 *
 * 本模块纯函数、无 IO，HTTP / RPC 两个通道共用。
 *
 * @module dsh-connect-lingxi/model-limits
 */

/** 上游没有声明任何有效输出能力时的最终兜底（旧行为，尽量少走到） */
export const MODEL_OUTPUT_FALLBACK_TOKENS = 8192

/**
 * 模型的输出上限：上游声明的单次最大输出，但不超过上下文窗口的 25%。
 *
 * @param {number} contextWindow 模型上下文窗口（token）
 * @param {number|string|undefined|null} upstreamMaxNewTokens 上游声明的单次最大输出
 * @param {number} [fallback] 上游未声明有效值时的兜底（默认 8192）
 * @returns {number} 正整数 token 数
 */
export function outputReserveOf(contextWindow, upstreamMaxNewTokens, fallback = MODEL_OUTPUT_FALLBACK_TOKENS) {
  const fb = Number.isFinite(Number(fallback)) && Number(fallback) > 0 ? Math.floor(Number(fallback)) : MODEL_OUTPUT_FALLBACK_TOKENS
  const w = Number(contextWindow)
  if (!Number.isFinite(w) || w <= 0) {
    // 窗口未知：退回兜底，不做比例计算
    return fb
  }
  const ceiling = Math.floor(w * 0.25)
  const upstream = Number(upstreamMaxNewTokens)
  // 上游给了有效值就用它（只受 ceiling 限制）；缺失/无效才用兜底
  const wanted = Number.isFinite(upstream) && upstream > 0 ? Math.floor(upstream) : fb
  return Math.max(1, Math.min(wanted, ceiling))
}

/**
 * 从模型目录条目数组里找模型并计算其单次输出上限。
 *
 * @param {Array<object>} models 模型目录条目（HTTP `/sessions/plans` 归一化结果或 RPC model/list / 兜底表）
 * @param {string} modelId 模型 id（`model_name` 或 `id`）
 * @param {object} [opts]
 * @param {number} [opts.fallback=8192] 找不到模型或能力字段缺失时的兜底
 * @param {number} [opts.defaultContextWindow=1048576] 条目缺少 max_context_tokens 时的默认窗口（仅用于上限计算）
 * @param {Array<object>} [opts.fallbackModels] 主目录里找不到 modelId 时再查的兜底目录（例如 RPC_FALLBACK_MODELS）
 * @returns {number}
 */
export function resolveModelMaxOutputTokens(models, modelId, opts = {}) {
  const fallback =
    Number.isFinite(Number(opts.fallback)) && Number(opts.fallback) > 0 ? Math.floor(Number(opts.fallback)) : MODEL_OUTPUT_FALLBACK_TOKENS
  const wanted = String(modelId ?? '').trim()
  if (!wanted) return fallback
  const list = Array.isArray(models) ? models : []
  const hit = list.find((m) => m && (m.model_name === wanted || m.id === wanted))
  if (!hit) {
    // 主目录没有这个模型（例如目录尚未刷新/刷新失败）：再查调用方给的静态兜底表
    if (Array.isArray(opts.fallbackModels) && opts.fallbackModels.length > 0) {
      return resolveModelMaxOutputTokens(opts.fallbackModels, wanted, { ...opts, fallbackModels: undefined })
    }
    return fallback
  }
  const ctxWindow = Number(hit.max_context_tokens) > 0 ? Number(hit.max_context_tokens) : Number(opts.defaultContextWindow) || 1048576
  return outputReserveOf(ctxWindow, hit.max_new_tokens, fallback)
}

/**
 * 决定一次对话请求实际使用的 max_tokens（HTTP / RPC 两个 handler 共用）。
 *
 * 优先级：
 *   1. DSH 显式传入的 `body.max_tokens` / `body.max_completion_tokens`（正整数）→ 原样采用（source='explicit'）；
 *   2. `resolveMaxTokens(modelId)` 按当前模型真实能力算出的值 → source='model-capability'；
 *   3. `fallbackTokens` 给定时用它 → source='default'；HTTP handler 传 defaultMaxTokens，RPC handler 传 null；
 *   4. 都没有 → `{ value: null, source: 'none' }`（RPC 不传 max_tokens，交给 app-server 默认）。
 *
 * @param {object} input
 * @param {object} [input.body] DSH 发来的 OpenAI 兼容请求体
 * @param {string} input.modelId
 * @param {(modelId: string) => number} [input.resolveMaxTokens]
 * @param {number|null} [input.fallbackTokens]
 * @returns {{ value: number|null, source: 'explicit'|'model-capability'|'default'|'none' }}
 */
export function pickRequestMaxTokens(input = {}) {
  const body = input.body ?? {}
  const raw = Number(body.max_tokens) > 0 ? Number(body.max_tokens) : Number(body.max_completion_tokens) > 0 ? Number(body.max_completion_tokens) : null
  if (raw !== null && Number.isFinite(raw)) return { value: Math.max(1, Math.floor(raw)), source: 'explicit' }
  if (typeof input.resolveMaxTokens === 'function') {
    try {
      const v = Number(input.resolveMaxTokens(String(input.modelId ?? '')))
      if (Number.isFinite(v) && v > 0) return { value: Math.max(1, Math.floor(v)), source: 'model-capability' }
    } catch {
      /* 忽略：退回兜底 */
    }
  }
  const fb = Number(input.fallbackTokens)
  if (input.fallbackTokens !== null && input.fallbackTokens !== undefined && Number.isFinite(fb) && fb > 0) {
    return { value: Math.max(1, Math.floor(fb)), source: 'default' }
  }
  return { value: null, source: 'none' }
}
