/**
 * DSH 思考档位映射（thinkingLevelMap）。
 *
 * ## 背景
 *
 * 灵犀上游（`/api/aioffice/v1/sessions/plans` 与 app-server `model/list`）给内置模型
 * 的 `reasoning_efforts` 只有两种真实形态：
 *
 * - `["low", "high", "max"]`（声明了档位的模型）
 * - 没有该字段（`pro` / `max` / `mimo-v2.6-pro` / `hy4` / `hy4-flash` 等，不支持选档位）
 *
 * 官方灵犀客户端的内置模型也只渲染 `low / high / max`（「低 / 高 / 超高」）；
 * 没有 `reasoning_efforts` 的模型不渲染思考强度控件。
 *
 * ## DSH 的判定规则（0.3.0-rc.5 与 0.4.0-alpha.1 的 `getSupportedThinkingLevels` 相同）
 *
 * ```js
 * THINKING_LEVELS.filter((level) => {
 *   const mapped = model.thinkingLevelMap?.[level]
 *   if (mapped === null) return false
 *   if (level === 'xhigh' || level === 'max') return mapped !== undefined
 *   return true
 * })
 * ```
 *
 * 它只隐藏值为 `null` 的档位；键没写（`undefined`）时，`off / minimal / low / medium / high`
 * 都会被当成「支持」而出现在模型选择器里。所以 `thinkingLevelMap` 必须把 DSH 认识的
 * 7 个档位**全部显式写出**：上游声明过的映射为自身，其余写 `null`。
 *
 * ## 没有 `reasoning_efforts` 的模型
 *
 * 上游没有档位可选。把 `reasoning` 设为 `false` 后 DSH 不展示思考档位菜单（`reasoningInfo`
 * 返回 `{}`）。这不影响思考文本的显示：pi-ai 解析 `reasoning_content` 与 DSH 组装
 * `reasoning-delta` 都不看 `model.reasoning`。如果保留 `reasoning: true`，DSH 要求
 * `reasoning.efforts` 非空，只能编一个假档位出来，所以这里选择 `reasoning: false`。
 */

/** DSH 认识的思考档位，顺序与 DSH 的 THINKING_LEVELS 一致。 */
export const DSH_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * 把上游 `reasoning_efforts` 转成 DSH 的 `thinkingLevelMap` 与 `reasoning` 元数据。
 *
 * - 有档位：`reasoning: true`，`thinkingLevelMap` 中上游声明的档位映射为自身，其余（含 `off`）为 `null`
 * - 没有档位/空数组/非数组：`reasoning: false`，`thinkingLevelMap` 全为 `null`
 *
 * @param {unknown} reasoningEfforts 上游声明的 `reasoning_efforts`
 * @returns {{ reasoning: boolean, thinkingLevelMap: Record<string, string|null> }}
 */
export function thinkingLevelMetaFor(reasoningEfforts) {
  const declared = Array.isArray(reasoningEfforts)
    ? reasoningEfforts.filter((e) => typeof e === 'string' && e.length > 0)
    : []
  const offered = DSH_THINKING_LEVELS.filter((level) => declared.includes(level))
  const thinkingLevelMap = {}
  for (const level of DSH_THINKING_LEVELS) {
    thinkingLevelMap[level] = offered.includes(level) ? level : null
  }
  return { reasoning: offered.length > 0, thinkingLevelMap }
}

/**
 * 免费通道（`lingxi` / `model-s`）没有思考档位，只有 `thinking: enabled | auto | disabled`
 * 三态开关；插件对用户只保留两态：
 *
 * - `off` → 关（`thinking = disabled`）
 * - `high` → 开（`thinking = enabled`，真正的思考流）
 *
 * 其余 DSH 档位显式写 `null`，避免 `minimal / low / medium` 漏出来变成假档位。
 */
export const TWO_STATE_THINKING_LEVEL_MAP = Object.freeze({
  off: 'off',
  minimal: null,
  low: null,
  medium: null,
  high: 'high',
  xhigh: null,
  max: null,
})
