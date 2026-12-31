/**
 * dsh-connect-lingxi — 把 WPS 灵犀接入 DeepSeek Harness
 *
 * ## 架构（与 dsh-connect-workbuddy 同形）
 *
 * ```
 * DSH ──pi-ai──▶ loopback shim（本插件内）──HTTP──▶ lingxi.wps.cn
 *                     │
 *                     └─ 注入 Cookie、把灵犀私有 SSE 翻成 OpenAI 兼容流
 * ```
 *
 * ## 三条真机实测事实（2026-11-22，不是推测）
 *
 * 1. 对话端点是 `POST /api/aigc/v3/assistant/sessions/{sid}/completions`，
 *    body 只有 `{ question, thinking }` —— **没有 messages 数组**。
 *
 * 2. 它回私有 SSE：`event:execution` + `data:{"type":"text_start"|"text"|
 *    "text_end"|"end"}`，不是 OpenAI 的 `delta.choices`。
 *
 * 3. 鉴权是 Cookie `kso_sid`（WPS 统一登录态），**不是** Bearer token。
 *    pi-ai 只会发 `Authorization: Bearer`，所以必须有中间层注入 Cookie。
 *
 * 因此本插件只做两件核心工作：注入 Cookie、翻译 SSE。
 *
 * ## 生命周期（照 workbuddy 的模式）
 *
 * - `apply()` 是**同步**的：provider 与 adapter 在这一次调用内注册完毕，
 *   否则会错过 DSH 的注册窗口（服务起来后不再接受新的 adapter）。
 * - shim 的 listen 是**异步**的（端口由内核分配）。因此 provider 的
 *   `getModels()` 每次调用都重新解析 `baseUrl()`，端口落定后第一次快照
 *   自然带上正确端口 —— 这也是 workbuddy 的做法。
 *
 * ## 无状态会话
 *
 * 灵犀的 completions 只收单条 `question`，它自己的 session 存服务端历史。
 * 若复用 session，DSH 里两个对话会互相串（实测确认）。故每次请求
 * 新建 session、压平完整 transcript 进 question、响应结束即删除。
 * 实测验证：6 项自检全过，会话泄漏 9 → 9。
 */

import z from '@deepseek-ai/schemastery'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { createProvider } from '@earendil-works/pi-ai'
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  readFileSync,
  writeFileSync,
  existsSync,
  statSync,
  mkdtempSync,
  rmSync,
  readdirSync,
  mkdirSync,
  renameSync,
  unlinkSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, basename, dirname } from 'node:path'
import { spawn } from 'node:child_process'
import {
  createAppServerRpc,
  resolveAppServerExe,
  defaultAppServerRoot,
  LINGXI_APPSERVER_EXE_ENV,
} from './appserver-rpc.js'
import { createLingxiHttp, probeChatWithCredential, PROBE_DEFAULT_MODEL } from './lingxi-http.js'
import { probeChatWithRpc } from './rpc-probe.js'
import { createChannelHotSwitch } from './channel-hot.js'
import { outputReserveOf, resolveModelMaxOutputTokens, pickRequestMaxTokens } from './model-limits.js'
import { handleHttpChat } from './http-chat.js'
import { fetchGrowthPlan, claimGrowthReward } from './growth-plan.js'
import { fetchMonthlyStatus } from './monthly-privilege.js'
import { runMonthlyClaim } from './monthly-claim-flow.js'
import { thinkingLevelMetaFor, TWO_STATE_THINKING_LEVEL_MAP } from './thinking-levels.js'
import {
  withCreditHeader,
  withCreditCapture,
  recordCredit,
  creditRequestIdOf,
} from './credit-capture.js'
import { runDailyExpert, createExpertRpcClient, fetchDailyExpertState, readAutoExpertState, expertDayRecord } from './auto-expert.js'
import { planTick, formatHMS, nextRunInfo } from './auto-schedule.js'
import {
  loadCredential,
  saveCredential,
  readCredentialStore,
  writeCredentialStore,
  describeAccounts,
  selectAccount,
  removeAccount,
  renameAccount,
  updateAccountNickname,
  importCredentials,
  activeAccountOf,
  credentialFromAccount,
} from './credential-store.js'

export const name = 'dsh-plugin-lingxi'

/** 注册到 ctx.llm 的路由名 */
const LINGXI_PROVIDER = 'lingxi'
const LINGXI_DISPLAY_NAME = '灵犀 (WPS)'
const LINGXI_BASE = 'https://lingxi.wps.cn'

/** 灵犀固定返回的模型标识（实测：expect_model / reasoning_effort 全被忽略） */
const LINGXI_MODEL_ID = 'lingxi'
/**
 * 免费通道的显示名。
 *
 * ## 为什么叫「对话模式」而不是「灵犀 (model-s)」
 *
 * 原名 `灵犀 (model-s)` 有两个问题：
 *
 * 1. **`model-s` 是对上游内部代号的暴露**，用户看不出它是什么、能干什么。
 * 2. **没体现它的真实能力边界**。实测（2026-11-25，灵犀客户端 1.3.47 之后）：
 *    这条通道**不再输出工具调用** —— 你让它读文件，它直接回「我无法读取本地
 *    文件」。也就是说它现在只能纯对话。
 *
 * 而 `lingxi-rpc` 那条通道的模型是能调工具的（实测 6/6）。所以这里的名字必须
 * 让用户一眼看出差异，避免选了它才发现用不了工具。
 *
 * 叫「对话模式」是照灵犀客户端自己的说法：那边把 `pro` / `max` 叫「Pro 模式 /
 * Max 模式」，这条免费通道在客户端里就是普通对话。加上「免费·仅对话」把这个
 * 模型的两个关键属性直接写进名字。
 */
const LINGXI_MODEL_NAME = '灵犀·对话模式（免费·仅对话）'
/**
 * 上下文窗口的兜底值（单位：token）。
 *
 * ## 2026-12-15 改：从 300000 恢复为上游真值 1048576
 *
 * 之前这里写的是 300000，并用它给所有模型的 `contextWindow` 封顶
 * （`Math.min(model.max_context_tokens, 300000)`）。当时依据是 2026-11-24
 * 的实测：约 30 万 token 投喂后上游开始报 PromptTokenExceedLimit，个别
 * 情况还会 HTTP 200 但静默返回空正文。
 *
 * 但 300000 是**我们自己拍的保守值**，不是上游给的：
 * - 灵犀官方客户端 `c_token_usage` 的 context 对象一直报
 *   `limit: 1048576, compaction_limit: 350000`（2026-12-15 18:39 最新一次
 *   仍是这两个数）
 * - 上游自己会在 `compaction_limit`（350K）处触发压缩
 * - 插件里 300K 的封顶导致 DSH 在 ~226K 就提前压缩，而且设置界面显示的
 *   1M 与 DSH 实际用的 300K 对不上（口径不一致）
 *
 * 现在改为不封顶：`contextWindow` 直接用上游 `max_context_tokens`，
 * 真正负责“什么时候压缩”的交给 DSH 的 `compaction-basic`
 * （默认 `thresholdRatio: 0.8`，1M 窗口 → 80 万 token 触发）。
 *
 * ## 2026-12-15 实测修正：「30 万上限」不适用于 agent-runtime 通道
 *
 * 之前担心的「超过 ~30 万 token 会 PromptTokenExceedLimit」，实测下来
 * **对当前通道不成立**：
 *
 * - 一个真实会话跑到 **pressureTokens = 476,423**（占 1M 的 45.4%），
 *   请求正常完成，没有报错也没有静默返回空
 * - 复查 2026-11-24 那批探针脚本（`probe-cap3.mjs` / `probe-token-coef*.mjs`），
 *   它们打的是 **`/api/aigc/v3/assistant/`**（旧 assistant 端点），
 *   而插件现在走的是 **`/api/public/v1/agent-runtime/chat/completions`**
 * - 两条通道的投喂限制本来就可能不同，把旧通道的 30 万结论套到新通道上
 *   是不成立的
 *
 * 结论：不再为「30 万」加任何主动压缩提示。让 DSH 按 80% 阈值（~72 万）
 * 正常压缩即可；真要出问题，会在那一轮请求里直接暴露出来。
 *
 * ⚠️ 如果将来真的要复测上限，注意：**别再用 assistant 端点测**，
 * 那条通道的结论不能代表 agent-runtime。
 */
const LINGXI_CONTEXT_WINDOW = 1048576
/** 模型目录与兜底表都查不到能力信息时的最终兜底；已知模型的默认 max_tokens 由 lib/model-limits.js 按真实输出能力计算 */
const LINGXI_MAX_TOKENS = 8192

/**
 * 带智点关联头的 pi-ai API。三个 provider 共用。
 *
 * 只有包进 `captureCredits()` 的那一层 stream 调用才会带出关联 id；
 * 其它调用（如宿主自己发起的测试）拿不到 id，什么都不加。
 */
function creditHeaderApi() {
  return withCreditHeader(openAICompletionsApi())
}

// ── 真·专家通道（app-server RPC）──
//
// 这是**唯一能真正选模型**的通道：驱动本机 `lingxi.exe --stdin` 的 JSON-RPC，
// 14 个模型全部生效，还能拿到真实 token 与真实积分消耗。
//
// ## 为什么删掉了旧的 `lingxi-expert` 通道（2026-11-25）
//
// 它走 HTTP assistant + `session_mode:"expert"`，`expect_model` 实测 8 种写法
// **全部无效**（传 `deepseek-v4.1-flash` / `kimi-k3` / `zzz-fake-999` / 空字符串，
// 响应里的 `model` 字段恒定是 `model-s`）。
//
// 也就是说它挂了 11 个模型名，实际只跑一个 `model-s`。给每个名字加
// 「（实际 model-s）」标注只能止损，不能解决问题 —— 模型选择器里 11 个
// 一模一样的假条目纯属噪音。
//
// 现在只剩两条通道，各自职责清晰：
//   - `lingxi-rpc`  真模型（14 个）+ 真 token + 真积分，依赖本机装了灵犀
//   - `lingxi`      免费小模型（model-s），app-server 不可用时的降级路径
const LINGXI_RPC_PROVIDER = 'lingxi-rpc'
const LINGXI_RPC_DISPLAY_NAME = '灵犀专家 RPC (WPS)'
/** shim 上给 RPC 通道单独开的路径前缀，避免和 HTTP 通道抢同一个 model 分流 */
const LINGXI_RPC_PATH_PREFIX = '/v1-rpc'

/**
 * HTTP agent 通道（原生 function calling）。
 *
 * ## 为什么加这条
 *
 * 2026-11-29 通过同领域开源项目公开的协议文档发现：灵犀有一套
 * **纯 HTTP** 的 agent 接口支持原生 `tool_calls`，不需要本机客户端。
 *
 * 之前我判定「不支持原生 function calling、必须依赖客户端」是**错的** ——
 * 真实原因是缺 4 个请求头 + 少做了两步握手。完整协议见 `lingxi-http.js`。
 *
 * ## 三条通道的分工
 *
 * | provider | 工具调用 | 依赖 | 什么时候用 |
 * |---|---|---|---|
 * | **`lingxi-http`** | **原生** | 只要 cookie | **首选** |
 * | `lingxi-rpc` | 提示词模拟 | 本机客户端 | HTTP 通道不可用时的备选 |
 * | `lingxi` | 无 | 只要 cookie | 免费兜底，仅对话 |
 */
const LINGXI_HTTP_PROVIDER = 'lingxi-http'
const LINGXI_HTTP_DISPLAY_NAME = '灵犀 Agent HTTP (WPS)'
/** shim 上给 HTTP 通道单独开的路径前缀 */
const LINGXI_HTTP_PATH_PREFIX = '/v1-http'
/**
 * 模型目录拉不到时的兜底表。
 *
 * ⚠️ **必须是完整 14 个，不能只放常用的几个。**
 *
 * 踩过的坑：最初这里只放了 3 个（deepseek-v4.1-flash / deepseek-v4-pro-0813 /
 * kimi-k3）。结果用户在设置里勾了 `GLM-5.4` 保存，过滤时在兜底表里找不到它 →
 * 结果是空 → 按「全空退回全量」处理 → 用户勾了 1 个却看到 3 个，勾选形同虚设。
 *
 * 兜底表存在的意义就是「app-server 还没起来时也能显示正确的模型列表」，
 * 只放 3 个等于把这个意义砍掉一半。这里照 `model/list` 的实测结果
 * （2026-11-25，lingxi 166）原样抄全。
 */
const RPC_FALLBACK_MODELS = [
  { provider: 'lingxi', model_name: 'pro', name: 'Pro 模式', max_context_tokens: 1048576, max_new_tokens: 131072 },
  { provider: 'lingxi', model_name: 'max', name: 'Max 模式', max_context_tokens: 1048576, max_new_tokens: 131072 },
  { provider: 'lingxi', model_name: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', max_context_tokens: 1048576, max_new_tokens: 393216, reasoning_efforts: ['low', 'high', 'max'] },
  { provider: 'lingxi', model_name: 'deepseek-v4-pro-0813', name: 'DeepSeek V4 Pro', max_context_tokens: 1048576, max_new_tokens: 393216, reasoning_efforts: ['low', 'high', 'max'] },
  { provider: 'lingxi', model_name: 'qwen3.8_flash', name: 'Qwen3.8-Flash', max_context_tokens: 1048576, max_new_tokens: 131072, reasoning_efforts: ['low', 'high', 'max'] },
  { provider: 'lingxi', model_name: 'qwen4_max', name: 'Qwen4-Max', max_context_tokens: 1000000, max_new_tokens: 262144, reasoning_efforts: ['low', 'high', 'max'] },
  { provider: 'lingxi', model_name: 'mimo-v2.6-pro', name: 'Xiaomi MiMo-V2.6 Pro', max_context_tokens: 1048576, max_new_tokens: 131072 },
  { provider: 'lingxi', model_name: 'GLM-5.4', name: 'GLM-5.4', max_context_tokens: 1048576, max_new_tokens: 131072, reasoning_efforts: ['low', 'high', 'max'] },
  { provider: 'lingxi', model_name: 'GLM-5.3-Flash', name: 'GLM-5.3-Flash', max_context_tokens: 1048576, max_new_tokens: 131072, reasoning_efforts: ['low', 'high', 'max'] },
  { provider: 'lingxi', model_name: 'GLM-5.3', name: 'GLM-5.3', max_context_tokens: 1048576, max_new_tokens: 131072, reasoning_efforts: ['low', 'high', 'max'] },
  { provider: 'lingxi', model_name: 'minimax_m3', name: 'MiniMax-M3', max_context_tokens: 1048576, max_new_tokens: 524288 },
  { provider: 'lingxi', model_name: 'doubao_seed_2_1_pro_260628', name: 'Doubao-Seed-2.1 Pro', max_context_tokens: 262144, max_new_tokens: 262144, reasoning_efforts: ['low', 'high', 'max'] },
  { provider: 'lingxi', model_name: 'kimi-k3', name: 'Kimi-K3', max_context_tokens: 1048576, max_new_tokens: 1048576, reasoning_efforts: ['low', 'high', 'max'] },
  { provider: 'lingxi', model_name: 'kimi-k3.1-pro', name: 'Kimi-K3.1 Pro', max_context_tokens: 1048576, max_new_tokens: 1048576, reasoning_efforts: ['low', 'high', 'max'] },
  // 2026-11-26 实测新增（上游随时会加模型，这里只是 app-server 未就绪时的兜底，
  // 真实目录一旦拉到就会覆盖它）
  { provider: 'lingxi', model_name: 'hy4', name: 'Hy4', max_context_tokens: 1048576, max_new_tokens: 65536 },
  { provider: 'lingxi', model_name: 'hy4-flash', name: 'Hy4-Flash', max_context_tokens: 1048576, max_new_tokens: 65536 },
]

const STREAM_IDLE_TIMEOUT_MS = 300000


/**
 * 把一个 schema 字段标记为 **volatile**。
 *
 * ## 为什么必须这么做（照 doubao 的血泪记录）
 *
 * 没有这个标记，字段在设置界面上**根本写不进去**，而且失败得极其隐蔽：
 *
 * - `settings.describe()` 里压根不出现这个插件；
 * - Loader 只报一句 `Plugin entry "<id>" has no volatile fields`；
 * - 更要命的是 scope 的 `set()` **仍然会 resolve** —— 卡片看起来保存成功，
 *   然后静默回滚。
 *
 * 成因是：设置命名空间由这个标记派生，不是由 Loader 条目派生。
 *
 * `volatile()` 在 schemastery 3.18.3+ 提供，本项目 peer 要求 >=3.18.1，
 * 所以做一次函数探测当安全网：老版本退化成裸 schema，而不是抛错。
 */
function asVolatile(schema) {
  const candidate = schema
  return typeof candidate?.volatile === 'function' ? candidate.volatile() : schema
}

export const Config = z.object({
  /** 覆盖灵犀数据目录（默认按 APPDATA 推导） */
  lingxiHome: z.string().default(''),
  /** 覆盖凭据文件路径（refresh 脚本写出的 JSON） */
  credentialFile: z.string().default(''),
  /** 启用请求日志 */
  verbose: z.boolean().default(false),
  /**
   * 系统提示保留上限（字符）。
   *
   * ⚠️ 这个值曾经是 4000，是「不智能」的主因 —— DSH 的系统提示词里装着
   * 工作区结构、工具规范、行为准则，实测一份普通会话就 15800 字符左右。
   * 砍到 4000 等于丢掉 75% 的上下文，模型看不出自己在什么项目里、
   * 有哪些约定可遵守。
   *
   * 现在放到 60000：实测 DSH 系统提示一般 15–40K 字符，这个值基本等于
   * 「不截断」。上下文容量由模型描述符的 `contextWindow` 统一约束
   * （见 LINGXI_CONTEXT_WINDOW 与实测边界），不靠这里卡。
   */
  maxSystemChars: z.number().step(1).min(0).default(60000),
  /**
   * 压平进 question 的最大对话轮数。
   *
   * 同样是「不智能」的成因之一：6 轮在真实多轮里太短，模型看不到上文
   * 结论就会重复提问、重复调工具。放到 30 轮（= 60 条消息）覆盖绝大多数
   * 会话；真正的长度保护交给 contextWindow。
   */
  maxHistoryTurns: z.number().step(1).min(1).default(30),
  /**
   * 普通通道的默认思考模式（灵犀客户端的真实三值）。
   *
   * - `enabled`：完整思考流（`reasoning` 事件），DSH 里显示为可折叠思考块
   * - `auto`：服务端自己决定，多数情况直接出正文
   * - `disabled`：不思考
   *
   * 这是模型没有收到 `reasoning_effort` 时的默认值。用户在 DSH 模型选择器
   * 里动过思考档位后，以请求里的档位为准（`off` → disabled，其余 → enabled）。
   */
  thinking: z
    .union([z.const('enabled'), z.const('auto'), z.const('disabled')])
    .default('enabled'),
  /**
   * 是否允许把 DSH 的工具暴露给灵犀模型。
   *
   * 灵犀不支持原生 function calling，插件用「提示词约定 + 输出解析」模拟。
   * 开启后插件从「纯对话」变成「能触发工具执行」，风险等级不同，所以
   * 给了独立开关。关掉即退回纯对话，行为与之前完全一致。
   */
  toolsEnabled: z.boolean().default(true),
  /**
   * 只放行只读工具（默认开启）。
   *
   * 写操作（write_file / bash / edit 等）通过名字识别并拦截。实测提示词
   * 模拟的可靠性不如原生 function calling，在没充分验证前不放写操作。
   * 确认稳定后可关掉此项放开全部工具。
   */
  toolsReadonlyOnly: z.boolean().default(true),
  /**
   * 是否启用 app-server RPC 通道（`lingxi-rpc` provider）。
   *
   * ## 默认关闭（3.0.0 起）
   *
   * 3.0.0 之前这是唯一能选模型的通道，所以默认开。现在 `lingxi-http`
   * 用原生 `tool_calls`（更可靠）且不需要本机客户端，所以把 RPC 降为
   * **备用通道**，默认关。
   *
   * ## 什么时候值得打开
   *
   * 1. **想知道单次消耗多少智点** —— RPC 的 `run.end` 带 `credit_consumed`，
   *    HTTP 通道拿不到（实测 SSE 里没这个字段，余额也不变）
   * 2. **HTTP 通道失效** —— 它依赖 4 个未公开的请求头和两步握手，灵犀改一次
   *    就废；RPC 走客户端自己的 app-server，失效原因不同，互为备份
   *
   * ## 代价
   *
   * - 需要本机装了灵犀客户端（`lingxi.exe`）
   * - 工具调用是**提示词模拟**，不是原生：`deepseek-v4.1-flash` / `GLM-5.4`
   *   比较稳，`kimi-k3` / `qwen4_max` 偶尔会绕过去用客户端内置工具
   * - 两条通道共用同一份模型列表 → 模型选择器里同名的会出现两份
   */
  rpcEnabled: z.boolean().default(false),
  /**
   * 覆盖灵犀 app-server 的数据根目录（默认按 APPDATA 推导）。
   *
   * 默认：`%APPDATA%\WPS 灵犀\app-server-data`
   * 其下需要 `config.json`，且 `state\` 子目录会作为 `--data-dir` 传给 exe。
   */
  rpcRoot: z.string().default(''),
  /**
   * 覆盖 `lingxi.exe` 路径（装到别处时用）。
   *
   * 也可以用环境变量 `DSH_LINGXI_APPSERVER_EXE`。默认探测：
   * `%APPDATA%\WPS 灵犀\app_server_link\service\lingxi.exe`
   */
  rpcExePath: z.string().default(''),
  /**
   * 握手时上报的客户端版本号。
   *
   * 协议版本 `2026-08-13` 是硬编码的（实测匹配 lingxi 166），这个版本号只是
   * `client_info.version` 字段，随灵犀升级可能要跟着改。
   */
  rpcClientVersion: z.string().default('1.3.47'),
  /**
   * 在 DSH 模型选择器里**启用哪些灵犀模型**。
   *
   * 存的是 `model_name`（就是 `model/list` 里那个键，如 `deepseek-v4.1-flash`）。
   *
   * ## 「空」的两种含义必须严格区分
   *
   * - **字段缺席 / 空数组** → 视为「还没配置过」，**全部 14 个都启用**。
   *   这样首次安装不会看到一个空荡荡的模型列表（那看起来像 bug）。
   * - **非空数组** → 真实的用户选择，只启用这些。
   *
   * 所以「我想一个都不启用」这个状态是不支持的 —— 那等于把 provider 变成
   * 摆设，没有使用场景，硬要支持只会让首次安装踩坑。
   */
  enabledModelIds: asVolatile(z.array(z.string()).default([])).description(
    '在 DSH 模型选择器里启用哪些灵犀模型（存 model_name，如 deepseek-v4.1-flash）。留空表示全部启用。',
  ),
  /**
   * 每天自动签到（领「每日签到」的智点）。
   *
   * ## 为什么不直接用 DSH 的 schedule 工具
   *
   * DSH 的 `schedule_create` 是**会话级**的：它把一条提示词在某个时刻投递给
   * 一个 agent 会话，让模型去「做点什么」。签到不需要模型参与 —— 它就是一个
   * `POST /tasks/daily_check_in/claim`。让模型绕一圈既慢又花钱（要出 token），
   * 还会因为模型不听话而漏签。
   *
   * 这里用插件自己的定时器直接打接口：零 token、零模型、结果确定。
   */
  autoCheckIn: asVolatile(z.boolean().default(true)).description(
    '每天自动签到领智点。到点直接打领取接口，不消耗任何模型 token。',
  ),
  /**
   * 每天几点签到（0–23，本地时区）。
   *
   * 默认 00:05 —— 签到按自然日结算，越早领越不会因为「当天已过了一半才想起来」
   * 而漏掉。留 5 分钟给日期边界，避免卡在 00:00:00 时上游还没切日。
   */
  autoCheckInHour: asVolatile(z.number().step(1).min(0).max(23).default(0)).description(
    '每天几点自动签到（0-23，本地时区）。建议 0 点后几分钟。',
  ),
  /** 分钟数（0–59），与 `autoCheckInHour` 配合 */
  autoCheckInMinute: asVolatile(z.number().step(1).min(0).max(59).default(5)).description(
    '自动签到的分钟数（0-59）。',
  ),
  /**
   * 每日专家模式对话任务的独立时间（时 / 分，本地时区）。
   *
   * 2026-12-24 起专家任务改为**独立定时器**（不再挂在自动签到的 tick 上），
   * 默认 00:10，比默认签到 00:05 错开几分钟，避免同一秒打两个请求。
   */
  autoExpertChatHour: asVolatile(z.number().step(1).min(0).max(23).default(0)).description(
    '每日专家模式对话任务几点执行（0-23，本地时区）。',
  ),
  autoExpertChatMinute: asVolatile(z.number().step(1).min(0).max(59).default(10)).description(
    '每日专家模式对话任务的分钟数（0-59）。',
  ),
  /**
   * 自动签到 / 专家对话的执行时间随机浮动（2026-12-24 新增）。
   *
   * 每天固定 00:05:00 打接口太像脚本。开启后在基准时间 ±`autoJitterSec` 秒
   * （1~2 分钟）内随机一个当天固定目标时刻，持久化到
   * `~/.dsh/dsh-connect-lingxi.schedule.json`，各定时器到点才执行。
   * 开了浮动后执行时间绝不会早于当天 00:02:00（`autoJitterEarliestMinute`），
   * 避免负向浮动把签到推到前一天。
   */
  autoJitter: asVolatile(z.boolean().default(true)).description(
    '自动签到与专家对话的执行时间在基准 ±1~2 分钟内随机浮动，避免整点脚本特征。默认开启。',
  ),
  autoJitterSec: asVolatile(z.number().step(1).min(60).max(120).default(90)).description(
    '随机浮动范围（秒，60-120）。实际执行时间 = 基准时间 ± 该秒数内的随机值。',
  ),
  autoJitterEarliestMinute: asVolatile(z.number().step(1).min(0).max(30).default(2)).description(
    '开着浮动时最早允许的执行时刻（当天 0 点后的分钟数，默认 2 = 00:02:00），保证不会落到前一天。',
  ),
  /**
   * 自动签到的范围：签所有账号，还是只签当前选中的账号。
   *
   * ## 为什么默认 all
   *
   * 挂了多个号的人，显然希望每个号的每日智点都领到。只签当前号会让
   * 其它号的连续签到静默断掉，而且从界面上看不出来 —— 用户以为是签了。
   *
   * ## 为什么还要给 current
   *
   * 有些人故意挂小号只是偶尔切换用，不想让它也去请求上游（少一次网络
   * 往返、少一份被风控注意的可能）。这个选项就是给这种情况留的出口。
   *
   * 来源：PR #1（Simon404Error）。
   */
  autoCheckInScope: asVolatile(z.union([z.const('all'), z.const('current')]).default('all')).description(
    '签到范围：all = 所有账号都签（默认），current = 只签当前账号。',
  ),
  /**
   * 每天自动做一次「专家模式对话」（灵犀 2.0 成长计划每日任务 +50 智点）。
   *
   * ## 为什么默认关
   *
   * 这个任务必须真的发一次专家模式（Pro）对话，
   * 会消耗 2 智点左右的真实额度与一次模型调用，属于「花一点换奖励」的操作。
   * 默认开会让只想零成本签到的用户莫名其妙多出模型调用记录 —— 所以做成显式开关。
   *
   * 两条能点亮任务的通道（2026-12-24 更新）：
   * - HTTP 云端专家（纯 HTTP/WS 打 lingxi.wps.cn，不需要本机客户端，扣约 1 智点）—— 优先
   * - app-server RPC + `pro` 模型（需要本机灵犀客户端，扣约 2 智点）—— 兜底
   * 两个通道都开时先走 HTTP，失败/没点亮才回退 RPC，同一账号同一天只发一次。
   */
  autoExpertChat: asVolatile(z.boolean().default(false)).description(
    '每天自动做一次专家模式对话（先走 HTTP 云端专家，失败再回退本机 RPC，约 1~2 智点）并领取成长计划的 +50 智点任务。',
  ),
  /**
   * 是否启用 HTTP agent 通道（`lingxi-http`）。
   *
   * 这条通道用灵犀的纯 HTTP agent 接口，**原生支持 function calling**，
   * 只要登录 cookie 就能用，不需要本机客户端。
   *
   * 默认开启：它比 `lingxi-rpc`（提示词模拟工具调用）可靠得多。
   * 关掉只在排障时有用（比如怀疑就是这个通道导致的问题）。
   */
  httpEnabled: asVolatile(z.boolean().default(true)).description(
    '启用 HTTP agent 通道（原生工具调用，不需要本机客户端）。默认开启，比 RPC 通道可靠。',
  ),
  /**
   * 是否把 DSH 的工具传给 HTTP 通道。
   *
   * 这是**原生** tools 透传，不是提示词模拟 —— 上游会真的返回 `tool_calls`。
   * 关掉就是纯对话。
   */
  httpToolsEnabled: asVolatile(z.boolean().default(true)).description(
    'HTTP 通道是否透传 DSH 的工具定义（原生 tool_calls，不是提示词模拟）。',
  ),
})

export const inject = ['llm']

/**
 * 读出用户勾选的 id，**保留「未配置」与「空选择」的区别**。
 *
 * @returns {string[]|undefined} `undefined` = 字段缺席（从未配置过）
 */
function enabledIdsOf(config) {
  const value = config?.enabledModelIds
  if (!Array.isArray(value)) return undefined
  return value.filter((entry) => typeof entry === 'string')
}

/**
 * 实际要用来过滤的 id 列表，`undefined` 表示「不过滤，全部服务」。
 *
 * 把 schemastery 的默认值 `[]`（未配置）归一化成 `undefined`，
 * 否则首次安装会被读成「用户一个都没勾」，模型列表直接空掉。
 */
function effectiveEnabledIds(config) {
  const ids = enabledIdsOf(config)
  if (ids === undefined || ids.length === 0) return undefined
  return ids
}

/**
 * 按启用列表过滤 RPC 模型。
 *
 * ## 兜底表 vs 真实目录的差异（踩过的坑）
 *
 * 目录有两个来源：`model/list` 拉到的真实 14 个，以及 app-server 还没起来时的
 * 兜底表。如果用户勾了兜底表里没有的模型（比如 `GLM-5.4`），过滤结果会是空 ——
 * 旧实现遇到空就**退回全量**，于是用户勾了 1 个却看到 3 个，勾选完全失效。
 *
 * 判据是「**过滤前有没有命中任何一项**」，而不是「过滤后是不是空」：
 *
 * - 一个都没命中 → 说明是兜底表不全，退回全量（等真实目录到了自然会过滤）
 * - 命中了一部分 → 就只留这部分。哪怕只剩 1 个，那也是用户的真实意图
 *
 * ## 显式 `all` 而不是靠 `undefined` 猜
 *
 * 原本用 `enabledIds === undefined` 表示「全部」，但这和「用户一个都没勾」撞车
 * （后者也会得到空数组）。现在参数是 `{all, ids}` 两个字段：
 *
 * - `all: true`  → 不过滤
 * - `all: false` → 只留 `ids` 里的；`ids` 为空则返回空数组（调用方据此不发布）
 *
 * @param {Array<{model_name: string}>} models `model/list` 的结果
 * @param {{all: boolean, ids: string[]}} selection RPC 侧的选择
 */
function filterRpcModels(models, selection) {
  if (!Array.isArray(models) || models.length === 0) return models
  if (selection.all) return models
  const set = new Set(selection.ids)
  const kept = models.filter((m) => set.has(m.model_name))
  // 一个都没命中：多半是兜底表不全，退回全量而不是给出空 provider。
  // 但「用户明确没选任何 RPC 模型」不在此列 —— 那种情况 ids 为空，
  // 上面的 filter 结果也是空，仍然会走到这里。所以额外判一下 ids 非空。
  if (kept.length === 0 && selection.ids.length > 0) return models
  return kept
}

/**
 * 把统一选择池解析成两个 provider 各自的选择。
 *
 * 池里的 id：`lingxi`（免费通道）+ 14 个 `model_name`（RPC 通道）。
 *
 * @param {string[]|undefined} enabledIds 统一池的勾选；`undefined` = 从未配置
 * @returns {{free: boolean, rpc: {all: boolean, ids: string[]}}}
 */
function resolveSelection(enabledIds) {
  if (enabledIds === undefined) {
    // 从未配置：两条都全开（首次安装看到完整列表，不会以为坏了）
    return { free: true, rpc: { all: true, ids: [] } }
  }
  const rpcIds = enabledIds.filter((id) => id !== LINGXI_MODEL_ID)
  return {
    free: enabledIds.includes(LINGXI_MODEL_ID),
    // 池里只有免费通道时 rpcIds 为空 → all=false + ids=[] → 不发布 RPC provider
    rpc: { all: false, ids: rpcIds },
  }
}

// ─────────────────────────────────────────────────────────────
// 插件自己的设置文件
// ─────────────────────────────────────────────────────────────

/**
 * ## 为什么不用宿主的 `settings.mutate`
 *
 * 这是 doubao 插件用血换来的结论（`dsh-connect-doubao/lib/index.js` 的
 * `src/doubao-store.ts` 注释，逐字记录）：
 *
 * > 在 DSH 0.2.1 上这条路径对本插件是关闭的 —— 插件的 fiber 永远到不了
 * > ACTIVE（停在 state 1 = LOADING），于是 `entry.fiber.runtime.Config`
 * > 从未被填充。`mutate()` 报 `No configurable plugin entry "…"`，
 * > 卡片上显示「保存失败：namespace … missing from describe()」。
 * > 可观察的后果是：**这个插件的每一次设置写入都被静默丢弃**。
 *
 * 与其和一个不受控的生命周期较劲，不如把开关放进插件自己的文件：
 * 写入是同步的、原子的（先写临时文件再 rename），读取不依赖任何宿主服务。
 * 比宿主路径**更可靠**。
 *
 * ## 优先级：文件 > Loader 传入的 config
 *
 * 文件是唯一能落盘的地方，所以它说了算。宿主 config 与之不一致时**故意忽略**
 * —— 采信它会复活那个「静默回滚」的 bug。
 */
function settingsFilePath() {
  return join(homedir(), '.dsh', 'dsh-connect-lingxi.settings.json')
}

/**
 * 只保留本插件能持久化的字段，避免手改文件注入未知键。
 */
function normalizeStoredSettings(raw) {
  const out = {}
  const ids = enabledIdsOf(raw)
  if (ids !== undefined) out.enabledModelIds = ids
  /**
   * 通道开关也要过一遍校验。
   *
   * ⚠️ 这里必须显式拷贝 —— 只读 `enabledModelIds` 的话，`/channels` 路由写进去
   * 的 `httpEnabled` / `rpcEnabled` 会被这里静默丢掉，表现就是「点了开关、文件里
   * 也有值，但重启后回到了默认值」。
   *
   * 只接受布尔：手改文件写成 `"true"`（字符串）不该被当成 true。
   */
  if (typeof raw?.httpEnabled === 'boolean') out.httpEnabled = raw.httpEnabled
  if (typeof raw?.rpcEnabled === 'boolean') out.rpcEnabled = raw.rpcEnabled
  // 自动签到的开关与时间：卡片开关写这里，不显式拷贝就会被静默丢掉
  if (typeof raw?.autoCheckIn === 'boolean') out.autoCheckIn = raw.autoCheckIn
  if (typeof raw?.autoExpertChat === 'boolean') out.autoExpertChat = raw.autoExpertChat
  /**
   * 侧边栏入口开关。
   *
   * 默认关闭（`!== true` 即视为关），理由和 trae / workbuddy 一样：
   * 侧边栏那一列是所有插件共享的**全局座位**，默认往里塞一行有强加感。
   * 只有用户明确打开才注册。
   *
   * ⚠️ 必须显式拷贝。这里漏掉的话，开关写进文件了但重启后读不到 ——
   * 表现就是「点了开关、文件里有值、重启又变回关闭」。
   */
  if (typeof raw?.sidebarPanel === 'boolean') out.sidebarPanel = raw.sidebarPanel
  /**
   * 输入框智点贴士的显示模式。
   *
   * 三个值：
   * - `'off'`        完全不显示
   * - `'always'`     始终显示
   * - `'lingxiOnly'` 只有当前选中的是灵犀模型时才显示（默认）
   *
   * 默认 `lingxiOnly`：贴士的信息（灵犀智点余额）只对灵犀模型有意义。
   * 用别的 provider 时显示一个不相干的数字，反而干扰。
   *
   * 只接受这三个白名单值 —— 手改文件写成别的（比如 `'on'`）按默认处理。
   */
  if (CREDITS_CHIP_MODES.includes(raw?.creditsChipMode)) {
    out.creditsChipMode = raw.creditsChipMode
  }
  if (Number.isInteger(raw?.autoCheckInHour)) out.autoCheckInHour = raw.autoCheckInHour
  if (Number.isInteger(raw?.autoCheckInMinute)) out.autoCheckInMinute = raw.autoCheckInMinute
  if (Number.isInteger(raw?.autoExpertChatHour)) out.autoExpertChatHour = raw.autoExpertChatHour
  if (Number.isInteger(raw?.autoExpertChatMinute)) out.autoExpertChatMinute = raw.autoExpertChatMinute
  if (typeof raw?.autoJitter === 'boolean') out.autoJitter = raw.autoJitter
  if (Number.isInteger(raw?.autoJitterSec) && raw.autoJitterSec >= 60 && raw.autoJitterSec <= 120) {
    out.autoJitterSec = raw.autoJitterSec
  }
  if (Number.isInteger(raw?.autoJitterEarliestMinute) && raw.autoJitterEarliestMinute >= 0 && raw.autoJitterEarliestMinute <= 30) {
    out.autoJitterEarliestMinute = raw.autoJitterEarliestMinute
  }
  // 签到范围：只认 all / current 两个值，其它按未设置处理
  if (raw?.autoCheckInScope === 'all' || raw?.autoCheckInScope === 'current') {
    out.autoCheckInScope = raw.autoCheckInScope
  }
  return out
}

/**
 * 读已持久化的设置，文件缺失或损坏都返回 `{}`。
 *
 * 绝不抛错：坏文件不能让 provider 注册失败；调用方把「没有文件」和
 * 「文件坏了」同等对待，都回退到 Loader 给的值。
 */
function readStoredSettings(path = settingsFilePath()) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return {}
  }
  try {
    return normalizeStoredSettings(JSON.parse(text))
  } catch {
    return {}
  }
}

/**
 * 把持久化设置叠在 Loader 给的 config 之上。
 *
 * 返回的是**普通对象**，调用方用 `cfgRef.current` 持有它即可。
 */
function withStoredSettings(config, path = settingsFilePath()) {
  const base = { enabledModelIds: enabledIdsOf(config) ?? [] }
  const stored = readStoredSettings(path)
  /**
   * 通道开关也持久化到同一个文件。
   *
   * ## 为什么不用 Loader config
   *
   * 用户在设置卡片里点开关时，走的是插件自己的 HTTP 路由，改不了 Loader 传进来
   * 的 `cfg`（那是启动时快照）。而 `cordis.patch.yml` 要重启才生效 ——
   * 用户点一下开关结果要去改文件重启，这体验没法接受。
   *
   * 所以和 `enabledModelIds` 一样存在插件自己的设置文件里：原子写、即时生效。
   * 优先级：**文件 > Loader config**（文件是用户最近一次明确操作，它说了算）。
   */
  const out = { enabledModelIds: stored.enabledModelIds ?? base.enabledModelIds }
  if (typeof stored.httpEnabled === 'boolean') out.httpEnabled = stored.httpEnabled
  if (typeof stored.rpcEnabled === 'boolean') out.rpcEnabled = stored.rpcEnabled
  if (typeof stored.autoCheckIn === 'boolean') out.autoCheckIn = stored.autoCheckIn
  if (typeof stored.autoExpertChat === 'boolean') out.autoExpertChat = stored.autoExpertChat
  if (Number.isInteger(stored.autoCheckInHour)) out.autoCheckInHour = stored.autoCheckInHour
  if (Number.isInteger(stored.autoCheckInMinute)) out.autoCheckInMinute = stored.autoCheckInMinute
  if (Number.isInteger(stored.autoExpertChatHour)) out.autoExpertChatHour = stored.autoExpertChatHour
  if (Number.isInteger(stored.autoExpertChatMinute)) out.autoExpertChatMinute = stored.autoExpertChatMinute
  if (typeof stored.autoJitter === 'boolean') out.autoJitter = stored.autoJitter
  if (Number.isInteger(stored.autoJitterSec)) out.autoJitterSec = stored.autoJitterSec
  if (Number.isInteger(stored.autoJitterEarliestMinute)) out.autoJitterEarliestMinute = stored.autoJitterEarliestMinute
  return out
}

/**
 * 原子地持久化通道开关。
 *
 * @param {{httpEnabled?: boolean, rpcEnabled?: boolean}} patch
 * @returns {boolean} 是否真的落盘
 */
function writeChannelSettings(patch, path = settingsFilePath()) {
  const next = { ...readStoredSettings(path) }
  if (typeof patch.httpEnabled === 'boolean') next.httpEnabled = patch.httpEnabled
  if (typeof patch.rpcEnabled === 'boolean') next.rpcEnabled = patch.rpcEnabled
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(temp, path)
    return true
  } catch (e) {
    try {
      unlinkSync(temp)
    } catch {
      /* 忽略 */
    }
    throw e
  }
}

/**
 * 原子地持久化自动签到的开关与时间。
 *
 * 和 `writeChannelSettings` 同一套机制、同一个文件。分开写函数只是为了让
 * 字段白名单各自清晰（避免一个函数里堆十几个字段）。
 *
 * @param {{autoCheckIn?: boolean, autoCheckInHour?: number, autoCheckInMinute?: number}} patch
 */
function writeAutoCheckInSettings(patch, path = settingsFilePath()) {
  const next = { ...readStoredSettings(path) }
  if (typeof patch.autoCheckIn === 'boolean') next.autoCheckIn = patch.autoCheckIn
  if (typeof patch.autoExpertChat === 'boolean') next.autoExpertChat = patch.autoExpertChat
  if (Number.isInteger(patch.autoCheckInHour)) next.autoCheckInHour = patch.autoCheckInHour
  if (Number.isInteger(patch.autoCheckInMinute)) next.autoCheckInMinute = patch.autoCheckInMinute
  if (Number.isInteger(patch.autoExpertChatHour)) next.autoExpertChatHour = patch.autoExpertChatHour
  if (Number.isInteger(patch.autoExpertChatMinute)) next.autoExpertChatMinute = patch.autoExpertChatMinute
  if (typeof patch.autoJitter === 'boolean') next.autoJitter = patch.autoJitter
  if (Number.isInteger(patch.autoJitterSec)) next.autoJitterSec = patch.autoJitterSec
  if (Number.isInteger(patch.autoJitterEarliestMinute)) next.autoJitterEarliestMinute = patch.autoJitterEarliestMinute
  if (patch.autoCheckInScope === 'all' || patch.autoCheckInScope === 'current') {
    next.autoCheckInScope = patch.autoCheckInScope
  }
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(temp, path)
    return true
  } catch (e) {
    try {
      unlinkSync(temp)
    } catch {
      /* 忽略 */
    }
    throw e
  }
}
/**
 * 原子地持久化侧边栏开关。
 *
 * 和 `writeChannelSettings` / `writeAutoCheckInSettings` 同一套机制、同一个
 * 文件。单独一个函数只是为了让字段白名单各自清晰。
 *
 * @param {boolean} enabled
 */
function writeSidebarPanelSetting(enabled, path = settingsFilePath()) {
  const next = { ...readStoredSettings(path) }
  next.sidebarPanel = enabled === true
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(temp, path)
    return true
  } catch (e) {
    try {
      unlinkSync(temp)
    } catch {
      /* 忽略 */
    }
    throw e
  }
}
/**
 * 原子地持久化智点贴士的显示模式。
 *
 * @param {string} mode - 'off' | 'always' | 'lingxiOnly'
 * @param {string} [path]
 */
function writeCreditsChipMode(mode, path = settingsFilePath()) {
  if (!CREDITS_CHIP_MODES.includes(mode)) {
    throw new Error(`creditsChipMode 必须是 ${CREDITS_CHIP_MODES.join(' / ')} 之一`)
  }
  const next = { ...readStoredSettings(path) }
  next.creditsChipMode = mode
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(temp, path)
    return true
  } catch (e) {
    try {
      unlinkSync(temp)
    } catch {
      /* 忽略 */
    }
    throw e
  }
}

/**
 * 原子地持久化 `enabledModelIds`。
 *
 * 先写临时文件再 rename，而不是直接写：写到一半崩溃会留下截断的 JSON，
 * `readStoredSettings` 就会静默回退到 Loader config —— 正是「我的设置怎么
 * 没了」这个症状。
 *
 * @returns {boolean} 是否真的落盘
 */
function writeEnabledModelIds(ids, path = settingsFilePath()) {
  if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string')) {
    throw new Error('enabledModelIds 必须是字符串数组')
  }
  const next = { ...readStoredSettings(path) }
  next.enabledModelIds = ids.filter((x) => typeof x === 'string')
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(temp, path)
    return true
  } catch (e) {
    try {
      unlinkSync(temp)
    } catch {
      /* 忽略 */
    }
    throw e
  }
}

/**
 * 已排程待派发的 ctx（同 tick 合并用）。
 *
 * 用 `WeakSet` 而非 `Set`：ctx 是长生命周期对象，插件卸载重建后旧条目应自然回收。
 */
const catalogBroadcastPending = new WeakSet()

/**
 * 广播「模型目录可能已变化」。
 *
 * ## 为什么必须有这个（我最初漏掉了）
 *
 * DSH 客户端 `dsh-client-ui-model-selection` 的 `ModelCatalogDirectory` 把
 * `modelCatalog` 响应缓存进一个 `status === 'ready'` 即**短路返回**的 store，
 * 只在四个宿主事件上 `refresh()`：
 *
 * - `llm/adapters-updated`
 * - `settings/document-updated`
 * - `credentials/record-updated`
 * - `credentials/reference-updated`
 *
 * 也就是说：改了 `enabledModelIds` 之后，**没有任何东西通知客户端重读**。
 * 不广播的后果就是用户必须重启 DSH 才看得到新模型列表。
 *
 * 这个结论来自 `dsh-providers-hub/lib/catalog-broadcast.js` 的逐字记录 ——
 * 那套实现是同一问题的**唯一**标准解，十个适配器都走它。
 *
 * ## 三条语义（照抄，不是自创）
 *
 * 1. **同 tick 合并**：一次保存可能牵动多个调用点，逐个 emit 会让客户端刷新 N 次。
 * 2. **`queueMicrotask` 派发，不同步 emit**：`llm/adapters-updated` 的监听器会
 *    再次走 `listModels` → 可能又触发一次广播，同步 emit 会变成**重入**。
 * 3. **派发期间保持合并标记**：`pending` 在 `emit` **之后**才删 —— 否则 emit
 *    期间的重入会被当成新的一轮再排一次，形成广播风暴。
 *
 * ⚠️ 广播失败**只记日志**：设置已经落盘了，因通知失败而抛错会让调用方以为
 * 保存失败，那是更糟的误导。
 */
function broadcastCatalogChanged(ctx, logger) {
  if (!ctx || typeof ctx.emit !== 'function') return
  if (catalogBroadcastPending.has(ctx)) return
  catalogBroadcastPending.add(ctx)
  queueMicrotask(() => {
    try {
      ctx.emit('llm/adapters-updated')
    } catch (e) {
      logger?.warn?.(`dsh-connect-lingxi: 广播模型目录变更失败 — ${String(e)}`)
    } finally {
      // ⚠️ 必须在 emit 之后删（见上面第 3 条）
      catalogBroadcastPending.delete(ctx)
    }
  })
}

// ─────────────────────────────────────────────────────────────
// 凭据
// ─────────────────────────────────────────────────────────────

function defaultLingxiHome() {
  return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'WPS 灵犀')
}

function defaultCredentialFile() {
  return join(homedir(), '.dsh', 'lingxi-cred.json')
}

// ─────────────────────────────────────────────────────────────
// cowork 会话记录（真实 token / 思考过程的唯一来源）
// ─────────────────────────────────────────────────────────────

/**
 * 灵犀有**三条**通道，不是两条。这个区别是整份代码里最容易搞错的地方：
 *
 * | | ① assistant | ② ents（专家模式） | ③ cowork / lingxi_claw |
 * |---|---|---|---|
 * | 端点 | `lingxi.wps.cn/api/aigc/v3/assistant/…` | `…/ents/expert_sessions` | **本机 app-server，stdio** |
 * | 思考过程 | `reasoning` 事件 ✅ | 只有 `reasoning_time` 数字 ❌ | `c_reasoning` 组件 ✅ |
 * | token 用量 | 没有 ❌ | 没有 ❌ | `c_token_usage` 组件 ✅ |
 * | 历史存哪 | 服务端 | 服务端 | **本机 `rollout.jsonl`** |
 *
 * 用户在灵犀客户端里看到的「思考已完成」和真实 token，都来自 ③。
 * 它走 stdio 与本机 `app-server_*.exe` 通信，不监听 TCP 端口 —— 所以
 * 无法从外部接管它的实时流，只能读它落盘的事件记录。
 *
 * 这份读取器就是干这个：把 `rollout.jsonl` 里的事件解析成
 * 「思考文本 + 真实 token」，供 `/cowork` 路由与设置页展示。
 */
const COWORK_SESSIONS_SUBDIR = join('app-server-data', 'state', 'accounts')

/** 某账号的 cowork 会话根目录 */
function coworkSessionsRoot(lingxiHome, uid) {
  return join(lingxiHome, COWORK_SESSIONS_SUBDIR, String(uid), 'sessions')
}

/**
 * 解析一个会话的 `rollout.jsonl`。
 *
 * cowork 的事件是**流式追加**的：`component.start` 先出现，`component.end`
 * 才带 `full_content`。所以这里按行扫一遍、按 `component.id` 归并，
 * 而不是假设事件成对出现。
 *
 * 返回 `null` 表示这个会话没有可用记录（目录缺文件 / 全空）。
 */
function parseCoworkSession(filePath) {
  let raw
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
  const lines = raw.split('\n')
  let userText = ''
  let model = ''
  let effort = ''
  let sessionId = ''
  let createTime = 0
  let reasoning = ''
  let text = ''
  let usage = null
  /** component.id → type，用来在 `component.end` 时判断这个 id 是什么 */
  const compType = new Map()

  for (const line of lines) {
    if (!line) continue
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    if (ev.session_id) sessionId = ev.session_id
    if (typeof ev.create_time === 'number' && (!createTime || ev.create_time < createTime)) {
      createTime = ev.create_time
    }
    const c = ev.content
    if (!c || typeof c !== 'object') continue

    if (ev.type === 'user.input' && c.AgentInput) {
      userText = typeof c.AgentInput.text === 'string' ? c.AgentInput.text : ''
      model = c.AgentInput.expect_model ?? ''
      effort = c.AgentInput.reasoning_effort ?? ''
      continue
    }
    if (ev.type === 'component.start') {
      if (c.id && c.type) compType.set(c.id, c.type)
      continue
    }
    if (ev.type !== 'component.end') continue

    // component.end 的 content.type 可能缺，回查 start 时的记录
    const type = c.type ?? compType.get(c.id) ?? ''
    const fc = c.full_content
    if (type === 'c_reasoning' && typeof fc === 'string') {
      // 一个会话可能有多次 reasoning（工具调用之间），全部拼起来
      reasoning += (reasoning ? '\n\n' : '') + fc
    } else if (type === 'c_text' && typeof fc === 'string') {
      text += fc
    } else if (type === 'c_token_usage' && fc && typeof fc === 'object') {
      // 多轮 tool call 会有多个 token_usage，取最后一个（累计值）
      if (fc.usage_available === true && fc.usage) {
        usage = {
          inputTokens: Number(fc.usage.input_tokens ?? 0),
          outputTokens: Number(fc.usage.output_tokens ?? 0),
          totalTokens: Number(fc.usage.total_tokens ?? 0),
          context: fc.context
            ? {
                tokens: Number(fc.context.tokens ?? 0),
                limit: Number(fc.context.limit ?? 0),
                compactionLimit: Number(fc.context.compaction_limit ?? 0),
                usagePercent: Number(fc.context.usage_percent ?? 0),
                canCompact: fc.context.can_compact === true,
              }
            : null,
        }
      }
    }
  }

  if (!userText && !reasoning && !text) return null

  return {
    sessionId: sessionId || basename(filePath, '.jsonl'),
    userText,
    model,
    effort,
    reasoning,
    text,
    usage,
    createTime,
  }
}

/**
 * 列出一个账号下所有 cowork 会话，按时间倒序。
 *
 * 只扫一层目录（cowork 的结构就是 `sessions/<sid>/rollout.jsonl`），
 * 不做递归 —— 递归会把别的产品线目录一起读进来。
 */
function listCoworkSessions(lingxiHome, uid) {
  const root = coworkSessionsRoot(lingxiHome, uid)
  let dirs
  try {
    dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())
  } catch {
    return []
  }
  const out = []
  for (const d of dirs) {
    const file = join(root, d.name, 'rollout.jsonl')
    const parsed = parseCoworkSession(file)
    if (!parsed) continue
    try {
      parsed.mtime = statSync(file).mtimeMs
    } catch {
      parsed.mtime = 0
    }
    out.push(parsed)
  }
  out.sort((a, b) => b.mtime - a.mtime)
  return out
}


/**
 * 从导入文件里取出记录数组。
 *
 * 支持裸数组和三种包装（照 workbuddy 的 `recordsOf`）：
 * - `[...]`
 * - `{ accounts: [...] }`
 * - `{ data: [...] }`
 * - `{ records: [...] }`
 *
 * **只按名称识别包装，不扫「第一个数组」** —— 一个把记录放在无关字段下的文件
 * 应该直接报错，而不是被猜着读。`undefined` 表示「不是导入文档」。
 */
function recordsOfTransfer(node) {
  if (Array.isArray(node)) return node
  if (typeof node !== 'object' || node === null) return undefined
  for (const key of ['accounts', 'data', 'records']) {
    if (Array.isArray(node[key])) return node[key]
  }
  return undefined
}

// ─────────────────────────────────────────────────────────────
// 扫码 / 浏览器登录
// ─────────────────────────────────────────────────────────────

const BROWSER_CANDIDATES = () => [
  process.env['ProgramFiles(x86)'] && `${process.env['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
  process.env.ProgramFiles && `${process.env.ProgramFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
  process.env.ProgramFiles && `${process.env.ProgramFiles}\\Google\\Chrome\\Application\\chrome.exe`,
  process.env['ProgramFiles(x86)'] &&
    `${process.env['ProgramFiles(x86)']}\\Google\\Chrome\\Application\\chrome.exe`,
]

function findBrowser() {
  for (const p of BROWSER_CANDIDATES()) if (p && existsSync(p)) return p
  return null
}

/** 极简 CDP 客户端：够用即可，不引依赖 */
class CdpSession {
  constructor(wsUrl, logger) {
    this.logger = logger
    this.ws = new WebSocket(wsUrl)
    this.seq = 0
    this.pending = new Map()
    this.opened = new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true })
      this.ws.addEventListener('error', () => rej(new Error('CDP 连接失败')), { once: true })
    })
    this.ws.addEventListener('message', (e) => {
      let msg
      try {
        msg = JSON.parse(e.data)
      } catch {
        return
      }
      const slot = msg.id && this.pending.get(msg.id)
      if (!slot) return
      this.pending.delete(msg.id)
      msg.error ? slot.reject(new Error(String(msg.error.message ?? JSON.stringify(msg.error)))) : slot.resolve(msg.result)
    })
  }
  async send(method, params = {}, timeoutMs = 30000) {
    await this.opened
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP 超时: ${method}`))
      }, timeoutMs)
    })
  }
  close() {
    try {
      this.ws.close()
    } catch {
      /* 已关闭 */
    }
  }
}

async function pickPageTarget(port, attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (res.ok) {
        const list = await res.json()
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
        if (page) return page
      }
    } catch {
      /* 端口未就绪 */
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('登录窗口未就绪（CDP 无可用 page target）')
}

/**
 * 起一个**独立 profile** 的浏览器窗口让用户登录，再从 CDP 导出 cookie。
 *
 * 为什么独立 profile：复用用户日常浏览器会读到该用户所有站点的 cookie，
 * 越权面过大；且日常浏览器在跑时同样锁文件。
 *
 * 为什么用 CDP 而不是解 cookie 库：CDP 的 `Network.getAllCookies` 能读到
 * HttpOnly（kso_sid 正是 HttpOnly），且不受文件独占限制 —— 灵犀开着也能用。
 */
async function loginViaBrowser({ logger, timeoutMs = 300000, port = 9333 }) {
  const browser = findBrowser()
  if (!browser) throw new Error('找不到 Edge / Chrome，无法启动登录窗口')

  const profileDir = mkdtempSync(join(tmpdir(), 'lingxi-login-'))
  logger?.info?.(`dsh-connect-lingxi: 启动登录窗口 ${basename(browser)}`)

  const child = spawn(
    browser,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      'https://account.wps.cn/',
    ],
    { detached: false, stdio: 'ignore' },
  )

  let cdp
  const cleanup = () => {
    try {
      cdp?.close()
    } catch {
      /* 已关 */
    }
    try {
      child.kill()
    } catch {
      /* 已退 */
    }
    setTimeout(() => {
      try {
        rmSync(profileDir, { recursive: true, force: true })
      } catch {
        /* 占用中，交给系统清理 */
      }
    }, 3000)
  }

  try {
    const target = await pickPageTarget(port)
    cdp = new CdpSession(target.webSocketDebuggerUrl, logger)
    await cdp.send('Network.enable')

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000))
      let cookies
      try {
        cookies = (await cdp.send('Network.getAllCookies')).cookies ?? []
      } catch {
        continue
      }
      const pick = (name) => cookies.find((c) => c.name === name && c.domain.includes('wps.cn'))?.value
      const kso_sid = pick('kso_sid')
      const wps_sid = pick('wps_sid')
      const uid = pick('uid')
      if (kso_sid && wps_sid && uid) {
        // 昵称只是展示用，拿不到不影响登录
        const nickname = await fetchWpsNickname({ kso_sid, wps_sid, uid })
        return { kso_sid, wps_sid, uid, nickname, source: 'browser-login' }
      }
    }
    throw new Error(`等待登录超时（${Math.round(timeoutMs / 1000)} 秒）。请重新点「扫码登录」。`)
  } finally {
    cleanup()
  }
}


// ─────────────────────────────────────────────────────────────
// 消息压平
// ─────────────────────────────────────────────────────────────

/**
 * 把消息内容（字符串或内容块数组）压成纯文本。
 *
 * ## 图片降级（2026-11-24）
 *
 * 灵犀的 HTTP 通道收不了图片，所以图片一律压成文字占位。但**占位文案要
 * 带信息**，否则模型看到 `[图片已省略]` 完全不知道发生了什么，会答非所问。
 *
 * 工具结果里的图片尤其重要：`browser_screenshot` / `desktop_capture` 这类
 * 工具返回的几乎全是图片。如果只说「已省略」，模型会以为自己拿到了结果
 * 却看不到内容，容易反复重试同一个工具。
 *
 * 所以这里分两种：
 *   - 工具结果里的图片 → 明确告诉模型「这个工具返回了图片，你看不到内容」
 *   - 用户消息里的图片 → 说明「用户发了图但当前通道不支持」
 */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((p) => {
      if (typeof p === 'string') return p
      if (p?.type === 'text') return p.text ?? ''
      if (p?.type === 'image' || p?.type === 'image_url') {
        // 尽量带上尺寸之类的元信息，让模型知道「有图，但看不到」
        const meta = p.image_url?.detail ? `（${p.image_url.detail}）` : ''
        return `[图片${meta}：当前通道不支持图片输入，无法查看内容]`
      }
      if (p?.type === 'tool-result') return textOf(p.content)
      return ''
    })
    .join('')
}

/**
 * 把 OpenAI messages 压成灵犀能吃的单条 question。
 *
 * 灵犀只收 `{question}`，历史必须显式带上（见文件头的无状态说明）。
 * 只保留最近 N 轮：再长对 model-s 无益，且增加内容审核风险。
 *
 * ## 工具消息的处理（2026-11-24 新增）
 *
 * DSH 驱动工具循环，第二轮会发来两类特殊消息：
 *
 * ```js
 * // 1. assistant 带调用记录，content 通常是空字符串
 * { role:'assistant', content:'', tool_calls:[{id,function:{name,arguments}}] }
 * // 2. 工具执行结果
 * { role:'tool', content:'<输出文本>', tool_call_id:'call_xxx' }
 * ```
 *
 * 旧实现里第一条被 `if (!t) continue` 整条跳过（因为 content 为空），
 * 第二条渲染成 `tool：xxx` —— 模型看到结果却不知道是哪个工具给的，
 * 于是会把结果当成用户发言的一部分，答非所问。
 *
 * 现在把两者都渲染成模型能理解的形式，并用工具名把调用与结果关联起来。
 */
function flattenMessages(messages, maxSystemChars, maxHistoryTurns) {
  let sys = messages
    .filter((m) => m.role === 'system')
    .map((m) => textOf(m.content))
    .join('\n\n')
    .trim()
  if (maxSystemChars > 0 && sys.length > maxSystemChars) {
    sys = sys.slice(0, maxSystemChars) + '\n…（系统提示已截断）'
  }

  const convo = messages.filter((m) => m.role !== 'system')
  const recent = convo.slice(-maxHistoryTurns * 2)

  // tool_call_id → 工具名，用于把结果和调用对上号
  const callNames = new Map()
  for (const m of recent) {
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const id = tc?.id
        const name = tc?.function?.name
        if (id && name) callNames.set(id, name)
      }
    }
  }

  const lines = []
  // 历史里是否已经出现过工具调用/工具结果。出现过就说明这一轮的工具阶段
  // 已经结束，必须在结尾明确要求「基于结果作答」而不是「继续调工具」。
  let sawToolRecord = false
  for (const m of recent) {
    // ── assistant 的工具调用记录 ──
    //
    // content 为空但带 tool_calls 时，旧代码会整条丢弃。这里单独渲染。
    if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const calls = m.tool_calls
        .map((tc) => {
          const name = tc?.function?.name ?? '(未知工具)'
          let argsRaw = tc?.function?.arguments
          if (typeof argsRaw === 'string') {
            try {
              argsRaw = JSON.parse(argsRaw)
            } catch {
              /* 保留原始字符串 */
            }
          }
          const args = argsRaw && typeof argsRaw === 'object' ? JSON.stringify(argsRaw) : String(argsRaw ?? '{}')
          return `${name}(${args})`
        })
        .join('、')
      // 措辞用「已调用 / 已执行」而不是「助手调用工具：」，因为后者读起来
      // 像一份待办清单。模型看到「助手调用工具：read_file(...)」+ 后面的
      // 工具结果时，有一半概率把它当成「我该做的事」而重新执行一遍。
      lines.push(`【已执行】${calls}`)
      sawToolRecord = true
      // 调用时可能同时有铺垫文字，一并保留
      const t = textOf(m.content).trim()
      if (t) lines.push(`助手：${t}`)
      continue
    }

    // ── 工具执行结果 ──
    if (m.role === 'tool') {
      const t = textOf(m.content).trim()
      if (!t) continue
      const name = callNames.get(m.tool_call_id) ?? '工具'
      const clipped =
        t.length > MAX_TOOL_RESULT_CHARS
          ? t.slice(0, MAX_TOOL_RESULT_CHARS) + `\n…（结果过长已截断，原长 ${t.length} 字符）`
          : t
      lines.push(`【工具结果 · 已返回】${name} 返回：\n${clipped}`)
      sawToolRecord = true
      continue
    }

    // ── 普通消息 ──
    const t = textOf(m.content).trim()
    if (!t) continue
    if (m.role === 'user') lines.push(`用户：${t}`)
    else if (m.role === 'assistant') lines.push(`助手：${t}`)
    else lines.push(`${m.role}：${t}`)
  }

  let question = lines.join('\n\n')
  // 最后一条消息是不是工具结果？这决定了结尾该给哪种指令。
  //
  // 踩过的坑（2026-11-24）：原来不管结尾是什么，一律写
  //   「（以上是对话历史，请针对最后一条「用户」发言作出回应，不要复述历史。）」
  // 当最后一条是工具结果时，这句话把模型的注意力推回到更早的那条用户发言上，
  // 于是它把「读文件」这件事重新做一遍 —— 实测 4 次里 2 次返回重复的
  // tool_calls、正文为空，DSH 侧表现为「工具调用完不回答」。
  const lastMsg = recent[recent.length - 1]
  const endsWithToolResult = lastMsg && lastMsg.role === 'tool'

  if (endsWithToolResult) {
    // ## 这段指令的两次翻车史（务必读，别再犯）
    //
    // ### 翻车 1：没有指令 → 重复调用
    // 原来不管结尾是什么，一律写「请针对最后一条「用户」发言作出回应」。
    // 当最后一条是工具结果时，这句话把注意力推回更早的用户发言，模型
    // 于是把「读文件」又做一遍 —— 4 次里 2 次返回重复 tool_calls、正文为空。
    //
    // ### 翻车 2：「不要再调用任何工具」→ 多步任务被拦腰截断
    // 为了压重复调用，改成强制终止 + 要求「先原样引用工具结果」。
    // 单步任务确实好了（12/12），但**多步任务全废**：用户要「打开浏览器
    // 再点开右下角视频」，desktop_look 一返回就被这句「不要再调用任何工具」
    // 拦住，模型只能说「接下来我将识别页面元素并点击」，然后结束。
    // 用户不得不连发三轮「你继续做下去啊」「你立即点击」。
    // 实测（12 次/变体，多步场景）：
    //   强制终止          7/12
    //   判据式（下面这段） 12/12
    //
    // 更糟的是「请先原样引用工具结果」被**字面执行**：模型把工具返回的
    // 整段 JSON 贴成 `### 工具执行结果引用 > ```json {…}```` 当作回答。
    // 实测对照（10 次/变体）：不复述工具结果 → 0/10 糊 JSON；一旦要求
    // 「引用」，10 次里有多次把原始 JSON 当答案正文。
    // **结论：永远不要让模型复述工具结果。**
    //
    // ### 现在的写法：让模型自己判断做没做完
    // 关键是**判据**而不是**禁令**。禁止性指令只能一刀切，判据式指令让模型
    // 按实际情况分流：完成就收尾，没完成就继续调下一个工具。
    // 「承诺不等于完成」这句是专门针对「接下来我将…」这种空承诺加的。
    question +=
      '\n\n（工具结果已返回。请先判断：用户最初的要求现在完成了吗？' +
      '—— **若已经完成**：直接给出结论，不要再调用工具。' +
      '—— **若还没完成**（例如用户要的是一连串操作，这只是其中一步）：' +
      '继续调用下一个需要的工具，直到真正做完为止。不要停在「接下来我将…」这种承诺上，' +
      '承诺不等于完成，用户要的是结果。' +
      '两种情况下都**不要重复执行参数相同的同一个调用**，那一步的结果已经在上面了。）'
  } else if (sawToolRecord) {
    question +=
      '\n\n（以上是对话历史，其中已经执行过工具。请针对最后一条「用户」发言作答；' +
      '需要的信息若已在上面的工具结果里，就直接用，不要重复调用工具。）'
  } else if (recent.length > 1) {
    question += '\n\n（以上是对话历史，请针对最后一条「用户」发言作出回应，不要复述历史。）'
  }
  if (sys) question = `【系统要求】\n${sys}\n\n【对话】\n${question}`
  return question
}

// ─────────────────────────────────────────────────────────────
// 工具调用（function calling 模拟层）
// ─────────────────────────────────────────────────────────────

/**
 * ## 为什么需要「模拟」
 *
 * 灵犀的 HTTP 通道**不支持原生 function calling**（实测：把畸形 `tools`
 * 发过去仍返回 200，说明服务端根本不解析该字段；带标准 `tools` 也不会
 * 返回任何 `tool_calls`）。
 *
 * 所以只能自己搭一层：把工具定义写成提示词，让模型按约定格式输出，
 * 再把输出翻译回 OpenAI 的 `tool_calls`。DSH 拿到后自己执行工具，
 * 把结果以 `role:"tool"` 发回来 —— **循环由 DSH 驱动，本插件不自己跑**。
 *
 * ## 格式选择：fenced-json
 *
 * MVP 阶段实测了四种格式（每种 2 次，deepseek-v4.1-flash）：
 *
 * | 格式 | 成绩 | 现象 |
 * |---|---|---|
 * | `<tool_call>` XML 标签 | 0/2 | 模型不认，回「链接无法读取」 |
 * | **json 代码块** | **2/2** | 稳定，跨 5 个模型全通 |
 * | 裸 JSON | 0/2 | 模型当成在聊文件路径，直接报错 |
 * | OpenAI `tool_calls` 数组 | 1/2 | 一次成功一次退化成道歉 |
 *
 * 所以只支持 json 代码块这一种。跨模型验证：deepseek-v4.1-flash /
 * deepseek-v4-pro-0813 / qwen3.8_flash / GLM-5.3 / kimi-k3 全部 2/2。
 *
 * ## 实测可靠性
 *
 * - 稳定性 5/5、选对工具 3/3、参数准确 3/3、thinking 开启 3/3
 * - 流式判定可在代码块闭合瞬间完成，比等全文快约 1.3 秒
 * - thinking 开启只多约 0.5–1.2 秒（不是最初估计的 5.5 秒）
 * - 思考流从未出现代码块（0/3），不会污染正文解析
 */

/**
 * 工具说明里最多列多少个工具。
 *
 * 演变过程（每一版都是实测逼出来的）：
 * - 20：太少，`.slice(0, 20)` 把浏览器工具砍掉 → 「能读文件但用不了浏览器」
 * - 60：仍然不够。实测一台装齐插件的 DSH 有 85 个工具、只读过滤后 74 个，
 *   60 会把排在后面的 14 个静默砍掉 —— 其中就有 `skill`、`subagent`、
 *   `workflow`、`generate_image`、`present`、`musicbox`。
 *   模型用不了这些工具，表现出来就是「不智能」。
 * - 120：当前值。覆盖到真实规模，留出插件增加工具的余量。
 *
 * ⚠️ 数量上限只是第一道闸。真正决定能不能放开的是**字符预算**：
 * 见 MAX_TOOL_PROMPT_CHARS —— 万一 120 个工具的描述加起来超预算，
 * 会先压描述长度，而不是砍工具（砍工具 = 静默剥夺能力，压描述 = 只是少点细节）。
 */
const MAX_TOOLS_IN_PROMPT = 120

/**
 * 工具说明整段的字符上限。
 *
 * 为什么需要：上游实测可用约 385,000 字符，超过 395,000 会 HTTP 200 但
 * 静默返回空正文（见 LINGXI_CONTEXT_WINDOW 注释）。工具说明是最容易被
 * 忽略的大块 —— doubao 适配器的注释记着同一件事：131 个真实 DSH schema
 * 单独就约 139 KB，而按 token 计的压缩器看不见它。
 *
 * 120 个工具 × 典型 400–900 字符描述 × 含 schema，最坏情况约 15 万字符。
 * 这个预算留住 6 万，剩下的给系统提示（6 万）与对话历史（实测 385K 可容）。
 */
const MAX_TOOL_PROMPT_CHARS = 60000

/**
 * 工具排序优先级：越靠前越先列出来。
 *
 * 为什么需要：工具多到超限时，被砍掉的是排在后面的。把最常用的排前面，
 * 保证它们一定进得了提示词。没有命中任何前缀的排在最后（保持原顺序）。
 */
const TOOL_PRIORITY_PREFIXES = [
  'read', 'list', 'glob', 'grep', 'search', 'get', 'view', 'stat', // 文件读
  'browser', 'web', 'fetch', 'open', 'navigate', 'click', 'screenshot', // 浏览器
  'desktop', 'computer', 'window', // 桌面操作
]

function toolPriority(name) {
  const lower = String(name).toLowerCase()
  for (let i = 0; i < TOOL_PRIORITY_PREFIXES.length; i++) {
    if (lower.startsWith(TOOL_PRIORITY_PREFIXES[i])) return i
  }
  return TOOL_PRIORITY_PREFIXES.length
}

/** 单个工具描述的最大字符数，防止 schema 过大撑爆提示词 */
const MAX_TOOL_DESC_CHARS = 1200

/** 工具结果回填时的截断上限（字符） */
const MAX_TOOL_RESULT_CHARS = 8000

/**
 * 把 OpenAI `tools` 数组转成提示词片段。
 *
 * 只取 `function.name` / `description` / `parameters`，`strict` 等字段
 * 对模型无意义，丢掉。参数 Schema 直接 JSON.stringify —— 实测模型能读懂
 * 原始 JSON Schema，不需要转成自然语言（转了反而丢精度）。
 */
/**
 * 收集本轮已经执行过的工具调用。
 *
 * 为什么需要这个：模型拿到【工具结果】后，有相当高的概率把同一个工具
 * 用同样的参数再调一次 —— 实测 deepseek-v4.1-flash 在「读文件 → 回填
 * 内容 → 问首行」这个最短链路上，4 次里 2 次重复调用、正文为空。
 * 在结尾用自然语言叮嘱「不要再调用」几乎无效（改完反而 3/4 失败），
 * 因为那段话离工具清单太远。
 *
 * 有效做法是把「已执行」这件事写进**工具清单本身**，让模型读到工具定义
 * 时立刻看到「这个已经跑过了」。这里负责把历史里的 tool_calls 抽出来。
 */
function collectExecutedCalls(messages, maxHistoryTurns) {
  const convo = Array.isArray(messages) ? messages.filter((m) => m.role !== 'system') : []
  const recent = convo.slice(-maxHistoryTurns * 2)
  const out = []
  for (const m of recent) {
    if (!Array.isArray(m.tool_calls)) continue
    for (const tc of m.tool_calls) {
      const name = tc?.function?.name
      if (!name) continue
      let argsRaw = tc?.function?.arguments
      if (typeof argsRaw === 'string') {
        try {
          argsRaw = JSON.parse(argsRaw)
        } catch {
          /* 保留原始字符串 */
        }
      }
      const argsObj = argsRaw && typeof argsRaw === 'object' && !Array.isArray(argsRaw) ? argsRaw : null
      out.push({
        name,
        argsText: argsObj ? JSON.stringify(argsObj) : String(argsRaw ?? '{}'),
        // 用于判断「同工具同参数」：键排序后序列化，避免字段顺序影响比较
        argsKey: argsObj
          ? JSON.stringify(Object.keys(argsObj).sort().map((k) => [k, argsObj[k]]))
          : String(argsRaw ?? ''),
      })
    }
  }
  return out
}

/**
 * 生成工具说明提示词。
 *
 * `executed` 由 collectExecutedCalls 提供；命中的工具会在定义里直接标注
 * 「本轮已执行」，并附上当时的参数 —— 这是抑制重复调用最有效的手段。
 */
function buildToolPrompt(tools, executed) {
  if (!Array.isArray(tools) || tools.length === 0) return ''

  const executedList = Array.isArray(executed) ? executed : []
  // name → 该工具已执行过的参数文本列表
  const executedByName = new Map()
  for (const e of executedList) {
    if (!executedByName.has(e.name)) executedByName.set(e.name, [])
    executedByName.get(e.name).push(e.argsText)
  }

  const valid = tools.filter((t) => t && t.type === 'function' && t.function && typeof t.function.name === 'string')
  if (valid.length === 0) return ''

  // 按优先级稳定排序：常用工具（读/搜/浏览器/桌面）排前面，
  // 超限时保证它们一定进得了提示词
  const ranked = valid
    .map((t, i) => ({ t, i, p: toolPriority(t.function.name) }))
    .sort((a, b) => a.p - b.p || a.i - b.i)
    .map((x) => x.t)

  const usable = ranked.slice(0, MAX_TOOLS_IN_PROMPT)

  /**
   * Schema 压缩：只保留「属性名 + 必填标记 + 类型」，丢掉属性级 description。
   *
   * 依据（2026-11-24 实测，5 个用例 × 3 轮）：原始 JSON Schema 与极简记法
   * 都是 15/15 全对，但体量从 1097 字符降到 576（-47%）。既然效果等价，
   * 预算紧张时就该用省的那种。
   *
   * 只在超出字符预算时启用 —— 预算够就保留完整 schema，信息更全。
   */
  function miniSchema(s) {
    if (!s || typeof s !== 'object') return '{}'
    const props = s.properties
    if (!props || typeof props !== 'object') return '{}'
    const req = new Set(Array.isArray(s.required) ? s.required : [])
    const parts = Object.entries(props).map(([k, v]) => {
      let t = (v && v.type) || 'any'
      if (t === 'array' && v.items && v.items.type) t = `${v.items.type}[]`
      if (Array.isArray(v.enum)) t = v.enum.map((e) => JSON.stringify(e)).join('|')
      return `${k}${req.has(k) ? '*' : ''}:${t}`
    })
    return `{${parts.join(',')}}`
  }

  /** 生成一个工具块。`compact` 为 true 时用极简 schema、压缩描述。 */
  function renderBlock(t, compact) {
    const f = t.function
    let desc = typeof f.description === 'string' ? f.description : ''
    const descCap = compact ? Math.min(300, MAX_TOOL_DESC_CHARS) : MAX_TOOL_DESC_CHARS
    if (desc.length > descCap) desc = desc.slice(0, descCap) + '…'
    const params = !f.parameters
      ? '{"type":"object","properties":{}}'
      : compact
        ? miniSchema(f.parameters)
        : JSON.stringify(f.parameters)
    // 已执行标注：紧跟在工具名后面，模型扫工具清单时必然看到。
    //
    // 文案刻意写成「已用过的参数…别再重复这一组」而不是「本轮已执行」。
    // 后者读起来像「这个工具已经完成使命了」，会连带压掉同一工具的后续
    // 合理调用（比如先 desktop_look 一个大窗口，再 look 一个子窗口）。
    // 限定在参数层面，模型才能区分「重复」和「下一步」。
    const done = executedByName.get(f.name)
    const doneNote = done
      ? `【已用过的参数（别重复这一组）：${done.map((a) => (a.length > 160 ? a.slice(0, 160) + '…' : a)).join(' / ')}】`
      : ''
    return [
      `工具名：${f.name}${doneNote ? ' ' + doneNote : ''}`,
      desc ? `说明：${desc}` : '',
      `参数 Schema：${params}`,
    ]
      .filter(Boolean)
      .join('\n')
  }

  // 先按完整格式渲染。超预算就整体降到紧凑格式（**不砍工具**）。
  //
  // 为什么优先压格式而不是砍工具：砍掉一个工具等于永久剥夺模型的一项能力，
  // 用户看不到任何提示；压格式只是让描述短一点，工具还在、还能调。
  let rendered = usable
  let blocks = usable.map((t) => renderBlock(t, false))
  let joined = blocks.join('\n\n')
  if (joined.length > MAX_TOOL_PROMPT_CHARS) {
    blocks = usable.map((t) => renderBlock(t, true))
    joined = blocks.join('\n\n')
  }
  // 紧凑格式还超预算 → 才按数量截断（保住优先级高的）
  let droppedNote = ''
  if (joined.length > MAX_TOOL_PROMPT_CHARS) {
    const kept = []
    let acc = 0
    for (let i = 0; i < usable.length; i++) {
      const b = blocks[i]
      if (acc + b.length > MAX_TOOL_PROMPT_CHARS) {
        droppedNote = `\n（注意：受篇幅限制，另有 ${usable.length - kept.length} 个工具未列出，不要调用未列出的工具。）`
        break
      }
      kept.push(b)
      acc += b.length + 2
    }
    blocks = kept
    rendered = usable.slice(0, kept.length)
    joined = blocks.join('\n\n')
  }

  const truncatedNote =
    tools.length > rendered.length
      ? droppedNote || `\n（注意：还有 ${tools.length - rendered.length} 个工具未列出，不要调用未列出的工具。）`
      : droppedNote

  // 有工具被执行过时，规则第 0 条点名具体调用。放在最前面，
  // 因为这是模型最容易犯的错，也是最难靠末尾叮嘱纠正的。
  //
  // ⚠️ 措辞必须限定在「参数完全相同」上。
  // 上一版写的是「请直接使用已经拿到的结果作答」，等于告诉模型别再调工具
  // —— 多步任务（先 look 再 click）走到第二步就被这条拦住。现在只禁止
  // 真正无意义的重放：同名 + 同参数。同名但参数不同是正常的多步操作。
  const executedRule =
    executedList.length > 0
      ? `0. **参数完全相同的调用不要重放**。下面这些调用本轮已经跑完，结果已经在对话里：
${executedList
  .map((e) => `   - ${e.name}(${e.argsText.length > 160 ? e.argsText.slice(0, 160) + '…' : e.argsText})`)
  .join('\n')}
   这些**同一个工具 + 同一组参数**的调用不必再做，结果直接引用上面已有的即可。
   但如果你还需要别的东西（换一个工具，或同一工具换参数），照常发起新调用。
`
      : ''

  return `你是执行型助手，只能通过本次 DSH 请求明确列出的工具操作当前工作区。

【可用工具】
${blocks.join('\n\n')}
${truncatedNote}【调用方式】
需要调用工具时，可先用一句话告诉用户当前要做的步骤，然后输出一个代码围栏，
语言标记为 \`lingxi-tool\`，围栏内放恰好一个 JSON 对象：
\`\`\`lingxi-tool
{"tool":"工具名","arguments":{"参数名":"参数值"}}
\`\`\`

系统会在用户的真实机器上执行它，结果以【工具结果】开头的消息回给你，然后你继续推进。
一次也可以写多个调用（JSON 数组），但数组里每一项都要是同样格式的对象。

【规则】
${executedRule}1. 只调用上面列出的工具名，不要伪造工具或绕过 DSH 权限
2. arguments 必须是合法 JSON 对象，字段严格按参数 Schema（双引号、无注释、无尾逗号）
3. 不需要工具时直接正常回答，**不要**输出代码围栏
4. 向用户显示简短进度与操作结果，不输出隐藏的逐步思维链

【行为准则】
这几个坑都是实测踩出来的，比格式规则更影响成败：

- **需要文件操作时，先用一句简短进度说明，再调用工具**；不要长篇计划，
  也不要贴代码让用户手工执行。
- **严禁声称「已完成」「已修改」「已经读取」，除非你真的收到了对应的【工具结果】。**
  没收到结果就等于没做。编造执行结果比承认「我做不了」糟糕得多。
- **不要把自己的假设当成事实。** 需要确认文件内容、目录结构、命令输出时，
  去调用工具拿真实数据，而不是凭印象推测完就下结论。
- **改完文件先重新读一遍再决定下一步**，不要凭记忆连续叠加多次改动。
- 回答要落到用户的实际问题上：结论在前，依据在后；不要复述工具原始输出，
  也不要只报告「我执行了某某工具」而不给结论。
- **不要猜参数值。** 这点最容易踩：要点击某处却不知道坐标时，模型会自己假设
  「1920 宽的窗口，右下角大概是 x=1750、y=900 吧」，然后反复推翻自己
  （实测「不对…」出现 89 次，思考膨胀到正文的 7 倍），最后仍填了个猜的值。
  **正确做法：**
  1. 有能取数据的工具（截图/OCR/控件列表/读取文件/执行命令）→ 先调它，
     拿到确定的值再动手。一次调用换掉几十句自我怀疑。
  2. 没有能取数据的工具 → **直接说清楚缺什么**（「我不知道这个按钮的坐标，
     需要先截图识别」），不要编一个看起来合理的数字硬填。
  编造参数比坦白缺少信息糟糕得多：前者会真的点错、改错。
- 工具失败或被拒绝时，如实说明失败原因并给出可行的下一步，
  不要用「已完成」掩盖失败，也不要换个工具名偷偷重试同一件事。`
}

/**
 * 流式工具调用解析器。
 *
 * 逐增量喂入正文，一旦检测到**闭合的** json 代码块就立刻返回调用，
 * 之后所有正文都视为「已截断」，不再向外发。
 *
 * ## 为什么必须流式判定
 *
 * 实测：代码块闭合时即可判定，平均比模型说完快 1.1–1.5 秒。如果等全文
 * 结束再解析，用户要多等这么久才看到工具开始执行。
 *
 * ## 为什么只认第一个代码块
 *
 * 约定「一次只调一个工具」。多个代码块时取第一个，其余丢弃 —— 避免
 * 模型在正文里贴示例代码被误判成调用。
 */
function createToolCallParser() {
  let buf = ''
  let settled = null
  let closed = false
  /** 代码块开始前是否有实质正文（用于判断模型是否在「解释」而不是「调用」） */
  let preamble = ''
  /**
   * 已经扫描过的代码块结束位置。
   *
   * 踩过的坑（2026-11-24）：旧实现只匹配**第一个**代码块，且一旦那个块
   * 不是合法 JSON 就 `closed = true` 永久放弃。但模型经常先贴一段正常
   * 代码块、再贴工具调用，例如：
   *
   *   该文件第一行是：
   *   ```json
   *   {
   *   ```
   *   还需要读另一个文件：
   *   ```json
   *   {"tool":"read_file","arguments":{"path":"..."}}
   *   ```
   *
   * 第一个块解析失败 → 直接放弃 → 真正的调用被丢弃 → DSH 侧看到的是
   * 「工具调用完不回答」或者「正文里混着 JSON 残渣」。实测在「连续读
   * 两个文件」这个场景里 100% 复现。
   *
   * 现在改成：逐个扫描所有代码块，跳过不是工具调用的，继续往后找。
   */
  let scanFrom = 0

  /** 从 buf[from..] 找出下一个完整代码块。返回 {start, bodyStart, bodyEnd, end} 或 null */
  function nextFence(from) {
    const start = buf.indexOf('```', from)
    if (start < 0) return null
    // 跳过语言标记（json / JSON / tool / 空），并容忍标记前的空白。
    //
    // 踩过的坑（2026-11-24 审计）：原来写成 `while (/[a-zA-Z0-9_+-]/)`，
    // 遇到 ` ``` json`（反引号后先有个空格）时第一个字符就是空格，循环
    // 立刻停止，于是 bodyStart 指向空格后的 `json`，正文被当成非 JSON，
    // 整块判失败。模型输出 ` ``` json` 并不罕见。
    let p = start + 3
    while (p < buf.length && /[ \t]/.test(buf[p])) p++
    while (p < buf.length && /[a-zA-Z0-9_+-]/.test(buf[p])) p++
    while (p < buf.length && /[ \t]/.test(buf[p])) p++
    const bodyStart = p
    const end = buf.indexOf('```', bodyStart)
    if (end < 0) return null // 还没闭合
    return { start, bodyStart, bodyEnd: end, end: end + 3 }
  }

  /**
   * 把模型可能写歪的 JSON 修正到可解析。
   *
   * 借鉴 dsh-providers-hub 的 dsml 层：那套实现为了「模型把标记写坏」建了
   * 三层归一化（双竖线 → 别名 → 标签空白）。我们没有标记问题，但有同型的
   * 「JSON 被中文输入法污染」问题 —— 实测模型会输出：
   *
   *   {“tool”:“read_file”,“arguments”:{“path”:“a”}}   ← 中文引号 + 中文冒号
   *   {'tool':'read_file','arguments':{'path':'a'}}   ← 单引号
   *
   * 三种都让 JSON.parse 直接失败、调用被丢弃。中文场景下这不是小概率。
   * 归一化是幂等的：规范 JSON 过一遍原样返回。
   */
  function repairJson(t) {
    let s = t
    // 1. 中文引号 → ASCII 双引号
    s = s.replace(/[\u201c\u201d\u2033]/g, '"')
    // 2. 中文冒号 → ASCII 冒号（只在字符串外替换，但这里简单处理：
    //    中文冒号几乎不会出现在合法 JSON 的字符串值里被误伤的概率极低，
    //    且即使误伤，后续 JSON.parse 失败也只是回到「未识别」，不会错调工具）
    s = s.replace(/\uff1a/g, ':')
    // 3. 中文逗号 → ASCII 逗号
    s = s.replace(/\uff0c/g, ',')
    // 4. 单引号 JSON → 双引号。逐字符扫描，只处理「字符串定界符位置的单引号」，
    //    避免把字符串内部合法的单引号（如 it's）也改掉。
    if (!s.includes('"') && s.includes("'")) {
      let out = ''
      let inStr = false
      for (let i = 0; i < s.length; i++) {
        const ch = s[i]
        if (ch === "'") {
          out += '"'
          inStr = !inStr
        } else if (ch === '\\' && inStr && i + 1 < s.length) {
          out += ch + s[i + 1]
          i++
        } else if (ch === '"' && inStr) {
          // 字符串内部的裸双引号 → 转义
          out += '\\"'
        } else {
          out += ch
        }
      }
      s = out
    }
    // 5. 去掉对象/数组里的尾随逗号：{"a":1,} / [1,2,]
    s = s.replace(/,(\s*[}\]])/g, '$1')
    return s
  }

  /**
   * 把代码块正文解析成工具调用。
   *
   * 返回 `{ calls: [{name,args}], raw }`，`calls` 可能为空数组（表示
   * 「这个块不是工具调用」）。数组形式（一次调多个）会被展开成多条 ——
   * 旧实现只认单个对象，模型写数组时整块被判失败、调用丢失。
   */
  function asCall(bodyText) {
    const t = bodyText.trim()
    let obj
    try {
      obj = JSON.parse(t)
    } catch {
      // 直接解析失败 → 试一次归一化修复
      try {
        obj = JSON.parse(repairJson(t))
      } catch {
        return { calls: [] }
      }
    }

    const one = (o) => {
      if (!o || typeof o !== 'object' || Array.isArray(o)) return null
      const name = typeof o.tool === 'string' ? o.tool : typeof o.name === 'string' ? o.name : ''
      if (!name) return null
      let args = o.arguments ?? o.args ?? {}
      // 模型有时把 arguments 写成 JSON 字符串，兼容一下
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args)
        } catch {
          try {
            args = JSON.parse(repairJson(args))
          } catch {
            args = {}
          }
        }
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) args = {}
      return { name, args }
    }

    // 数组形式：一次调多个工具
    if (Array.isArray(obj)) {
      const calls = obj.map(one).filter(Boolean)
      return { calls }
    }
    const c = one(obj)
    return { calls: c ? [c] : [] }
  }

  return {
    /**
     * 喂一个正文增量。
     * @returns {{name:string,args:object}|null} 刚闭合的调用，或 null
     */
    push(delta) {
      if (closed || typeof delta !== 'string' || !delta) return null
      buf += delta

      // 逐个代码块往后扫，跳过非调用块
      for (;;) {
        const f = nextFence(scanFrom)
        if (!f) return null // 没有完整块了（可能还在等闭合）
        const { calls } = asCall(buf.slice(f.bodyStart, f.bodyEnd))
        if (calls.length > 0) {
          closed = true
          preamble = buf.slice(0, f.start).trim()
          // 一次最多发 4 个调用，避免模型贴一堆示例时把 DSH 打爆
          settled = calls.slice(0, 4)
          return settled
        }
        // 这个块不是调用：记下来，继续找下一个
        scanFrom = f.end
      }
    },

    /** 是否已经判定过（无论成功还是判定为「不是调用」） */
    get done() {
      return closed
    },
    /** 已解析出的调用数组，没有则 null */
    get result() {
      return settled
    },
    /** 代码块之前累积的正文（判定为调用时，这段通常是「我来看一下」之类的铺垫） */
    get preambleText() {
      return preamble
    },

    /**
     * 当前正在累积的代码块**看起来像不像**工具调用。
     *
     * 为什么需要这个判断：模型正常回答里也会出现代码块（例如回答「文件
     * 第一行是什么」时贴一段 ```{```）。如果见到 ``` 就无脑扣住不发，
     * 用户会看到空回复 —— 这是实测踩到的真实 bug。
     *
     * 只有代码块内容里出现 `"tool"` / `"name"` 这类工具调用特征字段时，
     * 才认定「可能是调用，先扣住等闭合」。否则照常输出。
     *
     * 未闭合时返回 true 表示「先别发」，false 表示「可以照常发」。
     */
    pendingLooksLikeToolCall() {
      if (closed) return false
      // 只看「还没扫过的那一段」里有没有未闭合的代码块
      const f = nextFence(scanFrom)
      if (f) return false // 有完整块但还没判定 → push 会处理，不必扣
      const start = buf.indexOf('```', scanFrom)
      if (start < 0) return false
      // 取代码块内部已收到的部分
      const after = buf.slice(start + 3)
      // 去掉语言标记（同样容忍标记前的空白）
      const body = after.replace(/^[ \t]*[a-zA-Z0-9_+-]*[ \t]*/, '')
      // 还没收到任何内容：可能是调用，先扣住（增量很短，扣住代价极小）
      if (body.trim().length === 0) return true
      // 出现了工具调用特征字段 → 是调用。中文引号也算特征。
      if (/["“”]?(tool|name)["“”]?\s*[:：]/.test(body)) return true
      // 已经能看出是别的结构（数组、普通字符串等）→ 不是调用，放行
      const trimmed = body.trimStart()
      if (trimmed.startsWith('"') || trimmed.startsWith('```')) return false
      // 数组：可能是多调用，也可能是示例数据 —— 看里面有没有 tool 特征
      if (trimmed.startsWith('[')) return body.length < 300
      // 收到了一半的 JSON 对象但还没出现特征字段：再等等，但限制长度
      if (trimmed.startsWith('{')) return body.length < 200
      return false
    },
  }
}

/**
 * 把工具调用渲染成 OpenAI 的 `delta.tool_calls`。
 *
 * ⚠️ `arguments` 必须是 **JSON 字符串**，不是对象。
 * pi-ai 的解析逻辑是 `block.partialArgs += toolCall.function.arguments`，
 * 传对象会被拼成 `"[object Object]"`，`JSON.parse` 直接失败。
 */
function toToolCallsDelta(calls, baseIndex = 0) {
  return calls.map((c, i) => ({
    index: baseIndex + i,
    id: c.id,
    type: 'function',
    function: {
      name: c.name,
      arguments: JSON.stringify(c.args ?? {}),
    },
  }))
}

/**
 * 判断一个工具名是否属于只读白名单。
 *
 * 默认只放行只读工具：插件从「纯对话」变成「能触发工具执行」之后，
 * 写操作（write_file / bash / edit）的风险等级完全不同。用户明确
 * 需要时再通过配置放开。
 */
/**
 * 判断一个工具是否属于「只读」。
 *
 * ## 为什么改成「默认放行 + 黑名单」
 *
 * 最初是白名单（只放行 read/list/get/… 开头）。实测发现这条路走不通：
 * DSH 的工具名五花八门（`browser_navigate`、`web_fetch`、`computer_*`、
 * 各种 MCP 工具），白名单必然漏，用户会遇到「能读文件但用不了浏览器」
 * 这种莫名其妙的情况 —— 而那恰恰是用户最想要的能力。
 *
 * 改成黑名单：**只拦截明确的破坏性操作**，其余全部放行。
 *
 * ## 黑名单覆盖什么
 *
 * - 文件写入：write / edit / create / delete / move / rename / mkdir / rmdir
 * - 命令执行：exec / run / bash / shell / spawn / eval
 * - 系统修改：kill / chmod / chown / patch / apply / install / uninstall
 * - 外发数据：upload / send / post / put / publish / deploy / push
 *
 * ## 已知局限
 *
 * 黑名单是**名字匹配**，靠不住：叫 `do_stuff` 的工具能删库也拦不住。
 * 所以这层只防「手滑」，不是安全边界。真正的安全边界在 DSH 侧：
 * 工具调用要经审批、权限模式要设对。这里的目标是「别让模拟层意外
 * 触发明显危险的操作」，不是「保证安全」。
 *
 * ## PTC 预设的 `run_code` 是例外（2026-12-22）
 *
 * DSH 的 PTC 预设**只暴露一个工具 `run_code`**：模型写一段 TypeScript，
 * 在宿主里调 `tools.pwsh(...)` / `tools.read(...)` 等。黑名单按名字匹配，
 * `run_code` 被 `run` + 边界匹配到 ⇒ 整个工具被剔掉 ⇒ 发给上游的 `tools`
 * 数组为空 ⇒ 模型连「有哪些工具可用」都不知道，只能凭训练印象把 DSML
 * 工具调用写成正文（会话 de9d33ae turn 37/38 就是这么坏的，兜底也因此
 * 没有 allowedTools 可校验）。
 *
 * `run_code` 本身不是破坏性操作 —— 它是 DSH 的沙箱执行入口，具体能调
 * 哪些 `tools.*` 由宿主按当前审批/权限预设决定，插件这里拦名字只会
 * 把所有 PTC 会话的工具全拦死。因此对 `run_code` 放行。
 */
const DESTRUCTIVE_TOOL_RE =
  /(^|_)(write|edit|create|delete|remove|unlink|move|rename|mkdir|rmdir|rm|truncate|overwrite|save|put|patch|apply|insert|append|format|wipe|clear|drop|reset|restore|exec|execute|run|spawn|bash|shell|sh|cmd|powershell|eval|compile|build|install|uninstall|upgrade|kill|terminate|chmod|chown|chattr|mount|umount|upload|send|post|publish|deploy|push|submit|commit|checkout|merge|rebase|reset)(_|$)/i

/** PTC 预设唯一暴露的工具；是否允许里面的 `tools.*` 由 DSH 宿主按审批预设决定，不放插件黑名单拦。 */
const PTC_ENTRY_TOOL = 'run_code'

function isReadonlyTool(name) {
  if (typeof name !== 'string' || !name) return false
  // PTC 入口工具永远放行：拦掉它等于把整条 HTTP/PTC 通道的工具都清空
  if (name === PTC_ENTRY_TOOL) return true
  // 命中黑名单 → 拦截
  if (DESTRUCTIVE_TOOL_RE.test(name)) return false
  // 其余默认放行：宁可让用户用上浏览器/抓网页，也不要因为名字没猜中而拦掉
  return true
}


// ─────────────────────────────────────────────────────────────
// token 估算
// ─────────────────────────────────────────────────────────────

/**
 * 本地 token 估算。
 *
 * ## 为什么必须自己算
 *
 * 灵犀两条通道都**不返回任何 token 字段**（实测：专家模式 SSE 里 29 个键
 * 没有任何 token/usage/cost；普通通道同样没有；`/messages` 端点也没有；
 * `credits/balance` 只给智点余额，且实测请求前后不变，无法用来反推）。
 *
 * 于是只有两种做法：留 0（DSH 与 cost-meter 都显示 0，等于没有），或者
 * 本地估一个。这里选后者，但**明确标注是估算**，不假装是上游数字。
 *
 * ## 系数
 *
 * DeepSeek / Qwen / GLM / Kimi 这一档词表对中文约 **1 token ≈ 1.4–1.5 字**
 * （即 0.67–0.71 token/字），对英文约 **1 token ≈ 3.6 字符**。
 * 混排文本按两类相加：
 *
 *     估算 = CJK 字数 × 0.7 + 非 CJK 字符 ÷ 3.6
 *
 * 短文本用 `ceil` 而不是 `round`：一个「你好」在真分词器里是 2 token
 * （两个字各一个），`round(1.4)=1` 会系统性偏低。只有长度足够（≥ 12 个
 * 计量单位）时小数部分才有统计意义，那时才用 `round`。
 *
 * 不引入 tiktoken 之类的真分词器：那要多背几 MB 词表，而这里的数字只用于
 * 费用估算，量级正确比精确到个位更重要。
 */
function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0)
    // CJK 统一表意文字 / 扩展 A / 兼容表意 / 全角标点 / 假名 / 谚文
    if (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0x3000 && cp <= 0x303f) ||
      (cp >= 0xff00 && cp <= 0xffef) ||
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0xac00 && cp <= 0xd7af)
    ) {
      cjk += 1
    } else {
      other += 1
    }
  }
  const raw = cjk * 0.7 + other / 3.6
  // 短文本小数部分不可信，向上取整；长文本才用四舍五入
  const rounded = cjk + other / 3.6 < 12 ? Math.ceil(raw) : Math.round(raw)
  return Math.max(1, rounded)
}

/**
 * 组装 OpenAI 的 `usage` 对象。
 *
 * pi-ai 的 `parseChunkUsage` 会读 `prompt_tokens` / `completion_tokens` /
 * `completion_tokens_details.reasoning_tokens`，据此算 `totalTokens` 并交给
 * 上游做成本统计。`reasoning_tokens` 单独给，这样思考内容不会被算进正文。
 */
function buildUsage(promptText, reasoningText, answerText) {
  const prompt = estimateTokens(promptText)
  const reasoning = estimateTokens(reasoningText)
  const answer = estimateTokens(answerText)
  // OpenAI 语义：completion_tokens 已包含 reasoning_tokens
  const completion = reasoning + answer
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(reasoning > 0 ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
    /**
     * 显式声明「没有缓存数据」。
     *
     * 三条通道全都验证过，上游**从不返回**缓存相关字段：
     *   - HTTP 通道（assistant / expert）的 SSE：遍历全部叶子键，
     *     没有任何 token/usage/cache 字段（41 帧、670 帧两种样本都是 0 个）
     *   - 响应头：只有 elb / x-klb / x-region / x-request-id / x-waf
     *   - cowork 的 `c_token_usage`：usage 只有
     *     `input_tokens / output_tokens / total_tokens` 三个键，无 cache
     *   - 13 个候选 usage/billing 端点：全部 404
     *   - 请求前后 credits 余额：完全不变（4085 → 4085）
     *
     * 所以 `cached_tokens` 只能报 0，且必须标 `cache_data_available: false`
     * 说明「0 是『没有数据』，不是『测得 0』」。不报这个字段的好处是不会
     * 让上层误以为命中了 0 缓存。
     *
     * ⚠️ 注意 `prompt_tokens` 是**本地估算**（CJK×0.7 + 其他/3.6），
     * 不是上游真值。cowork 通道能拿到真 token，但那个数字是「累计上下文
     * 尺寸」而非「本次计费量」（一条会话里从 21211 线性涨到 33940，
     * 每轮增量≈上一轮 in+out 的一部分），拿来当 usage 反而更误导。
     */
    prompt_tokens_details: { cached_tokens: 0 },
    cache_data_available: false,
    /** 非标准字段：告诉读的人这些数字是本地估的 */
    lingxi_estimated: true,
  }
}

// ─────────────────────────────────────────────────────────────
// 灵犀上游客户端
// ─────────────────────────────────────────────────────────────

function upstreamHeaders(cred) {
  return {
    'Content-Type': 'application/json',
    'X-Cc-Version': '1',
    'X-Client-Type': 'wps-pc',
    'X-Client-Channel': 'lingxiapp',
    'X-Biz-Type': 'lingxi',
    'X-Client-Product': 'lingxi',
    'X-Client-Language': 'zh-CN',
    'User-Agent': 'Lingxi/1.3.41',
    Cookie: `kso_sid=${cred.kso_sid}; wps_sid=${cred.wps_sid}; uid=${cred.uid}`,
  }
}

function createUpstream(getCredential, logger) {
  async function call(method, path, body) {
    const cred = getCredential()
    if (!cred.ok) throw new Error(cred.message)
    const res = await fetch(LINGXI_BASE + path, {
      method,
      headers: upstreamHeaders(cred),
      body: body ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    if (!res.ok) {
      const hint =
        res.status === 401
          ? '（登录态可能已过期：重新扫码登录，或完全退出灵犀后运行插件目录下的 refresh-lingxi-cred.ps1 再重启 DSH）'
          : ''
      throw new Error(`lingxi ${method} ${path} -> ${res.status}${hint} ${text.slice(0, 160)}`)
    }
    return text ? JSON.parse(text) : {}
  }
  return {
    call,
    async createSession() {
      const r = await call('POST', '/api/aigc/v3/assistant/sessions', {})
      const sid = r?.data?.session_id
      if (!sid) throw new Error('create session 未返回 session_id: ' + JSON.stringify(r).slice(0, 160))
      return sid
    },
    async dropSession(sid) {
      try {
        await call('DELETE', `/api/aigc/v3/assistant/sessions/${encodeURIComponent(sid)}`)
      } catch (e) {
        logger?.warn?.(`dsh-connect-lingxi: 清理远端 session ${sid} 失败: ${e.message}`)
      }
    },
    /**
     * 流式对话：onEvent 收到灵犀原生事件。
     *
     * `opts.thinking` 是**灵犀客户端的真实取值**（从 app.asar 的
     * `PChatFooter` 反查得到，只有三个）：
     *
     * | 值 | 行为 |
     * |---|---|
     * | `enabled` | 先发完整的 `reasoning` 流，再发 `text` |
     * | `auto`    | 服务端自己决定；实测多数情况直接出 text |
     * | `disabled`| 不思考，直接出 text |
     *
     * ⚠️ 早先这里写的是 `'off'` —— 那不是合法值，会被服务端当未知值忽略，
     * 等同于 `auto`。这就是为什么之前一直看不到思考过程。
     */
    async stream(sid, question, opts, onEvent, signal) {
      const cred = getCredential()
      if (!cred.ok) throw new Error(cred.message)
      const res = await fetch(`${LINGXI_BASE}/api/aigc/v3/assistant/sessions/${sid}/completions`, {
        method: 'POST',
        headers: { ...upstreamHeaders(cred), Accept: 'text/event-stream' },
        body: JSON.stringify({ question, thinking: opts?.thinking ?? 'auto' }),
        signal,
      })
      if (!res.ok) {
        const t = await res.text().catch(() => '')
        throw new Error(`lingxi completions -> ${res.status} ${t.slice(0, 160)}`)
      }
      await pumpSse(res, onEvent)
    },
  }
}

/**
 * 逐行解私有 SSE，把 `event:` 名与 `data:` JSON 一起交给回调。
 *
 * 抽成公共函数是因为两条通道的帧格式一样（`event:` + `data:`，还有
 * `:keepalive` 注释行），只有语义不同。
 */
async function pumpSse(res, onEvent) {
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  let eventName = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '')
      buf = buf.slice(idx + 1)
      if (line.startsWith(':')) continue // :keepalive
      if (line.startsWith('event:')) eventName = line.slice(6).trim()
      else if (line.startsWith('data:')) {
        const raw = line.slice(5).trim()
        if (!raw) {
          // `finish` 帧的 data 是空的，照样要通知，否则流末尾没有收尾信号
          onEvent(eventName, null)
          continue
        }
        try {
          onEvent(eventName, JSON.parse(raw))
        } catch {
          /* 非 JSON 帧忽略 */
        }
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────
// loopback shim
// ─────────────────────────────────────────────────────────────

/**
 * 判断「这一轮该不该动手清理」的取消信号。
 *
 * ⚠️ 不能用 `req.on('close')`：Node 16+ 起，IncomingMessage 的 `close`
 * 表示**请求体流读完**就触发，不是「客户端断开」。实测（本机 Node 24.21）：
 * 客户端把 POST body 发完 1ms 后 `req 'close'` 就触发了，而响应才刚要开始写。
 * 于是每个请求都会在上游还没回话时被自己 abort 掉 —— 表现为
 * `model returned a completed response with no content`。
 *
 * 正确判据是 `res` 的 `close`，且只在**响应未正常写完**时才算客户端主动放弃。
 */
function abortOnClientDisconnect(req, res, abort) {
  res.on('close', () => {
    if (!res.writableEnded) abort.abort()
  })
  // 防御：请求体本身读失败（畸形 body / 提前断流）也要收手
  req.on('aborted', () => abort.abort())
}

/**
 * 起一个只监听 127.0.0.1 的 OpenAI 兼容端点。
 *
 * 为什么要 shim：pi-ai 只发 `Authorization: Bearer`，灵犀要 Cookie。
 * shim 收 Bearer（随机 secret，loopback 绑定本身不构成信任边界）、
 * 换 Cookie 打上游，并把私有 SSE 翻成 OpenAI 格式。
 *
 * @returns 同步返回句柄，`ready` 在端口落定后 resolve
 */
function createShim(options) {
  const { upstream, logger, verbose, maxSystemChars, maxHistoryTurns, expert, thinkingMode, toolsEnabled, toolsReadonlyOnly } = options
  /**
   * 通道客户端现取（热切换）：apply() 里传进来的是 getter，每次请求都读当前实例。
   * 兼容旧调用方式（直接传 rpc / httpClient 对象）以便单独测试 shim。
   */
  const getRpc = typeof options.getRpc === 'function' ? options.getRpc : () => options.rpc ?? null
  const getHttpClient = typeof options.getHttpClient === 'function' ? options.getHttpClient : () => options.httpClient ?? null
  /** 标记一次在途请求，返回幂等的 release；停用通道时旧客户端要等在途请求结束才释放 */
  const trackUse = typeof options.trackUse === 'function' ? options.trackUse : () => () => {}
  /** 按当前模型真实输出能力取默认 max_tokens（DSH 没给请求级 max_tokens 时用；见 lib/model-limits.js） */
  const resolveHttpMaxTokens = typeof options.resolveHttpMaxTokens === 'function' ? options.resolveHttpMaxTokens : null
  const resolveRpcMaxTokens = typeof options.resolveRpcMaxTokens === 'function' ? options.resolveRpcMaxTokens : null
  const rpcCatalog = options.rpcCatalog ?? null
  const httpCatalog = options.httpCatalog ?? null
  const httpToolsEnabled = options.httpToolsEnabled !== false
  const secret = randomBytes(32).toString('hex')

  function bearerOk(req) {
    const h = req.headers.authorization
    if (typeof h !== 'string') return false
    const m = /^Bearer\s+(.+)$/i.exec(h.trim())
    if (!m) return false
    const a = Buffer.from(m[1])
    const b = Buffer.from(secret)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  async function handleChat(req, res, body) {
    const messages = Array.isArray(body.messages) ? body.messages : []
    const question = flattenMessages(messages, maxSystemChars, maxHistoryTurns)
    if (!question.trim()) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: 'empty messages' } }))
    }

    const id = 'chatcmpl-' + randomBytes(6).toString('hex')
    const created = Math.floor(Date.now() / 1000)
    const modelName = body.model ?? LINGXI_MODEL_ID
    const wantStream = body.stream === true

    // 思考模式：插件配置是默认值，请求里带了 `reasoning` 语义就跟着变。
    //
    // DSH 只有在模型声明 `reasoning: true` 时才会发这个字段，所以它一旦出现
    // 就说明用户在 UI 上动过思考档位 —— 此时把档位映射成灵犀的三个真实取值。
    const requested = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : ''
    const thinking = requested ? (requested === 'off' || requested === 'none' ? 'disabled' : 'enabled') : thinkingMode

    if (verbose) {
      logger?.info?.(
        `dsh-connect-lingxi: chat model=${modelName} stream=${wantStream} thinking=${thinking} msgs=${messages.length} q=${question.length}ch`,
      )
    }

    const abort = new AbortController()
    abortOnClientDisconnect(req, res, abort)

    let sid
    try {
      sid = await upstream.createSession()
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: String(e.message ?? e) } }))
    }

    if (wantStream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      let sentRole = false
      let finished = false
      // 收尾时要用的累计量：上游不给 token，只能本地估
      let reasoningSoFar = ''
      let answerSoFar = ''
      const emit = (delta, finish = null) => {
        try {
          res.write(
            `data: ${JSON.stringify({
              id,
              object: 'chat.completion.chunk',
              created,
              model: modelName,
              choices: [{ index: 0, delta, finish_reason: finish }],
            })}\n\n`,
          )
        } catch {
          /* socket 已断 */
        }
      }
      /**
       * 单独的 usage 帧（OpenAI 标准形态：`choices` 为空数组）。
       *
       * 为什么不用 `stream_options.include_usage` 那种末帧带 usage 的写法：
       * 两种都是标准，但 pi-ai 的 `parseChunkUsage` 读的是 `chunk.usage`，
       * 无论挂在哪一帧上都能取到；单独一帧的好处是不和 finish_reason 混在
       * 一起，客户端更容易分辨。
       */
      const emitUsage = () => {
        try {
          res.write(
            `data: ${JSON.stringify({
              id,
              object: 'chat.completion.chunk',
              created,
              model: modelName,
              choices: [],
              usage: buildUsage(question, reasoningSoFar, answerSoFar),
            })}\n\n`,
          )
        } catch {
          /* socket 已断 */
        }
      }
      const role = () => {
        if (!sentRole) {
          emit({ role: 'assistant', content: '' })
          sentRole = true
        }
      }
      try {
        await upstream.stream(
          sid,
          question,
          { thinking },
          (_ev, obj) => {
            if (!obj) return
            if (obj.type === 'error') {
              role()
              emit({ content: `\n[灵犀错误] ${obj.msg ?? obj.result ?? 'unknown'}` })
              return
            }
            // 思考流：`thinking: 'enabled'` 时上游发 reasoning / reasoning_start /
            // reasoning_end，载荷是 `{data:{text, reasoning_time}}`。
            // 走 pi-ai 认的 `reasoning_content` 字段，DSH 会渲染成可折叠的思考块。
            if (obj.type === 'reasoning') {
              const t = typeof obj.data?.text === 'string' ? obj.data.text : ''
              if (t) {
                reasoningSoFar += t
                role()
                emit({ reasoning_content: t })
              }
              return
            }
            if (obj.type === 'text' && typeof obj.data === 'string' && obj.data) {
              answerSoFar += obj.data
              role()
              emit({ content: obj.data })
            }
            if (obj.type === 'end' && !finished) {
              finished = true
              role()
              emit({}, 'stop')
            }
          },
          abort.signal,
        )
      } catch (e) {
        if (e.name !== 'AbortError') {
          role()
          emit({ content: `\n[灵犀连接错误] ${String(e.message ?? e)}` })
        }
      }
      if (!finished) {
        role()
        emit({}, 'stop')
      }
      emitUsage()
      try {
        res.write('data: [DONE]\n\n')
        res.end()
      } catch {
        /* socket 已断 */
      }
      await upstream.dropSession(sid)
      return
    }

    let answer = ''
    let reasoning = ''
    let remoteError = null
    try {
      await upstream.stream(
        sid,
        question,
        { thinking },
        (_ev, obj) => {
          if (!obj) return
          if (obj.type === 'error') remoteError = obj.msg ?? obj.result ?? 'unknown'
          if (obj.type === 'reasoning') {
            const t = typeof obj.data?.text === 'string' ? obj.data.text : ''
            if (t) reasoning += t
          }
          if (obj.type === 'text' && typeof obj.data === 'string') answer += obj.data
        },
        abort.signal,
      )
    } catch (e) {
      await upstream.dropSession(sid)
      res.writeHead(502, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: String(e.message ?? e) } }))
    }
    await upstream.dropSession(sid)

    if (remoteError && !answer) {
      res.writeHead(502, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: `lingxi: ${remoteError}` } }))
    }

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        id,
        object: 'chat.completion',
        created,
        model: modelName,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: answer, ...(reasoning ? { reasoning_content: reasoning } : {}) },
            finish_reason: 'stop',
          },
        ],
        usage: buildUsage(question, reasoning, answer),
      }),
    )
  }


  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'OPTIONS') return res.writeHead(204).end()
    if (!bearerOk(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: 'unauthorized' } }))
    }

    // ── RPC 通道（真·专家模型）──
    //
    // 单独开一个路径前缀，而不是和 /v1 共用一个 model 分流：pi-ai 的 baseUrl
    // 是 provider 级的，两个 provider 共用 `/v1` 会让路由分不清该走哪条通道。
    if (url.pathname === `${LINGXI_RPC_PATH_PREFIX}/models` && req.method === 'GET') {
      const list = getRpc() ? (rpcCatalog?.models?.() ?? []) : []
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(
        JSON.stringify({
          object: 'list',
          data: list.map((m) => ({
            id: m.model_name,
            object: 'model',
            created: 0,
            owned_by: 'kingsoft-lingxi-rpc',
          })),
        }),
      )
    }
    if (url.pathname === `${LINGXI_HTTP_PATH_PREFIX}/chat/completions` && req.method === 'POST') {
      let payload = ''
      req.on('data', (c) => (payload += c))
      req.on('end', async () => {
        let body
        try {
          body = JSON.parse(payload)
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          return res.end(JSON.stringify({ error: { message: 'invalid json' } }))
        }
        try {
          const hc = getHttpClient()
          if (hc) {
            const release = trackUse('http', hc)
            try {
              await handleHttpChat(req, res, body, {
                client: hc,
                logger,
                verbose,
                toolsEnabled: httpToolsEnabled,
                isToolAllowed: (n) => (toolsReadonlyOnly ? isReadonlyTool(n) : true),
                defaultMaxTokens: LINGXI_MAX_TOKENS,
                resolveMaxTokens: resolveHttpMaxTokens,
              })
            } finally {
              release()
            }
            return
          }
          // HTTP 通道停用但 RPC 开着：让旧会话（lingxi-http/xxx）无缝转发到 RPC，和 RPC→HTTP 的回退对称
          const rc = getRpc()
          if (rc) {
            if (verbose) {
              logger?.info?.('dsh-connect-lingxi: lingxi-http 已关闭，自动转发到 RPC 通道')
            }
            const release = trackUse('rpc', rc)
            try {
              await handleRpcChat(req, res, body, {
                rpc: rc,
                logger,
                verbose,
                maxSystemChars,
                maxHistoryTurns,
                toolsEnabled,
                toolsReadonlyOnly,
                resolveMaxTokens: resolveRpcMaxTokens,
              })
            } finally {
              release()
            }
            return
          }
          throw new Error('灵犀 HTTP 通道未启用（httpEnabled=false），RPC 通道也未启用')
        } catch (e) {
          logger?.warn?.(`dsh-connect-lingxi[http]: handler 异常 — ${e?.message ?? e}`)
          try {
            if (!res.headersSent) {
              res.writeHead(500, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: { message: String(e?.message ?? e) } }))
            } else {
              res.end()
            }
          } catch {
            /* 已响应 */
          }
        }
      })
      return
    }
    if (url.pathname === `${LINGXI_HTTP_PATH_PREFIX}/models` && req.method === 'GET') {
      // 与 RPC 通道返回同一批灵犀真模型；HTTP 自己的目录（之前误用了未定义的 rpcCatalog）
      const list = httpCatalog?.models?.() ?? []
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(
        JSON.stringify({
          object: 'list',
          data: list.map((m) => ({
            id: m.model_name,
            object: 'model',
            created: 0,
            owned_by: 'kingsoft-lingxi-http',
          })),
        }),
      )
    }
    if (url.pathname === `${LINGXI_RPC_PATH_PREFIX}/chat/completions` && req.method === 'POST') {
      let payload = ''
      req.on('data', (c) => (payload += c))
      req.on('end', async () => {
        let body
        try {
          body = JSON.parse(payload)
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          return res.end(JSON.stringify({ error: { message: 'invalid json' } }))
        }
        try {
          /**
           * RPC 关着但 HTTP 开着 → **转发到 HTTP handler**。
           *
           * ## 为什么必须这样（3.1.2 修的兼容性 bug）
           *
           * `lingxi-rpc` 在 3.1.0 降为默认关闭后就不再注册 provider。但用户
           * **已有会话里保存的模型选择还是 `lingxi-rpc/xxx`** —— DSH 找不到
           * 那个 provider，直接报 `Unknown provider: lingxi-rpc`，会话打不开。
           *
           * 两种修法：
           * - A. 永远注册 `lingxi-rpc`，但模型列表为空 → 用户看到「模型不可用」
           * - B. 永远注册，且请求转发到 HTTP 通道 → 旧会话**无缝继续工作**
           *
           * 选 B：两条通道的模型是同一批（都是灵犀的真模型），转发后行为一致，
           * 而且 HTTP 的原生 tool_calls 比 RPC 的提示词模拟更可靠。
           */
          const rc = getRpc()
          if (!rc) {
            const hc = getHttpClient()
            if (!hc) {
              throw new Error(
                '灵犀通道都未启用：RPC 已关闭（rpcEnabled=false），HTTP 也未启用（httpEnabled=false）。' +
                  '请在插件设置里至少开启一条。',
              )
            }
            if (verbose) {
              logger?.info?.('dsh-connect-lingxi: lingxi-rpc 已关闭，自动转发到 HTTP 通道')
            }
            const release = trackUse('http', hc)
            try {
              await handleHttpChat(req, res, body, {
                client: hc,
                logger,
                verbose,
                toolsEnabled: httpToolsEnabled,
                isToolAllowed: (n) => (toolsReadonlyOnly ? isReadonlyTool(n) : true),
                defaultMaxTokens: LINGXI_MAX_TOKENS,
                resolveMaxTokens: resolveHttpMaxTokens,
              })
            } finally {
              release()
            }
            return
          }
          const release = trackUse('rpc', rc)
          try {
            await handleRpcChat(req, res, body, {
              rpc: rc,
              logger,
              verbose,
              maxSystemChars,
              maxHistoryTurns,
              toolsEnabled,
              toolsReadonlyOnly,
              resolveMaxTokens: resolveRpcMaxTokens,
            })
          } finally {
            release()
          }
        } catch (e) {
          try {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: String(e?.message ?? e) } }))
          } catch {
            /* 已响应 */
          }
        }
      })
      return
    }
    if (url.pathname === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: LINGXI_MODEL_ID, object: 'model', created: 0, owned_by: 'kingsoft-lingxi' }],
        }),
      )
    }
    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      let payload = ''
      req.on('data', (c) => (payload += c))
      req.on('end', async () => {
        let body
        try {
          body = JSON.parse(payload)
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          return res.end(JSON.stringify({ error: { message: 'invalid json' } }))
        }
        // `/v1` 只服务免费通道（固定 model-s）。真模型走 `/v1-rpc`。
        //
        // 这里曾经按 body.model 分流出「专家模式」，但那条通道的 expect_model
        // 实测完全无效（恒定 model-s），已在 1.15.0 删除。现在收到的 model
        // 一律当 lingxi，避免有人用旧模型 id 打进来时拿到意外行为。
        if (body?.model !== undefined && body.model !== LINGXI_MODEL_ID) {
          logger?.warn?.(
            `dsh-connect-lingxi: /v1 收到 model="${body.model}"，该通道固定 model-s；` +
              '想用真模型请走 lingxi-rpc provider',
          )
        }
        try {
          await handleChat(req, res, body)
        } catch (e) {
          try {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: String(e.message ?? e) } }))
          } catch {
            /* 已响应 */
          }
        }
      })
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'not found' } }))
  })

  server.on('error', (e) => logger?.error?.('dsh-connect-lingxi: loopback listener error', e))

  const ready = new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
    server.listen(0, '127.0.0.1')
  }).then(
    () => {
      const port = server.address()?.port
      logger?.info?.(`dsh-connect-lingxi: shim listening on 127.0.0.1:${port}`)
      return port
    },
    (e) => {
      logger?.error?.(`dsh-connect-lingxi: shim 启动失败 — ${e.message}`)
      throw e
    },
  )

  return {
    /**
     * 每次调用都现读 —— 端口在 listen 落定前是未知的，provider 的
     * `getModels()` 必须拿到落定后的值（workbuddy 同款处理）。
     */
    baseUrl() {
      const addr = server.address()
      return addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}/v1` : undefined
    },
    token: () => secret,
    ready,
    dispose: () =>
      new Promise((r) => {
        try {
          server.close(() => r())
        } catch {
          r()
        }
      }),
  }
}

// ─────────────────────────────────────────────────────────────
// 账号状态 / 登录路由（照 workbuddy 的 registerWorkBuddyStatusRoute 形态）
// ─────────────────────────────────────────────────────────────

/** 插件自有的 HTTP 路由前缀 */
const ROUTE_BASE = '/plugins/dsh-plugin-lingxi'

/**
 * 智点贴士的三种显示模式。
 *
 * 顺序有意义：设置卡片的单选框按这个顺序渲染（关 / 常驻 / 仅灵犀）。
 */
const CREDITS_CHIP_MODES = ['off', 'always', 'lingxiOnly']

/** 默认值：只有选中灵犀模型时才显示 */
const CREDITS_CHIP_DEFAULT = 'lingxiOnly'

/**
 * 模型目录刷新的并发锁。
 *
 * `/models` 在目录未同步时会主动 refresh。用户可能连点「重新读取」，
 * 或者多个地方同时请求 /models —— 没有这个变量就会往上打一串重复请求。
 *
 * 存的是进行中的 promise；结算后清空，下一次又能刷。
 */
let refreshInFlight = null

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

/** 只接受本机回环请求：这些路由能读凭据、能触发登录窗口 */
function requireLoopback(req, res) {
  const addr = req.socket.remoteAddress ?? ''
  const ok =
    addr === '127.0.0.1' ||
    addr === '::1' ||
    addr === '::ffff:127.0.0.1' ||
    addr.startsWith('127.')
  if (!ok) {
    json(res, 403, { error: 'only loopback clients may use this route' })
    return false
  }
  return true
}

/**
 * 真·专家通道的 chat 处理（app-server RPC → OpenAI SSE）。
 *
 * 与 `handleChat`（HTTP 免费通道）的区别：
 *   - 模型**真的生效**（`model: {provider, model_name}` 直接透传）
 *   - token 是**真实值**（`token_usage.updated` 事件），不再本地估算
 *   - 有真实积分（`run.end.credit_consumed`）
 *
 * ## 会话策略：**每轮新建 app-server 会话**
 *
 * 为什么不做会话复用：`flattenMessages` 已经把完整历史压平成一段文本塞进
 * `prompt`，app-server 侧不需要自己维护历史。复用会话反而要处理「哪些消息
 * 是新的」这个问题，而 DSH 发来的 messages 数组没有稳定 id。
 *
 * 代价是 app-server 那边会话数会涨，但它自己有过期清理，可接受。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {object} body OpenAI 兼容请求体
 * @param {{rpc: object, logger: object, verbose: boolean, maxSystemChars: number, maxHistoryTurns: number, toolsEnabled: boolean, toolsReadonlyOnly: boolean}} deps
 */
/**
 * 判断这是不是 DSH 的**会话标题生成**请求。
 *
 * ## 不识别它会出什么事（2026-11-26 实测的真实故障）
 *
 * DSH 会周期性发 `session/title-llm-request`，请求体长这样：
 *
 * ```js
 * {
 *   system: "Create a concise title for an AI coding-assistant session…",
 *   messages: [{ role:'user', source:{kind:'dsh-session-title-llm'},
 *                content:[{type:'text', text:'Generate the session title from this JSON array…'}] }],
 *   maxTokens: 64,
 * }
 * ```
 *
 * 插件把它当正常对话处理后，模型同时看到三样东西：
 *
 * 1. 我们的工具提示词（「可用工具…json 代码块…」）
 * 2. 标题指令（「Create a concise title…」）
 * 3. 压平后的完整对话历史
 *
 * 于是它**把两个任务混着做**，实测输出：
 *
 * ```
 * 用户问今天天气怎么样。地点是天津。我应该搜索当前天气。
 * 不过The session is about controlling browser via plugins/skills, bilibili.
 * Current title "中午好呀 ☀️" is a greeting…Need a concise title in Chinese, ~10
 * ```
 *
 * 而且生成的标题本身也被污染：
 *
 * ```
 * "浏览器插件操控B站页面我是**灵犀**，由金山办公团队开发的"
 * "我查一下天津今天的天气。浏览器插件操控B站页面"
 * ```
 *
 * 会话 `session-575a7dfb` 里 41 条 assistant 消息有 7 条是这个症状。
 *
 * ## 判据
 *
 * 优先看 `source.kind`（结构化、最可靠），退回看 system 文本特征。
 *
 * @param {object} body OpenAI 兼容请求体
 */
function looksLikeTitleRequest(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const m of messages) {
    const kind = m?.source?.kind
    if (typeof kind === 'string' && kind.includes('session-title')) return true
  }
  // 退回文本判据：system 里那句特征非常独特
  for (const m of messages) {
    if (m?.role !== 'system') continue
    const c = m.content
    const t = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('') : ''
    if (/Create a concise title for an AI coding-assistant session/i.test(t)) return true
  }
  // 某些宿主把 system 放在 body.system
  if (typeof body?.system === 'string' && /Create a concise title for an AI coding-assistant session/i.test(body.system)) {
    return true
  }
  return false
}

/**
 * 标题请求的**纯净**处理：原样透传，不加工具提示词、不压平历史。
 *
 * 标题任务的输入已经是自洽的（system 说清要什么，user 给出待命名的消息），
 * 任何额外注入都是干扰。输出也只需要一行短文本。
 *
 * @returns {string} 直接拿去当 `question` 的文本
 */
function buildTitleQuestion(body) {
  const parts = []
  // system 优先取 messages 里的，退回 body.system
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    if (m?.role !== 'system') continue
    const c = m.content
    const t = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('') : ''
    if (t.trim()) parts.push(t.trim())
  }
  if (parts.length === 0 && typeof body?.system === 'string' && body.system.trim()) {
    parts.push(body.system.trim())
  }
  // 用户消息（就是「Generate the session title from this JSON array…」）
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    if (m?.role !== 'user') continue
    const c = m.content
    const t = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('') : ''
    if (t.trim()) parts.push(t.trim())
  }
  return parts.join('\n\n')
}

async function handleRpcChat(req, res, body, deps) {
  const { rpc, logger, verbose, maxSystemChars, maxHistoryTurns } = deps

  const messages = Array.isArray(body.messages) ? body.messages : []
  const wantStream = body.stream !== false
  const id = 'chatcmpl-rpc-' + randomBytes(8).toString('hex')
  const created = Math.floor(Date.now() / 1000)

  // ── 模型解析 ──
  //
  // 请求里的 model 是模型 id（就是 model_name 本身）。provider 固定 lingxi，
  // 因为 model/list 返回的 14 个模型 provider 全是 lingxi。
  const modelId = typeof body.model === 'string' && body.model ? body.model : ''
  if (!modelId) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ error: { message: 'model 不能为空' } }))
  }
  let known = null
  try {
    const models = await rpc.listModels()
    known = models.find((m) => m.model_name === modelId) ?? null
  } catch (e) {
    logger?.warn?.(`dsh-connect-lingxi: 拉取模型目录失败，按传入名尝试 — ${e?.message ?? e}`)
  }
  const modelRef = { provider: known?.provider ?? 'lingxi', model_name: modelId }

  // ── 思考档位 ──
  //
  // DSH 会发 reasoning_effort。灵犀只认 low/high/max 三档（部分模型没有档位）。
  const efforts = Array.isArray(known?.reasoning_efforts) ? known.reasoning_efforts : []
  let effort = null
  const rawEffort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : ''
  if (rawEffort && rawEffort !== 'off') {
    if (efforts.length === 0) {
      // 模型没声明档位：不传，让服务端用默认
      effort = null
    } else if (efforts.includes(rawEffort)) {
      effort = rawEffort
    } else {
      // 档位不在白名单：退到中间档，不传非法值
      effort = efforts.includes('high') ? 'high' : efforts[0]
    }
  }

  // ── 单次输出上限（真实模型能力）──
  //
  // 优先级同 HTTP 通道（共用 lib/model-limits.js 的 pickRequestMaxTokens）：
  //   1) DSH 显式给的 body.max_tokens / max_completion_tokens（如标题生成的 64）—— 尊重；
  //   2) 当前模型在 RPC 目录里的真实输出能力（resolveMaxTokens(modelId) → max_new_tokens 与窗口算出）；
  //   3) 都没有 → 不传 max_tokens，交给 app-server 自己的默认。
  const pickedMax = pickRequestMaxTokens({ body, modelId, resolveMaxTokens: deps.resolveMaxTokens })
  const maxTokens = pickedMax.value
  if (verbose) {
    logger?.info?.(
      `dsh-connect-lingxi[rpc]: model=${modelId} maxTokens=${maxTokens ?? '(app-server 默认)'}(${pickedMax.source})`,
    )
  }

  /**
   * ── 会话标题生成：纯净通道 ──
   *
   * 这类请求必须**跳过**工具提示词与历史压平，原样透传。
   * 混进去会被模型当成第二个任务，输出会同时包含「回答」和「标题」两半
   *（实测症状见 `looksLikeTitleRequest` 的注释）。
   *
   * `maxTokens: 64` 也照传 —— 标题只要一行，给多了模型会开始解释。
   */
  const isTitleRequest = looksLikeTitleRequest(body)

  // ── 工具 ──
  //
  // 标题请求一律不带工具：它只需要输出一行文本。
  const rawTools = isTitleRequest ? [] : Array.isArray(body.tools) ? body.tools : []
  let effectiveTools = []
  if (deps.toolsEnabled && rawTools.length > 0) {
    effectiveTools = deps.toolsReadonlyOnly
      ? rawTools.filter((t) => isReadonlyTool(t?.function?.name))
      : rawTools
  }
  const executedCalls = isTitleRequest ? [] : collectExecutedCalls(messages, maxHistoryTurns)
  const toolPrompt = buildToolPrompt(effectiveTools, executedCalls)
  const hasTools = toolPrompt.length > 0

  // ── 压平对话 ──
  //
  // 标题请求用纯净拼装：system 原文 + user 原文，不加任何前后缀。
  const question = isTitleRequest
    ? buildTitleQuestion(body)
    : (() => {
        const flat = flattenMessages(messages, maxSystemChars, maxHistoryTurns)
        return hasTools ? toolPrompt + '\n\n' + flat : flat
      })()
  if (!question.trim()) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ error: { message: 'empty messages' } }))
  }

  const toolParser = hasTools ? createToolCallParser() : null
  let pendingToolCall = null
  let toolTruncated = false
  let heldText = ''
  let answer = ''
  let reasoning = ''
  let realUsage = null
  let creditConsumed = null
  let finishReason = null
  let clientGone = false

  res.on('close', () => {
    if (!res.writableEnded) clientGone = true
  })

  function emit(delta, finish = null) {
    try {
      res.write(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created,
          model: modelId,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      )
    } catch {
      /* socket 已断 */
    }
  }

  function emitUsage() {
    // 有真实 token 就用真实值；没有才退回估算（并标注）
    const usage = realUsage
      ? {
          prompt_tokens: realUsage.input_tokens ?? 0,
          completion_tokens: realUsage.output_tokens ?? 0,
          total_tokens: realUsage.total_tokens ?? 0,
          ...(creditConsumed !== null ? { lingxi_credit_consumed: creditConsumed } : {}),
        }
      : {
          ...buildUsage(question, reasoning, answer),
          ...(creditConsumed !== null ? { lingxi_credit_consumed: creditConsumed } : {}),
        }
    try {
      res.write(
        `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: modelId, choices: [], usage })}\n\n`,
      )
    } catch {
      /* socket 已断 */
    }
  }

  if (wantStream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    emit({ role: 'assistant', content: '' })
  }

  let sid = null
  const abort = new AbortController()

  try {
    sid = await rpc.openSession()

    for await (const ev of rpc.run(sid, {
      text: question,
      model: modelRef,
      effort,
      ...(maxTokens !== null && maxTokens !== undefined ? { maxTokens } : {}),
      signal: abort.signal,
    })) {
      if (clientGone) {
        abort.abort()
        break
      }
      if (ev.type === 'usage') {
        realUsage = ev.usage
        continue
      }
      if (ev.type === 'end') {
        creditConsumed = ev.creditConsumed
        // 回填给 adapter 那层的 capture（RPC 的 run.end 自带 credit_consumed）
        recordCredit(creditRequestIdOf(req), creditConsumed ?? null)
        continue
      }
      if (ev.type === 'reasoning') {
        reasoning += ev.text
        if (wantStream && !toolTruncated) emit({ reasoning_content: ev.text })
        continue
      }
      if (ev.type === 'text') {
        if (toolTruncated) continue
        // 工具解析：逐增量喂入，闭合瞬间拿到调用
        if (toolParser) {
          const hit = toolParser.push(ev.text)
          if (hit && hit.length > 0) {
            pendingToolCall = hit
            /**
             * ⚠️ 补全被切断的铺垫文字（2026-11-26 修）。
             *
             * ## 症状
             *
             * 模型实际输出是完整一句 + json 块：
             *
             * ```
             * 我来读取这个文件。\n\n```json\n{"tool":"read_file",…}\n```
             * ```
             *
             * 但它**分两批到达**：先 `"我来"`，再 `"读取这个文件。\n\n```json…"`。
             * 第一批已经 `emit` 给用户了，第二批被识别为工具调用后整批丢弃 ——
             * 于是用户只看到半句 `"我来"` / `"我先"`。
             *
             * qoder / workbuddy 不会这样，因为它们用**原生 function calling**：
             * 正文走 `delta.content`，工具调用走 `delta.tool_calls`，两者天然分离，
             * 正文永远完整。灵犀只能靠解析器从正文里切，必然有切断点。
             *
             * ## 修法
             *
             * 解析器保留了 `preambleText`（代码块之前的全部正文）。判定为工具调用
             * 后，把「已发出的部分」与「完整 preamble」做差，把缺的尾巴补发出去。
             *
             * 结果是用户看到完整的一句 `"我来读取这个文件。"`，然后工具卡片出现 ——
             * 与 qoder/workbuddy 的观感一致。
             */
            const fullPreamble = (toolParser.preambleText ?? '').trim()
            const sentSoFar = answer.trim()
            if (fullPreamble.length > sentSoFar.length && fullPreamble.startsWith(sentSoFar)) {
              // 已发出的内容是 preamble 的前缀 → 补发剩余部分
              const missing = fullPreamble.slice(sentSoFar.length)
              if (missing) {
                answer += missing
                if (wantStream) emit({ content: missing })
              }
            } else if (fullPreamble.length > 0 && sentSoFar.length === 0) {
              // 一个字符都没发过（前缀完全被扣住）→ 整段补发
              answer += fullPreamble
              if (wantStream) emit({ content: fullPreamble })
            }
            // 其余情况（已发内容不是 preamble 前缀、或已发更多）不动：
            // 说明模型在代码块前后都写了正文，补发只会重复。
            toolTruncated = true
            heldText = ''
            if (verbose) {
              logger?.info?.(
                `dsh-connect-lingxi[rpc]: 检测到 ${hit.length} 个工具调用 ` +
                  hit.map((c) => `${c.name}(${JSON.stringify(c.args).slice(0, 80)})`).join(', '),
              )
            }
            continue
          }
          if (toolParser.pendingLooksLikeToolCall()) {
            heldText += ev.text
            continue
          }
          if (heldText) {
            answer += heldText
            if (wantStream) emit({ content: heldText })
            heldText = ''
          }
        }
        answer += ev.text
        if (wantStream) emit({ content: ev.text })
        continue
      }
    }
  } catch (e) {
    const msg = String(e?.message ?? e)
    logger?.warn?.(`dsh-connect-lingxi[rpc]: 本轮失败 — ${msg}`)
    if (wantStream && !res.writableEnded) {
      emit({ content: `\n\n[灵犀 RPC 错误] ${msg}` })
    }
    // 出错也要收尾，否则 DSH 侧会一直等
    if (!pendingToolCall) {
      finishReason = 'error'
    }
  } finally {
    /**
     * 每轮用完就删会话。
     *
     * ## 为什么必须删
     *
     * 每次 `session/start` 都会在 app-server 侧落一个 session 目录
     *（`app-server-data/state/accounts/<uid>/sessions/<sid>/`）。不删就会无限
     * 堆积 —— 实测跑几十轮测试后积了 **95 个目录**，几十 MB。
     *
     * ## 删了会影响客户端吗
     *
     * 不会。实测（2026-11-26）：用 `cowork_timer_client` 建会话跑完再删，
     * `session/list` 从头到尾都是 30 个，没有任何变化。这些类型本来就不进
     * 客户端的历史列表。
     *
     * 清理失败只记日志（`dropSession` 内部处理），不干扰本轮结果。
     */
    if (sid) await rpc.dropSession(sid)
  }

  // 流结束：补发暂扣的正文
  if (!toolTruncated && heldText) {
    answer += heldText
    if (wantStream) emit({ content: heldText })
    heldText = ''
  }

  // 兜底解析：正文里可能藏着工具调用（模型偶尔写在最后一个增量里）
  if (hasTools && !pendingToolCall && !toolTruncated && answer.trim()) {
    const salvage = createToolCallParser()
    const salvaged = salvage.push(answer)
    if (salvaged && salvaged.length > 0) {
      const valid = salvaged.filter((c) => effectiveTools.some((t) => t?.function?.name === c.name))
      if (valid.length > 0) {
        pendingToolCall = valid.slice(0, 4)
        toolTruncated = true
        if (verbose) {
          logger?.info?.(`dsh-connect-lingxi[rpc]: 兜底解析到 ${valid.length} 个工具调用`)
        }
      }
    }
  }

  // ── 工具调用：一次性发完整帧 ──
  if (pendingToolCall) {
    const calls = pendingToolCall.map((c) => ({
      id: 'call_' + randomBytes(12).toString('hex'),
      name: c.name,
      args: c.args,
    }))
    if (wantStream) {
      emit({ tool_calls: toToolCallsDelta(calls) }, 'tool_calls')
      emitUsage()
      try {
        res.write('data: [DONE]\n\n')
        res.end()
      } catch {
        /* socket 已断 */
      }
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          id,
          object: 'chat.completion',
          created,
          model: modelId,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: calls.map((c) => ({
                  id: c.id,
                  type: 'function',
                  function: { name: c.name, arguments: JSON.stringify(c.args) },
                })),
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: realUsage
            ? {
                prompt_tokens: realUsage.input_tokens ?? 0,
                completion_tokens: realUsage.output_tokens ?? 0,
                total_tokens: realUsage.total_tokens ?? 0,
              }
            : buildUsage(question, reasoning, answer),
        }),
      )
    }
    return
  }

  // ── 正常收尾 ──
  const finalReason = finishReason ?? 'stop'
  if (wantStream) {
    emit({}, finalReason)
    emitUsage()
    try {
      res.write('data: [DONE]\n\n')
      res.end()
    } catch {
      /* socket 已断 */
    }
    return
  }

  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(
    JSON.stringify({
      id,
      object: 'chat.completion',
      created,
      model: modelId,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: answer,
            ...(reasoning ? { reasoning_content: reasoning } : {}),
          },
          finish_reason: finalReason,
        },
      ],
      usage: realUsage
        ? {
            prompt_tokens: realUsage.input_tokens ?? 0,
            completion_tokens: realUsage.output_tokens ?? 0,
            total_tokens: realUsage.total_tokens ?? 0,
            ...(creditConsumed !== null ? { lingxi_credit_consumed: creditConsumed } : {}),
          }
        : { ...buildUsage(question, reasoning, answer), ...(creditConsumed !== null ? { lingxi_credit_consumed: creditConsumed } : {}) },
    }),
  )
}

/**
 * 挂载账号路由。
 *
 * ⚠️ 入参 `webCtx` 必须是**已经注入过 `webServer` 的上下文**
 * （`ctx.inject(['webServer'], (webCtx) => …)` 的回调参数），不能是外层 ctx。
 *
 * 为什么不能直接在 `apply` 里读 `ctx.webServer`：Cordis 的服务访问是
 * 按依赖声明闸门控制的 —— 未在 `inject` 里声明的服务，读属性会直接抛
 * `cannot get property "webServer" without inject`。而把 `webServer` 放进
 * 顶层 `inject` 又太重：headless profile 没有 webServer，整个插件会因此
 * 加载失败（连 provider 都注册不上）。
 *
 * `ctx.inject([...], cb)` 是正确折中：服务可用时回调执行，不可用时静默跳过，
 * 两者都不影响 agent 侧。
 */
function registerAccountRoutes(webCtx, deps) {
  const register = webCtx.webServer?.register
  if (typeof register !== 'function') {
    deps.logger?.info?.('dsh-connect-lingxi: 宿主没有 webServer，跳过账号路由')
    return
  }

  const disposers = []
  const route = (entry) => disposers.push(register.call(webCtx.webServer, entry))

  /**
   * 注册一条 HTTP 路由。
   *
   * `spec.method` 接受字符串或**字符串数组**：路由表按 path 索引，同一 path
   * 注册两次会互相覆盖（实测后果是后注册的把前面的顶掉，前一个 method 永远
   * 405）。需要在一个 path 上响应多个 method 时，用数组一次注册完。
   */
  function handler(spec) {
    const methods = Array.isArray(spec.method) ? spec.method : [spec.method]
    route({
      kind: 'exact',
      path: spec.path,
      handler: async (req, res) => {
        if (!methods.includes(req.method)) {
          return json(res, 405, { error: 'method not allowed', allow: methods })
        }
        if (!requireLoopback(req, res)) return
        try {
          await spec.run(req, res)
        } catch (e) {
          json(res, 500, { error: String(e?.message ?? e) })
        }
      },
    })
  }

  /**
   * 读 POST body 为 JSON。
   *
   * 为什么要限长：这条路由能触发最多 30 秒的上游请求，一个不设上限的
   * 读取循环就等于把内存交给调用方。8KB 对 `{taskKey, date}` 这种载荷
   * 绰绰有余。
   */
  function readJsonBody(req, limit = 8192) {
    return new Promise((resolve, reject) => {
      let raw = ''
      let bytes = 0
      req.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes > limit) {
          reject(new Error('body too large'))
          req.destroy()
          return
        }
        raw += chunk
      })
      req.on('end', () => {
        if (!raw.trim()) return resolve({})
        try {
          resolve(JSON.parse(raw))
        } catch (e) {
          reject(e)
        }
      })
      req.on('error', reject)
    })
  }


  // 读状态
  handler({
    path: `${ROUTE_BASE}/status`,
    method: 'GET',
    async run(_req, res) {
      const c = deps.getCredential()

      /**
       * 桌面客户端检测。
       *
       * ## 为什么要单独暴露
       *
       * 专家模式（`lingxi-rpc`，14 个真模型）**必须**有本机 `lingxi.exe` ——
       * 它是客户端的 app-server，不是公开 API。实测拿 cookie 直连
       * `/api/public/v1/agent-runtime/chat/completions`，10 种参数组合全部
       * `400 InvalidArgument`：那套协议只认客户端自己生成的会话上下文。
       *
       * 所以「没装客户端」的用户会看到模型列表里只剩免费通道，容易以为插件坏了。
       * 这里把「有没有客户端」明确报出来，界面据此给出安装引导。
       *
       * 注意「装了」不等于「能用」：exe 在但握手失败（版本漂移、登录态过期）
       * 也是一种状态，所以额外带 `rpcUp`（通道是否真的起来了）。
       */
      let desktop = {
        installed: false,
        exePath: null,
        rpcEnabled: deps.rpcEnabled !== false,
        rpcUp: false,
        attempted: false,
        serverVersion: null,
        lastError: null,
      }
      try {
        const info = deps.getRpcDiagnostics?.()
        if (info) {
          desktop = {
            installed: info.exeExists === true,
            exePath: info.exePath ?? null,
            rpcEnabled: info.rpcEnabled !== false,
            rpcUp: info.ready === true,
            // 有没有真的尝试过握手：false = 还在检测中，不该报「起不来」
            attempted: info.attempted === true,
            serverVersion: info.serverInfo?.version ?? null,
            lastError: info.lastError ?? null,
          }
        }
      } catch {
        /* 诊断失败不该影响状态接口 */
      }

      /**
       * 账号总数（多账号）。
       *
       * 卡片顶部可以显示「已登录（2 个账号）」—— 单账号时没必要强调，
       * 多账号时这个数字是「我还有别的号」的最直接提示。
       *
       * 读失败按 0 处理：它是展示用的附加信息，不该让 /status 整个挂掉。
       */
      let accountCount = 0
      try {
        accountCount = describeAccounts(deps.credPath ?? defaultCredentialFile()).accounts.length
      } catch {
        accountCount = 0
      }

      json(res, 200, {
        provider: LINGXI_PROVIDER,
        displayName: LINGXI_DISPLAY_NAME,
        signedIn: c.ok === true,
        uid: c.ok ? c.uid : undefined,
        nickname: c.ok ? c.nickname : undefined,
        capturedAt: c.ok ? c.capturedAt : undefined,
        source: c.ok ? c.source : undefined,
        message: c.ok ? undefined : c.message,
        // 多账号：本机一共存了几个账号
        accountCount,
        // 当前账号的 id（和 uid 通常相同，但语义上更明确）
        activeAccountId: c.ok ? c.accountId : undefined,
        desktop,
      })
    },
  })

  /**
   * 通道开关：读（GET）/ 改（POST）。
   *
   * ## 为什么需要这条路由
   *
   * 3.1.0 起 `lingxi-rpc` 降为备用通道、默认关闭。但**设置卡片里没有任何
   * 地方能看到或改这个开关** —— 用户只能在 `cordis.patch.yml` 里改，然后
   * 重启 DSH，而那个文件根本不面向用户。
   *
   * 结果就是「我有两条通道，但不知道启用了哪条」。
   *
   * ## 写在插件自己的设置文件里 + 保存即热生效
   *
   * 不写 Loader config（那是启动时快照）。走 `writeChannelSettings` 原子写
   * `~/.dsh/dsh-connect-lingxi.settings.json`：先落盘，再调用 `deps.applyChannelPatch(patch)`
   * 立刻更新 `cfgRef.current`、创建/释放客户端并广播模型目录变化 —— **无需重启 DSH**；
   * 文件同时保证下次启动 `withStoredSettings` 读回的是同一个值。
   * 只有极端情况下运行时切换抛错（响应 restartRequired:true）才需要靠重启兜底。
   */
  handler({
    path: `${ROUTE_BASE}/channels`,
    method: ['GET', 'POST'],
    async run(req, res) {
      try {
        if (req.method === 'POST') {
          const body = await readJsonBody(req)
          const patch = {}
          if (typeof body?.httpEnabled === 'boolean') patch.httpEnabled = body.httpEnabled
          if (typeof body?.rpcEnabled === 'boolean') patch.rpcEnabled = body.rpcEnabled
          if (Object.keys(patch).length === 0) {
            return json(res, 400, { ok: false, error: '需要 httpEnabled 或 rpcEnabled 布尔值' })
          }
          // 至少留一条：两条都关插件就没用了
          const cur = deps.getChannelState?.() ?? {}
          const nextHttp = patch.httpEnabled ?? cur.httpEnabled
          const nextRpc = patch.rpcEnabled ?? cur.rpcEnabled
          if (!nextHttp && !nextRpc) {
            return json(res, 400, {
              ok: false,
              error: '至少要保留一条通道 —— 两条都关的话插件就没有任何模型可用了',
            })
          }
          // 先原子落盘（失败会抛、不改内存），再立刻热应用；两者一致，下次重启读文件仍是这个值
          writeChannelSettings(patch)
          let applied = null
          try {
            applied = deps.applyChannelPatch?.(patch) ?? null
          } catch (e) {
            const msg = String(e?.message ?? e)
            deps.logger?.warn?.(`dsh-connect-lingxi: 通道开关热应用失败 — ${msg}（设置已保存，重启 DSH 后生效）`)
            return json(res, 500, {
              ok: false,
              saved: patch,
              restartRequired: true,
              error: `通道开关已保存，但运行时切换失败：${msg}（重启 DSH 后生效）`,
            })
          }
          deps.logger?.info?.(
            `dsh-connect-lingxi: 通道开关已保存并热应用 http=${nextHttp} rpc=${nextRpc}`,
          )
          return json(res, 200, { ok: true, saved: patch, restartRequired: applied === null, applied })
        }

        // GET
        const state = deps.getChannelState?.() ?? {}
        json(res, 200, { ok: true, ...state })
      } catch (e) {
        json(res, 500, { ok: false, error: String(e?.message ?? e) })
      }
    },
  })

  // 验证凭据是否真的能用（打一次 credits/balance）
  handler({
    path: `${ROUTE_BASE}/verify`,
    method: 'POST',
    async run(_req, res) {
      const r = await deps.verify()
      json(res, 200, r)
    },
  })

  // 触发扫码登录
  handler({
    path: `${ROUTE_BASE}/login`,
    method: 'POST',
    async run(_req, res) {
      deps.logger?.info?.('dsh-connect-lingxi: 开始扫码登录')
      try {
        const cred = await loginViaBrowser({ logger: deps.logger })
        saveCredential(deps.credPath, cred)
        deps.forceReload()
        deps.logger?.info?.(`dsh-connect-lingxi: 登录成功 uid=${cred.uid}`)
        json(res, 200, {
          ok: true,
          uid: cred.uid,
          nickname: cred.nickname,
        })
      } catch (e) {
        deps.logger?.warn?.(`dsh-connect-lingxi: 登录失败 — ${e.message}`)
        json(res, 400, { ok: false, error: String(e?.message ?? e) })
      }
    },
  })

  /**
   * 登出（只清本地凭据，不动灵犀自己的登录态）。
   *
   * ## 多账号语义（2026-12-12 修）
   *
   * 原来这里是 `rmSync(credPath)` —— **把整个凭据文件删掉**。
   * 单账号时没问题；多账号时是数据丢失：用户挂了主号和小号，
   * 点一下「清除凭据」，两个号全没了，得重新扫码。
   *
   * 现在改成**只移除当前账号**：
   * - 还有别的号 → 从账号列表里摘掉当前这个，active 顺延
   * - 只剩这一个 → 文件被删，回到「未登录」（和以前行为一致）
   *
   * 想一次清空所有账号：逐个移除，或者直接删 `~/.dsh/lingxi-cred.json`。
   */
  handler({
    path: `${ROUTE_BASE}/logout`,
    method: 'POST',
    async run(req, res) {
      try {
        const path = deps.credPath ?? defaultCredentialFile()
        const cur = deps.getCredential?.()
        const curId = cur?.ok ? cur.accountId : null

        /**
         * 支持 `?all=1` 一次性清空（给「我真的想全部退掉」的场景留出口）。
         * 默认只清当前账号 —— 那是多账号下更符合直觉的行为。
         */
        const wipeAll = new URL(req.url, 'http://127.0.0.1').searchParams.get('all') === '1'

        let result
        if (wipeAll || !curId) {
          // 没有当前账号可识别 → 退回删文件
          try {
            rmSync(path, { force: true })
          } catch {
            /* 已不存在 */
          }
          result = { ok: true, removed: curId ?? null, total: 0, wipedAll: true }
        } else {
          const r = removeAccount(path, curId)
          result = {
            ok: true,
            removed: curId,
            total: r.total ?? 0,
            activeId: r.activeId ?? null,
            wipedAll: false,
          }
        }

        deps.invalidateCredentialCache?.()
        deps.logger?.info?.(
          result.wipedAll
            ? 'dsh-connect-lingxi: 已清空全部凭据'
            : `dsh-connect-lingxi: 已移除当前账号 uid=${result.removed}（剩 ${result.total} 个）`,
        )
        json(res, 200, result)
      } catch (e) {
        json(res, 500, { ok: false, error: String(e?.message ?? e) })
      }
    },
  })


  /**
   * ## 账号导入 / 导出
   *
   * 照 dsh-connect-workbuddy 的做法做的三段式接口：
   *
   * ```
   * POST /transfer?action=export    导出当前凭据
   * POST /transfer?action=preview   校验要导入的内容（不落盘）
   * POST /transfer?action=import    真正写入
   * ```
   *
   * ### 为什么需要这个
   *
   * 原来的登录只有一条路：找到本机的 Edge/Chrome，用 CDP 打开灵犀网页，
   * 读 Cookie。这条路径**只在 Windows 上成立**（`BROWSER_CANDIDATES` 全是
   * `%ProgramFiles%\...` 的 Windows 路径）。
   *
   * 在 DSH Go（手机上的 Ubuntu/PRoot 环境）或任何 Linux 机器上，
   * `findBrowser()` 必然返回 null，登录直接失败。
   *
   * 有了导入导出，就可以：
   *
   * 1. 在 Windows 上登录，导出
   * 2. 把导出的 JSON 拿到手机上，导入
   *
   * ### 文件格式
   *
   * 和 workbuddy 一致：**JSON 数组**，每项一条凭据记录。也接受
   * `{"accounts": [...]}` / `{"data": [...]}` / `{"records": [...]}` 三种包装。
   *
   * 灵犀的凭据只有三个字段，所以记录长这样：
   *
   * ```json
   * {
   *   "uid": "219197910",
   *   "kso_sid": "...",
   *   "wps_sid": "...",
   *   "nickname": "MZHZ",
   *   "captured_at": "2026-12-08T..."
   * }
   * ```
   *
   * ### preview 为什么不返回明文
   *
   * 预览只回脱敏字段（`hasKsoSid` / `hasWpsSid` 布尔量 + uid + nickname），
   * 不回明文。这样用户可以在把凭据贴进聊天窗口之前，先确认「文件里有几条、
   * 是哪几个账号」，而不会意外把 Cookie 打出来。
   *
   * ### 为什么导入要二次确认
   *
   * 导入会覆盖现有凭据。如果用户贴错文件（比如贴了别人的、或者贴了 workbuddy
   * 的导出文件），直接覆盖会让他莫名其妙掉登录。所以拆成 preview + import
   * 两步，中间由前端确认。
   */
  handler({
    path: `${ROUTE_BASE}/transfer`,
    method: 'POST',
    async run(req, res) {
      const url = new URL(req.url, 'http://127.0.0.1')
      const action = url.searchParams.get('action')
      if (!['export', 'preview', 'import'].includes(action)) {
        return json(res, 400, { ok: false, error: 'action 必须是 export / preview / import' })
      }

      let body = {}
      try {
        body = await readJsonBody(req)
      } catch {
        body = {}
      }

      // ── 导出 ──
      if (action === 'export') {
        /**
         * 导出账号凭据。
         *
         * ## 默认导出全部，可只导当前
         *
         * `POST /transfer?action=export`              导出所有账号
         * `POST /transfer?action=export&only=current`  只导当前账号
         *
         * 默认全部 —— 换设备时一次带走最省事。
         *
         * 为什么还要 `only=current`：把凭据给别人的时候（比如帮朋友配一下、
         * 或者只把某个小号挪到另一台机器），不该把主号的 cookie 一起打包出去。
         * 一个「只给我现在这个」的开关能避免这种误操作。
         *
         * 来源：PR #1（Simon404Error）。
         *
         * ## ⚠️ 导出的内容含明文 cookie
         *
         * 等同于账号密码。这是刻意的：迁移必须带凭据。
         * 界面上有明确的风险提示，preview 接口则不含明文。
         */
        const r = readCredentialStore(deps.credPath ?? defaultCredentialFile())
        if (r.store.accounts.length === 0) {
          return json(res, 409, { ok: false, error: '尚未登录，没有可导出的凭据' })
        }

        const onlyCurrent = new URL(req.url, 'http://127.0.0.1').searchParams.get('only') === 'current'
        const picked = onlyCurrent
          ? r.store.accounts.filter((a) => a.id === r.store.activeId)
          : r.store.accounts

        if (picked.length === 0) {
          return json(res, 409, { ok: false, error: '没有可导出的账号（当前账号不存在）' })
        }

        const records = picked.map((a) => ({
          uid: a.uid,
          kso_sid: a.kso_sid,
          wps_sid: a.wps_sid,
          // 备注一起导出 —— 换设备后用户还能认出哪个号是哪个
          ...(a.nickname ? { nickname: a.nickname } : {}),
          ...(a.note ? { note: a.note } : {}),
          ...(a.captured_at ? { captured_at: a.captured_at } : {}),
        }))

        return json(res, 200, {
          ok: true,
          accounts: records,
          // 哪个是当前账号，导入方能据此恢复选中状态（当前实现不强制）
          activeId: r.store.activeId,
          only: onlyCurrent ? 'current' : 'all',
          total: records.length,
        })
      }

      // ── preview / import 共用解析 ──
      const text = typeof body.text === 'string' ? body.text : ''
      if (text.trim() === '') {
        return json(res, 400, { ok: false, error: 'text 不能为空：请把导出的 JSON 内容贴进来' })
      }

      let parsed
      try {
        parsed = JSON.parse(text)
      } catch (e) {
        return json(res, 400, { ok: false, error: `不是合法的 JSON：${e.message}` })
      }

      const records = recordsOfTransfer(parsed)
      if (records === undefined) {
        return json(res, 400, {
          ok: false,
          error:
            '文件必须是账号记录组成的 JSON 数组，或 {"accounts": [...]} / {"data": [...]} / {"records": [...]}',
        })
      }

      // 逐条校验
      const checked = []
      for (let i = 0; i < records.length; i++) {
        const item = records[i]
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
          return json(res, 400, { ok: false, error: `第 ${i + 1} 条不是对象` })
        }
        const uid = typeof item.uid === 'string' ? item.uid.trim() : String(item.uid ?? '').trim()
        const kso = typeof item.kso_sid === 'string' ? item.kso_sid.trim() : ''
        const wps = typeof item.wps_sid === 'string' ? item.wps_sid.trim() : ''
        checked.push({
          index: i,
          uid,
          nickname: typeof item.nickname === 'string' ? item.nickname : undefined,
          hasKsoSid: kso.length > 0,
          hasWpsSid: wps.length > 0,
          // 明文只在 import 时用，不往 preview 的结果里放
          _kso: kso,
          _wps: wps,
        })
      }

      const usable = checked.filter((r) => r.uid && r.hasKsoSid && r.hasWpsSid)

      // ── 预览 ──
      if (action === 'preview') {
        return json(res, 200, {
          ok: true,
          total: checked.length,
          usable: usable.length,
          accounts: checked.map((r) => ({
            index: r.index,
            uid: r.uid || '(缺失)',
            nickname: r.nickname,
            hasKsoSid: r.hasKsoSid,
            hasWpsSid: r.hasWpsSid,
            complete: Boolean(r.uid && r.hasKsoSid && r.hasWpsSid),
          })),
        })
      }

      // ── 导入 ──
      if (usable.length === 0) {
        return json(res, 400, {
          ok: false,
          error: '没有一条记录同时具备 uid / kso_sid / wps_sid，无法导入',
        })
      }
      /**
       * 导入**全部**可用记录（多账号）。
       *
       * ## 改了什么
       *
       * 3.7.x 这里是「只导第一条 + 给个 warning」—— 因为当时凭据文件只装得下
       * 一个账号。现在存储层支持账号数组，多条记录应该全部落盘，否则用户
       * 从别的设备导出的多账号备份只能进来一个。
       *
       * ## 当前账号怎么定
       *
       * `importCredentials` 的规则：原本没有可用账号时才把第一条设为当前，
       * 否则保持原样。这样导入一批备用号不会把用户正在用的号顶掉。
       */
      const result = importCredentials(
        deps.credPath ?? defaultCredentialFile(),
        usable.map((r) => ({
          kso_sid: r._kso,
          wps_sid: r._wps,
          uid: r.uid,
          nickname: r.nickname,
          source: 'import',
        })),
      )
      deps.invalidateCredentialCache?.()
      deps.logger?.info?.(
        `dsh-connect-lingxi: 导入凭据 新增 ${result.added} 更新 ${result.updated} 共 ${result.total} 个账号`,
      )
      return json(res, 200, {
        ok: true,
        imported: result.added + result.updated,
        added: result.added,
        updated: result.updated,
        total: result.total,
        activeId: result.activeId,
        ...(result.added + result.updated < usable.length
          ? { warning: `文件里有 ${usable.length} 条可用记录，实际导入 ${result.added + result.updated} 条` }
          : {}),
      })
    },
  })

  // ── 积分余额 + 每日任务 ──
  //
  // 这两条是纯读/纯业务写，不改凭据、不开窗口，但仍然只允许 loopback：
  // 它们能把账号余额与任务状态读出来。

  /** 余额 + 任务一起返回，界面一次请求拿全 */
  handler({
    path: `${ROUTE_BASE}/credits`,
    method: 'GET',
    async run(req, res) {
      const cred = deps.getCredential()
      if (!cred.ok) return json(res, 401, { ok: false, error: cred.message })
      const url = new URL(req.url, 'http://127.0.0.1')
      const date = url.searchParams.get('date') || undefined
      try {
        // 串行而不是并行：两个请求打同一台服务器，并行没有收益，
        // 反而让上游把两个请求算成一次突发。
        const credits = await fetchCredits(cred)
        const tasks = await fetchTasksAuto(cred, date)
        // 体验版每月免费权益（800 智点）：与成长计划无关的独立接口，失败不影响其它数据
        const monthly = await fetchMonthlyStatus(cred).catch(() => null)
        json(res, 200, { ok: true, credits, tasks, monthly })
      } catch (e) {
        json(res, 502, { ok: false, error: String(e?.message ?? e) })
      }
    },
  })

  /**
   * 体验版每月智点（每月 800）：
   *   GET  → 查状态（只读，无副作用）
   *   POST → 领取；需要人机验证时在插件自己的回环小窗口里打开极验，
   *          用户亲自通过后由插件代为提交（`runMonthlyClaim` 内部完成）。
   */
  handler({
    path: `${ROUTE_BASE}/monthly`,
    method: 'GET',
    async run(_req, res) {
      const cred = deps.getCredential()
      if (!cred.ok) return json(res, 401, { ok: false, error: cred.message })
      try {
        const monthly = await fetchMonthlyStatus(cred)
        if (!monthly) return json(res, 502, { ok: false, error: '读取每月权益状态失败' })
        json(res, 200, { ok: true, monthly })
      } catch (e) {
        json(res, 502, { ok: false, error: String(e?.message ?? e) })
      }
    },
  })

  handler({
    path: `${ROUTE_BASE}/monthly/claim`,
    method: 'POST',
    async run(_req, res) {
      const cred = deps.getCredential()
      if (!cred.ok) return json(res, 401, { ok: false, error: cred.message })
      try {
        const result = await runMonthlyClaim(cred, { logger: deps.logger })
        if (result.ok) {
          // 领完回读余额与状态，前端一次拿全
          const [credits, monthly] = await Promise.all([
            fetchCredits(cred).catch(() => null),
            fetchMonthlyStatus(cred).catch(() => null),
          ])
          deps.logger?.info?.(`dsh-connect-lingxi: 每月体验版智点 ${result.already ? '此前已领取' : '领取成功'}（${result.grantedAmount ?? 0}）`)
          json(res, 200, { ok: true, result, credits, monthly })
        } else {
          json(res, 200, { ok: false, busy: result.reason === 'busy', error: result.error || '领取失败' })
        }
      } catch (e) {
        deps.logger?.warn?.(`dsh-connect-lingxi: 每月体验版智点领取异常 — ${String(e?.message ?? e)}`)
        json(res, 500, { ok: false, error: String(e?.message ?? e) })
      }
    },
  })

  /**
   * 轻量余额（只读 credits/balance，不碰 tasks）。
   *
   * 为什么要单独一条：输入框那个积分贴士会在**每次会话切换 / 面板重开**时
   * 拉一次数据，而 `/credits` 每条都要多打一次 tasks 接口。贴士只需要一个
   * 数字，多打一次上游纯属浪费，也更容易触发限流。
   */
  handler({
    path: `${ROUTE_BASE}/balance`,
    method: 'GET',
    async run(_req, res) {
      const cred = deps.getCredential()
      if (!cred.ok) return json(res, 401, { ok: false, error: cred.message })
      try {
        const c = await fetchCredits(cred)
        json(res, 200, {
          ok: true,
          totalBalance: c.totalBalance,
          totalBonus: c.totalBonus,
          enabled: c.enabled,
          // 最近一笔额度的剩余天数，贴士上用来做颜色提示
          nearestExpiryDays: c.grants.length > 0 ? c.grants[0].expiresInDays : null,
          // 弹出面板要显示「当前账号」，所以把 uid/昵称一起带上。
          // 这两个值来自本地凭据文件，不额外打上游。
          uid: cred.uid,
          nickname: cred.nickname || '',
          at: Date.now(),
        })
      } catch (e) {
        json(res, 502, { ok: false, error: String(e?.message ?? e) })
      }
    },
  })

  /**
   * 会话的智点账目（只读本地对账文件，不打上游）。
   *
   * 前端每条 assistant 消息的 usage 里有 `lingxiCreditRef`（本轮关联 id）。
   * 实时值来自余额差，并发时可能是估算；约 10 分钟后 credit-meter 把账单
   * 权威值写进本地对账文件。前端把本页可见的 ref 用逗号拼起来查一次：
   * `GET /plugins/dsh-plugin-lingxi/credit-turns?refs=a,b,c&session=<宿主会话 id>`
   * → `{ ok:true, items:{ [ref]: { settled, credits, live, estimated, gaveUp } }, internal:[…] }`
   *
   * `internal` 是归到这个宿主会话的宿主内部调用（标题生成、时间线报告、压缩
   * 摘要……）：`{ ref, purpose, startedAt, live, estimated, settled, credits,
   * gaveUp }[]`。它们同样真扣智点，前端按 `startedAt` 落到对应轮次一起显示；
   * 不带 `session` 参数时 `internal` 为空数组。
   */
  handler({
    path: `${ROUTE_BASE}/credit-turns`,
    method: 'GET',
    async run(req, res) {
      try {
        const url = new URL(req.url, 'http://127.0.0.1')
        const refs = (url.searchParams.get('refs') ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0 && s.length <= 80)
          .slice(0, 300)
        const hostSessionId = (url.searchParams.get('session') ?? '').trim().slice(0, 160)
        const meter = deps.getHttpClient?.()?.creditMeter
        const items = meter && typeof meter.status === 'function' ? meter.status(refs) : {}
        const internal = meter && typeof meter.sessionStatus === 'function' ? meter.sessionStatus(hostSessionId) : []
        json(res, 200, { ok: true, items, internal })
      } catch (e) {
        json(res, 200, { ok: false, items: {}, internal: [], error: String(e?.message ?? e) })
      }
    },
  })

  /** 签到（daily_check_in），或领取任意一次性任务 */
  handler({
    path: `${ROUTE_BASE}/claim`,
    method: 'POST',
    async run(req, res) {
      const cred = deps.getCredential()
      if (!cred.ok) return json(res, 401, { ok: false, error: cred.message })
      let body = {}
      try {
        body = await readJsonBody(req)
      } catch {
        /* 空 body 视为只签签到 */
      }
      const taskKey = typeof body.taskKey === 'string' && body.taskKey ? body.taskKey : TASK_DAILY_CHECK_IN
      try {
        const result = await claimAny(cred, {
          taskKey,
          kind: body.kind,
          periodKey: body.periodKey,
          date: body.date,
        })
        deps.logger?.info?.(`dsh-connect-lingxi: 领取 ${taskKey} +${result.rewardAmount} 智点`)
        // 领完立刻回读最新余额与任务状态，省掉前端二次请求
        const [credits, tasks] = await Promise.all([
          fetchCredits(cred).catch(() => null),
          fetchTasksAuto(cred, body.date).catch(() => null),
        ])
        json(res, 200, { ok: true, result, credits, tasks })
      } catch (e) {
        const msg = String(e?.message ?? e)
        deps.logger?.warn?.(`dsh-connect-lingxi: 领取 ${taskKey} 失败 — ${msg}`)
        json(res, 400, { ok: false, error: msg })
      }
    },
  })

  /**
   * 自动签到：查状态（GET）/ 立即执行（POST）。
   *
   * ## ⚠️ 必须放在**同一个 handler** 里
   *
   * `handler()` 内部是 `if (req.method !== spec.method) return 405`，而路由表
   * 按 **path** 索引 —— 同一个 path 注册两次，后一个会把前一个覆盖掉。实测
   * 后果：先注册 GET、再注册 POST，于是 GET 永远 405，面板一进去就报
   * 「method not allowed」。
   *
   * 所以这里读 `req.method` 自己分派。
   *
   * ## 为什么不复用 `/claim`
   *
   * `/claim` 是「用户点按钮领某个任务」，这里是「自动流程跑一遍」——
   * 后者要带自己的记录与跳过逻辑，语义不同。
   */
  handler({
    path: `${ROUTE_BASE}/autocheckin`,
    method: ['GET', 'POST', 'PATCH'],
    async run(req, res) {
      try {
        /**
         * ── PATCH：改自动签到的开关与时间 ──
         *
         * ## 为什么需要它
         *
         * 原来卡片上只有一个「已启用」**标签**，用户点不了，只能去改
         * `cordis.patch.yml` 里的 `autoCheckIn` 然后重启。而「立即签到」按钮
         * 是手动补签，不是开关 —— 两件事，用户没法用后者替代前者。
         *
         * 存在插件自己的设置文件里（和通道开关同一套机制）：原子写、下次启动生效。
         * 定时器每 60 秒读一次 `getSettings()`，所以**开关本身是即时生效的**，
         * 不需要重启（改时间也一样，因为 tick 每次都重新读配置）。
         */
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req)
          const patch = {}
          if (typeof body?.enabled === 'boolean') patch.autoCheckIn = body.enabled
          if (typeof body?.expertChat === 'boolean') patch.autoExpertChat = body.expertChat
          if (Number.isFinite(Number(body?.hour))) {
            const h = Math.trunc(Number(body.hour))
            if (h < 0 || h > 23) return json(res, 400, { ok: false, error: 'hour 必须在 0-23 之间' })
            patch.autoCheckInHour = h
          }
          if (Number.isFinite(Number(body?.minute))) {
            const m = Math.trunc(Number(body.minute))
            if (m < 0 || m > 59) return json(res, 400, { ok: false, error: 'minute 必须在 0-59 之间' })
            patch.autoCheckInMinute = m
          }
          if (Number.isFinite(Number(body?.expertHour))) {
            const h = Math.trunc(Number(body.expertHour))
            if (h < 0 || h > 23) return json(res, 400, { ok: false, error: 'expertHour 必须在 0-23 之间' })
            patch.autoExpertChatHour = h
          }
          if (Number.isFinite(Number(body?.expertMinute))) {
            const m = Math.trunc(Number(body.expertMinute))
            if (m < 0 || m > 59) return json(res, 400, { ok: false, error: 'expertMinute 必须在 0-59 之间' })
            patch.autoExpertChatMinute = m
          }
          if (typeof body?.jitter === 'boolean') patch.autoJitter = body.jitter
          if (Number.isFinite(Number(body?.jitterSec))) {
            let s = Math.trunc(Number(body.jitterSec))
            if (s <= 0) s = 0
            else if (s < 60 || s > 120) return json(res, 400, { ok: false, error: 'jitterSec 必须在 60-120 秒之间（或 0 关闭）' })
            patch.autoJitterSec = s
            if (s === 0) patch.autoJitter = false
            else patch.autoJitter = true
          }
          if (Number.isFinite(Number(body?.earliestMinute))) {
            const e = Math.trunc(Number(body.earliestMinute))
            if (e < 0 || e > 30) return json(res, 400, { ok: false, error: 'earliestMinute 必须在 0-30 之间' })
            patch.autoJitterEarliestMinute = e
          }
          if (Object.keys(patch).length === 0) {
            return json(res, 400, { ok: false, error: '需要 enabled / expertChat / hour / minute / expertHour / expertMinute / jitter / jitterSec / earliestMinute 之一' })
          }
          writeAutoCheckInSettings(patch)
          // 立刻更新内存快照，定时器下一次 tick 就读到新值
          deps.applyAutoCheckInPatch?.(patch)
          deps.logger?.info?.(`dsh-connect-lingxi: 自动签到配置已更新 ${JSON.stringify(patch)}`)
          return json(res, 200, { ok: true, saved: patch })
        }

        // ── POST：立刻签一次 ──
        if (req.method === 'POST') {
          const url = new URL(req.url, 'http://127.0.0.1')
          const force = url.searchParams.get('force') === '1'

          /**
           * 签到范围（2026-12-13）。
           *
           * - `?scope=all`      签所有账号（默认跟配置走）
           * - `?scope=current`  只签当前账号
           *
           * 不传就用配置里的 `autoCheckInScope`（默认 all）。
           * 显式传参是为了让「立即签到」按钮能临时覆盖配置，不用先去改设置。
           */
          const wantScope = url.searchParams.get('scope')
          const cfgScope = deps.getAutoCheckInConfig?.()?.scope ?? 'all'
          const scope = wantScope === 'current' || wantScope === 'all' ? wantScope : cfgScope

          const day = todayIsoDate()

          if (scope === 'current') {
            // 只签当前账号
            const cred = deps.getCredential()
            const id = cred?.accountId ?? cred?.uid
            const r = await runAutoCheckIn(cred, force, id)

            /**
             * 签到刚写完状态文件，必须**重读**才能拿到今天的记录。
             *
             * 这里原来用的是 POST 开头读的 `st0` —— 那是签到**之前**的快照，
             * 所以 `todayRecord` 会显示成「还没签」。实测发现的。
             */
            const stNow = readAutoCheckInState()
            const todayRecord = dayRecordOf(stNow.days?.[day], id)

            return json(res, r.ok ? 200 : 400, {
              ok: r.ok,
              scope,
              ...r,
              /**
               * 逐账号结果里也要带 todayRecord —— 和 `scope=all` 分支保持一致。
               * 前端只写一条渲染逻辑，两种 scope 都能用。
               */
              results: [
                {
                  accountId: id,
                  uid: cred?.uid,
                  nickname: cred?.nickname ?? '',
                  ...r,
                  todayRecord,
                },
              ],
              claimed: r.claimed ? 1 : 0,
              skipped: r.skipped ? 1 : 0,
              failed: r.ok ? 0 : 1,
              todayRecord,
            })
          }

          // 全部账号
          let list = []
          try {
            list = describeAccounts(deps.credPath ?? defaultCredentialFile()).accounts ?? []
          } catch {
            list = []
          }

          if (list.length === 0) {
            // 拿不到账号列表 → 退回只签当前账号（保持老行为）
            const cred = deps.getCredential()
            const r = await runAutoCheckIn(cred, force, cred?.accountId ?? cred?.uid)
            return json(res, r.ok ? 200 : 400, {
              ok: r.ok,
              scope: 'current',
              ...r,
              results: [{ ...r, accountId: cred?.accountId ?? cred?.uid }],
            })
          }

          const summary = await runAutoCheckInAll(list, force)
          const st = readAutoCheckInState()

          // 逐账号附上今日记录，前端可以直接画
          const enriched = summary.results.map((r) => ({
            ...r,
            todayRecord: dayRecordOf(st.days?.[day], r.accountId),
          }))

          deps.logger?.info?.(
            `dsh-connect-lingxi: 手动签到 ${list.length} 个账号 —— ` +
              `新签 ${summary.claimed}、已签 ${summary.skipped}、失败 ${summary.failed}`,
          )

          // 只要有账号成功就回 200（部分失败在 results 里如实体现）
          const anyOk = summary.results.some((r) => r.ok === true)
          return json(res, anyOk ? 200 : 400, {
            ok: anyOk,
            scope,
            ...summary,
            results: enriched,
          })
        }

        // ── GET：查状态 ──
        const cfg = deps.getAutoCheckInConfig?.() ?? { enabled: false, hour: 0, minute: 5 }
        const state = readAutoCheckInState()
        const today = todayIsoDate()

        /**
         * 当前账号 id —— 展示的是「这个账号」的签到历史。
         *
         * 多账号后 `state.days[date]` 是一个按 uid 分账的桶，不能直接展开
         * 给界面看（那会显示成 `{ "111": {...}, "222": {...} }` 这样的怪东西）。
         * 所以这里统一用 `dayRecordOf` 取当前账号那一条。
         */
        const currentId = deps.getCredential?.()?.uid ?? null

        /**
         * ## 逐账号的今日签到状态（2026-12-13）
         *
         * 挂了两个号时，用户最想知道的不是「当前号签了没」，而是
         * **每个号都签了没** —— 因为有一个没签，连续签到就断了。
         *
         * `todayByAccount` 就是这个：`{ accountId: record }`。
         *
         * 老格式那天（`days[date]` 本身是一条记录、带 ok）归给当前账号，
         * 保持向后兼容。
         */
        const todayBlock = state.days?.[today]
        const todayByAccount = {}
        if (todayBlock && typeof todayBlock === 'object' && !Array.isArray(todayBlock)) {
          if (typeof todayBlock.ok === 'boolean') {
            // 老格式：整条记录，只能归给当前账号
            if (currentId) todayByAccount[currentId] = todayBlock
          } else {
            for (const [id, rec] of Object.entries(todayBlock)) {
              // __legacy__ 是迁移存档位，不是真实账号，不列出来
              if (id === LEGACY_ACCOUNT_KEY) continue
              if (rec && typeof rec === 'object') todayByAccount[id] = rec
            }
            /**
             * 当前账号今天还没有自己的记录时，用 legacy 存档兜底显示。
             *
             * 这是「升级当天不重签」的界面侧保证 —— 否则用户升级后打开
             * 面板会看到「今天未签」，但实际已经签过了。
             */
            const legacy = todayBlock[LEGACY_ACCOUNT_KEY]
            if (currentId && !todayByAccount[currentId] && legacy && typeof legacy.ok === 'boolean') {
              todayByAccount[currentId] = { ...legacy, legacy: true }
            }
          }
        }

        /**
         * ## 账号 id → 显示名（2026-12-13）
         *
         * 界面要画「今天每个号签了没」。只给 uid 的话，挂了几个号时
         * 用户根本分不清谁是谁 —— 昵称才是人认得出的东西。
         *
         * 后端直接把这层映射带上，前端不用再单独拉一次 `/accounts`。
         */
        const accountNames = {}
        try {
          const list = describeAccounts(deps.credPath ?? defaultCredentialFile()).accounts ?? []
          for (const a of list) {
            // 优先备注（用户自己起的），其次 WPS 昵称，最后 uid
            accountNames[a.id] = a.note || a.nickname || a.uid || a.id
          }
        } catch {
          /* 拿不到昵称不影响签到状态展示 */
        }

        // 最近 7 天（含今天），按日期倒序
        const recent = Object.entries(state.days ?? {})
          .sort((a, b) => (a[0] < b[0] ? 1 : -1))
          .slice(0, 7)
          .map(([date, bucket]) => {
            const rec = dayRecordOf(bucket, currentId)
            return rec ? { date, ...rec } : { date, ok: null }
          })

        // 下次触发时刻：开了浮动就用当天抽好的目标时刻；已过或还没抽 → 从明天窗口抽一个（展示为「约」）
        const nowMs = Date.now()
        const savedSched = readScheduleState().days ?? {}
        const previewNext = (kind, enabled, base) => {
          if (!enabled) return null
          const saved = savedSched[kind] ?? undefined
          // 今天已经执行过（ranAt 存在且是今天）→ 直接看明天
          const doneToday = saved && saved.date === today && typeof saved.ranAt === 'number'
          return nextRunInfo(nowMs, base, cfg.jitter, saved, doneToday === true)
        }
        const nextCheckInInfo = previewNext('checkin', cfg.enabled, { hour: cfg.hour, minute: cfg.minute })
        const nextExpertInfo = previewNext('expert', cfg.expertChat === true, { hour: cfg.expertHour, minute: cfg.expertMinute })
        let nextAt = nextCheckInInfo !== null ? new Date(nextCheckInInfo.at).toISOString() : null

        json(res, 200, {
          ok: true,
          config: cfg,
          today,
          todayRecord: dayRecordOf(state.days?.[today], currentId),
          // 逐账号的今日状态 + id→显示名映射（多账号界面用）
          todayByAccount,
          accountNames,
          currentId,
          lastAttempt: state.lastAttempt ?? null,
          recent,
          nextAt,
          nextExpertAt: nextExpertInfo !== null ? new Date(nextExpertInfo.at).toISOString() : null,
          // 排程状态：今天两个任务抽好的固定目标时刻（有浮动时才有）
          schedule: { checkin: savedSched.checkin ?? null, expert: savedSched.expert ?? null },
          // 每日专家模式对话任务的本地记录（只读；上游任务状态走 /expert）
          expertChat: expertDayRecord(readAutoExpertState(), today, currentId),
        })
      } catch (e) {
        json(res, 500, { ok: false, error: String(e?.message ?? e) })
      }
    },
  })

  /**
   * 每日「专家模式对话」任务（灵犀 2.0 成长计划 daily_expert_mode）。
   *
   * - GET  ：查当前账号今天的状态（本地记录 + 上游任务状态，只读）
   * - POST ：立刻跑一次（发一次最小 Pro 模式对话 → 领 +50 智点）
   *
   * 为什么单独一条路由而不是塞进 /autocheckin：
   * 这个任务要花真实智点（约 2）并启动 app-server 发模型对话，和纯领奖的签到
   * 语义完全不同；手动触发也要独立。
   */
  handler({
    path: `${ROUTE_BASE}/expert`,
    method: ['GET', 'POST'],
    async run(req, res) {
      try {
        const cred = deps.getCredential()
        if (!cred?.ok) return json(res, 401, { ok: false, error: cred?.message ?? '未登录' })
        const today = todayIsoDate()
        const id = cred.accountId ?? cred.uid

        if (req.method === 'GET') {
          const local = expertDayRecord(readAutoExpertState(), today, id)
          let upstream = null
          try {
            upstream = await deps.getExpertChatState?.()
          } catch {
            /* 只读失败不影响 */
          }
          return json(res, 200, {
            ok: true,
            today,
            local,
            upstream: upstream
              ? {
                  taskStatus: upstream.task?.status ?? null,
                  reward: upstream.task?.rewardAmount ?? 0,
                  done: upstream.done === true,
                  claimed: upstream.claimed === true,
                  consecutiveDays: upstream.milestone?.consecutiveDays ?? null,
                  todayCompleted: upstream.milestone?.todayCompleted ?? null,
                }
              : null,
          })
        }

        // POST：立刻跑一次
        if (typeof deps.runExpertChatNow !== 'function') {
          return json(res, 503, { ok: false, error: '专家对话功能不可用（宿主未提供执行器）' })
        }
        const r = await deps.runExpertChatNow(cred, id)
        deps.logger?.info?.(
          `dsh-connect-lingxi: 手动专家对话 uid=${id} → ` +
            (r.ok ? (r.claimed ? `领取成功 +${r.reward}` : `跳过（${r.reason}）`) : `失败：${r.error}`),
        )
        const local = expertDayRecord(readAutoExpertState(), today, id)
        return json(res, r.ok ? 200 : 400, { ok: r.ok, today, result: r, local })
      } catch (e) {
        json(res, 500, { ok: false, error: String(e?.message ?? e) })
      }
    },
  })

  /**
   * 模型测速。
   *
   * ## 为什么需要它
   *
   * DSH 会把模型当子代理并行派发，慢模型拖的是整个任务的实际耗时。
   * 但界面上只显示模型名和倍率，用户没法知道哪个快 —— 只能一个个试。
   *
   * ## 只支持 lingxi-http 通道
   *
   * 测速要真实 token 数（usage.completion_tokens）和每帧到达时刻。
   * 只有 HTTP Agent 通道同时给这两样：
   * - lingxi-http：OpenAI 兼容 SSE，有 usage，可以精确计时
   * - lingxi-rpc ：本机客户端事件流，没有 usage，只能数 chunk，不准
   * - lingxi     ：免费通道，恒 model-s，测了没意义
   *
   * 所以其他通道请求这条路由会明确报错，而不是给一个编出来的数字。
   *
   * ## 成本
   *
   * 每次跑 max_tokens=256，默认 3 次取中位数。比「可用性探测」便宜
   * —— 后者要发真实体积的输入。
   *
   * ## 请求
   *
   *   POST /plugins/dsh-plugin-lingxi/tps   { model, runs? }
   *   GET  /plugins/dsh-plugin-lingxi/tps?model=xxx&runs=3
   */
  handler({
    path: `${ROUTE_BASE}/tps`,
    method: ['GET', 'POST'],
    async run(req, res) {
      try {
        let model = ''
        let runs = 3
        let maxTokens = 256

        if (req.method === 'POST') {
          const body = await readJsonBody(req)
          model = typeof body?.model === 'string' ? body.model.trim() : ''
          if (Number.isFinite(body?.runs)) runs = Number(body.runs)
          if (Number.isFinite(body?.maxTokens)) maxTokens = Number(body.maxTokens)
        } else {
          const url = new URL(req.url, 'http://127.0.0.1')
          model = (url.searchParams.get('model') ?? '').trim()
          const rq = Number(url.searchParams.get('runs'))
          if (Number.isFinite(rq) && rq > 0) runs = rq
        }

        if (!model) {
          return json(res, 400, { ok: false, error: '需要 model（模型 id）' })
        }

        // 只有 lingxi-http 能测准（有真实 token 数 + 流式计时）
        const channels = deps.getChannelState?.()
        if (channels && channels.httpEnabled !== true) {
          return json(res, 409, {
            ok: false,
            error: '测速需要启用 lingxi-http 通道。请先在「三条通道」里打开。',
            needHttp: true,
          })
        }

        const http = deps.getHttpClient?.()
        if (!http || typeof http.measureModel !== `function`) {
          return json(res, 503, { ok: false, error: 'HTTP 通道未就绪' })
        }

        const result = await http.measureModel(model, runs, maxTokens)
        deps.logger?.info?.(
          `dsh-connect-lingxi: 测速 ${model} → ${result.ok && result.tps != null ? result.tps + ' tok/s' : (result.error || '测不出速率')}`,
        )
        json(res, result.ok ? 200 : 400, result)
      } catch (e) {
        json(res, 500, { ok: false, error: String(e?.message ?? e) })
      }
    },
  })

  // ── cowork 会话（真实 token + 思考过程）──
  //
  // 灵犀客户端自己的会话（client_type:"lingxi_claw"）把完整事件流写在
  // `%APPDATA%\WPS 灵犀\app-server-data\state\accounts\<uid>\sessions\<sid>\rollout.jsonl`。
  // 那是**唯一**能拿到真实 token 与完整思考过程的地方 —— 服务端 HTTP
  // 接口（assistant / ents）两边都不给。
  //
  // 纯只读：不写文件、不发上游请求。
  handler({
    path: `${ROUTE_BASE}/cowork`,
    method: 'GET',
    async run(req, res) {
      const cred = deps.getCredential()
      if (!cred.ok) return json(res, 401, { ok: false, error: cred.message })
      const url = new URL(req.url, 'http://127.0.0.1')
      const wantReasoning = url.searchParams.get('reasoning') !== '0'
      const limitRaw = Number(url.searchParams.get('limit') ?? 20)
      const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 20

      try {
        const home = deps.lingxiHome
        const sessions = listCoworkSessions(home, cred.uid)
        if (sessions.length === 0) {
          return json(res, 200, {
            ok: true,
            root: coworkSessionsRoot(home, cred.uid),
            sessions: [],
            note: '没有找到 cowork 会话记录。用过灵犀客户端的「AI 办公助手」之后这里才会有数据。',
          })
        }
        const sliced = sessions.slice(0, limit).map((s) => ({
          sessionId: s.sessionId,
          userText: s.userText.slice(0, 200),
          model: s.model,
          effort: s.effort,
          mtime: s.mtime,
          reasoningLength: s.reasoning.length,
          textLength: s.text.length,
          usage: s.usage,
          // 思考正文默认带上（这是这个接口存在的理由），可关掉
          ...(wantReasoning && s.reasoning ? { reasoning: s.reasoning } : {}),
        }))
        json(res, 200, {
          ok: true,
          root: coworkSessionsRoot(home, cred.uid),
          total: sessions.length,
          sessions: sliced,
        })
      } catch (e) {
        json(res, 500, { ok: false, error: String(e?.message ?? e) })
      }
    },
  })

  // ── 模型启用选择 ──
  //
  // 设置卡片需要两样东西：完整的模型目录（有哪些可选）+ 当前启用状态。
  // 保存走下面的 /models/enabled。
  handler({
    path: `${ROUTE_BASE}/models`,
    method: 'GET',
    async run(req, res) {
      try {
        const catalog = deps.getModelCatalog?.()

        /**
         * ## 未同步时主动拉一次（2026-12-08 修）
         *
         * ### 原来的问题
         *
         * `refreshedOnce` 只在 `catalog.refresh()` 成功时变 true，而
         * `refresh()` 只在 apply() 启动时调用过一次。那条时序是：
         *
         * ```
         * DSH 启动 → refresh() → 凭据无效（未登录）→ 失败 → refreshedOnce=false
         * 用户导入账号 → 凭据有效了，但没人再调 refresh()
         * 打开模型启用 → 读到 false → 显示「还没同步」
         * 点「重新读取」→ 只重发 GET /models，仍然读到 false
         * ```
         *
         * 所以「重新读取」按钮**永远没用** —— 它请求的是同一个 false。
         *
         * ### 现在的做法
         *
         * 每次 GET /models 时，如果目录还没同步过，就先尝试 refresh 一次。
         * 用 `?refresh=1` 可以强制刷新（「重新读取」按钮走这条）。
         *
         * ### 为什么不在导入成功后直接调 refresh
         *
         * 导入那个路由拿不到 catalog（它在另一层闭包里），而且导入时用户
         * 可能马上关掉设置页 —— 刷新应该由「真正需要目录的一方」触发。
         *
         * ### 并发保护
         *
         * `refresh()` 内部有 `lastError` 与 `refreshedOnce` 状态，但没有
         * 并发去重。这里用模块级 promise 保证同一时刻只有一次刷新在跑，
         * 避免用户连点「重新读取」时打出一串上游请求。
         */
        const force = new URL(req.url, 'http://127.0.0.1').searchParams.get('refresh') === '1'
        const needsRefresh = force || catalog?.refreshedOnce?.() !== true
        if (catalog?.refresh && needsRefresh) {
          /**
           * ⚠️ **不 await**（2026-12-08 修正）。
           *
           * 第一版写的是 `await refreshInFlight`，让 /models 等到刷新完再返回。
           * 那有个严重后果：`listModels()` 的超时是 **20 秒**，上游卡住时
           * 用户打开「模型启用」面板要等 20 秒白屏。
           *
           * 而刷新的意义只是「让下一次读到的目录是新的」——第一次请求
           * 拿兜底表完全够用（界面会显示「还没同步」提示，那是准确的）。
           *
           * 所以这里 fire-and-forget：发起刷新，立即返回当前快照。
           * 刷新成功后调 `broadcastCatalogChanged` 通知前端重读，
           * 那时用户会看到列表自己更新（不需要他再点什么）。
           */
          if (!refreshInFlight) {
            refreshInFlight = Promise.resolve(catalog.refresh())
              .then(() => {
                // 刷成功了：告诉前端重读，让它自己把兜底表换成真目录
                if (catalog.refreshedOnce?.() === true) {
                  broadcastCatalogChanged(ctx, deps.logger)
                }
              })
              .catch((e) => {
                deps.logger?.warn?.(`dsh-connect-lingxi: 模型目录刷新失败 — ${e?.message ?? e}`)
              })
              .finally(() => {
                refreshInFlight = null
              })
          }
        }

        const all = catalog?.allModels?.() ?? []
        const enabledRaw = deps.getEnabledIds?.()
        const enabledIds = Array.isArray(enabledRaw) && enabledRaw.length > 0 ? enabledRaw : null
        json(res, 200, {
          ok: true,
          // `null` 表示「未配置 = 全部启用」，客户端据此把全部勾上
          enabledIds,
          /**
           * 统一选择池。
           *
           * 顺序：免费通道 → HTTP 通道的真实目录（含 plan）。
           *
           * 免费通道排最前是因为它「只免费、仅对话」，通常只作为降级选项，
           * 放前面便于用户一眼看到并决定要不要留。
           *
           * ⚠️ `channel` 字段现在要区分 `free` / `rpc`，`:kind` 区分
           * `plan`（Pro/Max 模式）与 `model`（普通模型）—— 上游 `/sessions/plans`
           * 把两者分在两个数组里，界面上要能看出来。
           */
          models: [
            {
              id: LINGXI_MODEL_ID,
              name: LINGXI_MODEL_NAME,
              contextTokens: LINGXI_CONTEXT_WINDOW,
              maxOutputTokens: LINGXI_MAX_TOKENS,
              reasoningEfforts: [],
              channel: 'free',
              kind: 'free',
            },
            ...all.map((m) => ({
              id: m.model_name,
              name: m.name || m.model_name,
              contextTokens: m.max_context_tokens ?? null,
              maxOutputTokens: m.max_new_tokens ?? null,
              reasoningEfforts: Array.isArray(m.reasoning_efforts) ? m.reasoning_efforts : [],
              channel: 'rpc',
              // plan（Pro/Max 模式）还是普通模型
              kind: m.kind === 'plan' ? 'plan' : 'model',
              // 智点倍率（只有 HTTP 目录有；RPC 的 model/list 不给这个字段）
              multiplier: typeof m.multiplier === 'string' && m.multiplier ? m.multiplier : '',
              // 是否支持图片输入
              multimodal: m.support_multimodal === true,
              // 上游给的简介与徽标
              intro: typeof m.intro === 'string' ? m.intro : '',
              tag: typeof m.tag === 'string' ? m.tag : '',
            })),
          ],
          lastError: catalog?.lastError?.() ?? null,
          // 目录是否真的刷成功过（决定界面显示「已同步」还是「用兜底表」）
          catalogSynced: catalog?.refreshedOnce?.() === true,
        })
      } catch (e) {
        json(res, 500, { ok: false, error: String(e?.message ?? e) })
      }
    },
  })

  handler({
    path: `${ROUTE_BASE}/models/enabled`,
    method: 'POST',
    async run(req, res) {
      try {
        const body = await readJsonBody(req)
        const raw = body?.enabledIds
        if (!Array.isArray(raw)) {
          return json(res, 400, { ok: false, error: 'enabledIds 必须是字符串数组' })
        }
        const ids = raw.filter((x) => typeof x === 'string' && x.trim() !== '')
        const written = await deps.saveEnabledIds?.(ids)
        json(res, 200, { ok: true, enabledIds: ids, persisted: written !== false })
      } catch (e) {
        json(res, 500, { ok: false, error: String(e?.message ?? e) })
      }
    },
  })

  /**
   * 注册清理。
   *
   * 真实宿主里 `webCtx.effect` 一定存在（Cordis 的 scope 都有），但测试桩
   * 常常只实现 `register` —— 少一个 `effect` 就让整个账号路由挂载失败不值得。
   *
   * 注意这里**不能**在缺失 effect 时把清理函数塞回 `disposers`：那个清理函数
   * 自己就在遍历 `disposers`，会自引用。缺 effect 就直接跳过清理注册
   *（进程退出时会由 OS 回收，没有资源泄漏）。
   */
  if (typeof webCtx?.effect === 'function') {
    webCtx.effect(() => () => {
      for (const d of disposers) {
        try {
          d?.()
        } catch {
          /* 已释放 */
        }
      }
    })
  }

    /**
     * 侧边栏入口开关。
     *
     * ## 为什么需要它
     *
     * `sidebar.panellist` 占的是**全局侧边栏座位** —— 所有插件共享那一列。
     * 默认往里塞一行有强加感（trae / workbuddy 也都做成 opt-in）。
     *
     * ## 为什么要重启
     *
     * 注册 slot 是 `apply()` 阶段的事，而 `apply()` 只在插件加载时跑一次。
     * 运行时动态注册/注销需要一套 dispose 状态机（trae 就是这么做的）。
     *
     * 这里选简单路线：改完提示重启。对侧边栏这种低频开关，省掉一整套
     * 可能在宿主版本间漂移的运行时注册逻辑更划算。
     */
    handler({
      path: `${ROUTE_BASE}/sidebar`,
      method: ['GET', 'POST'],
      async run(req, res) {
        try {
          if (req.method === 'POST') {
            const body = await readJsonBody(req)
            if (typeof body?.sidebarPanel !== 'boolean') {
              return json(res, 400, { ok: false, error: '需要 sidebarPanel 布尔值' })
            }
            writeSidebarPanelSetting(body.sidebarPanel)
            deps.logger?.info?.(
              `dsh-connect-lingxi: 侧边栏入口已${body.sidebarPanel ? '开启' : '关闭'}（重启 DSH 生效）`,
            )
            return json(res, 200, {
              ok: true,
              sidebarPanel: body.sidebarPanel,
              restartRequired: true,
            })
          }

          // GET
          const stored = readStoredSettings()
          json(res, 200, {
            ok: true,
            // 只有明确 true 才算开 —— 文件缺失、字段缺席、写成字符串都算关
            sidebarPanel: stored.sidebarPanel === true,
          })
        } catch (e) {
          json(res, 500, { ok: false, error: String(e?.message ?? e) })
        }
      },
    })

    /**
     * 输入框智点贴士的显示模式。
     *
     * ## 三种模式
     *
     * | 值 | 行为 |
     * |---|---|
     * | `off` | 完全不显示 |
     * | `always` | 始终显示（不管当前选的是哪个 provider） |
     * | `lingxiOnly` | 只有选中的是灵犀模型时才显示（默认） |
     *
     * ## 为什么默认 lingxiOnly
     *
     * 贴士显示的是**灵犀智点余额** —— 用别的 provider 时那个数字毫无意义，
     * 反而占位置、制造噪音。只有选中灵犀模型时它才是「这次对话要花多少」的
     * 参考。
     *
     * ## 改完即时生效
     *
     * 和侧边栏开关不同，这个不需要重启：贴士组件的显隐是运行时判断的
     * （读设置 + 读当前模型），不是 slot 注册层面的开关。
     */
    handler({
      path: `${ROUTE_BASE}/credits-chip`,
      method: ['GET', 'POST'],
      async run(req, res) {
        try {
          if (req.method === 'POST') {
            const body = await readJsonBody(req)
            const mode = body?.creditsChipMode
            if (!CREDITS_CHIP_MODES.includes(mode)) {
              return json(res, 400, {
                ok: false,
                error: `creditsChipMode 必须是 ${CREDITS_CHIP_MODES.join(' / ')} 之一`,
              })
            }
            writeCreditsChipMode(mode)
            deps.logger?.info?.(`dsh-connect-lingxi: 智点贴士模式已改为 ${mode}`)
            return json(res, 200, { ok: true, creditsChipMode: mode })
          }

          // GET
          const stored = readStoredSettings()
          json(res, 200, {
            ok: true,
            // 白名单外的一律按默认处理
            creditsChipMode: CREDITS_CHIP_MODES.includes(stored.creditsChipMode)
              ? stored.creditsChipMode
              : CREDITS_CHIP_DEFAULT,
            modes: CREDITS_CHIP_MODES,
          })
        } catch (e) {
          json(res, 500, { ok: false, error: String(e?.message ?? e) })
        }
      },
    })

    /**
     * 多账号：列表。
     *
     * 返回的是**脱敏**信息（uid / 昵称 / 来源 / 时间 / 是否当前），
     * 绝不回 cookie —— 这条结果会进浏览器，凭据不能出本进程。
     */
    handler({
      path: `${ROUTE_BASE}/accounts`,
      method: 'GET',
      async run(req, res) {
        try {
          const path = deps.credPath ?? defaultCredentialFile()
          let d = describeAccounts(path)

          /**
           * 自动补齐缺失的显示名。
           *
           * ## 为什么在这里做
           *
           * 老凭据（3.9.x 及以前）文件里没有 `nickname` 字段 —— 那时候
           * 拿名字的接口一直是 403，等于从来没成功过。用户升级到 4.0 后
           * 打开面板会看到一串 uid，体验很差。
           *
           * 在列表接口里补一次，用户什么都不用点就能看到名字。
           *
           * ## 为什么加 `?sync=0` 开关
           *
           * 这个请求会打上游（每个缺名字的账号一次）。界面轮询或反复打开
           * 面板时不该每次都打 —— 所以给前端一个方式跳过，只在需要时同步。
           *
           * 默认同步，因为「第一次打开面板」是最常见的场景。
           *
           * ## 失败不阻断
           *
           * 补名字失败（网络、接口变更）只影响显示，列表照常返回。
           */
          const wantSync = new URL(req.url, 'http://127.0.0.1').searchParams.get('sync') !== '0'
          if (wantSync) {
            const r = readCredentialStore(path)
            const missing = r.store.accounts.filter((a) => !a.nickname)
            if (missing.length > 0) {
              let changed = false
              for (const account of missing) {
                try {
                  const name = await fetchWpsNickname(credentialFromAccount(account))
                  if (name) {
                    updateAccountNickname(path, account.id, name)
                    changed = true
                  }
                } catch {
                  /* 单个失败不影响其它 */
                }
              }
              if (changed) d = describeAccounts(path)
            }
          }

          json(res, 200, { ok: true, ...d })
        } catch (e) {
          json(res, 500, { ok: false, error: String(e?.message ?? e) })
        }
      },
    })

    /**
     * 多账号：切换当前账号。
     *
     * 切换后**下一次请求即生效**，不用重启 DSH —— `currentCredential()`
     * 会比对 `accountId`，发现变了就重读（见那里的注释）。
     */
    handler({
      path: `${ROUTE_BASE}/accounts/select`,
      method: 'POST',
      async run(req, res) {
        try {
          const body = await readJsonBody(req)
          const id = typeof body?.id === 'string' ? body.id.trim() : ''
          if (!id) return json(res, 400, { ok: false, error: '需要 id（账号 uid）' })

          const r = selectAccount(deps.credPath ?? defaultCredentialFile(), id)
          if (!r.ok) return json(res, 404, { ok: false, error: r.error ?? '账号不存在' })

          // 显式清缓存：虽然 currentCredential 会比对 accountId，
          // 但清一下能让紧随其后的读取立刻拿到新号
          deps.invalidateCredentialCache?.()

          deps.logger?.info?.(`dsh-connect-lingxi: 已切换账号 → uid=${id}`)
          /**
           * 回**完整列表**而不是只回 activeId。
           *
           * 前端切换完必然要重画整个列表（哪个高亮变了），
           * 直接带回列表就省掉一次额外请求（来源：PR #1）。
           */
          json(res, 200, { ok: true, activeId: id, ...describeAccounts(deps.credPath ?? defaultCredentialFile()) })
        } catch (e) {
          json(res, 500, { ok: false, error: String(e?.message ?? e) })
        }
      },
    })

    /**
     * 多账号：移除。
     *
     * 移除当前账号时 active 会顺延到剩下第一个；移除最后一个则删掉
     * 凭据文件，回到「未登录」而不是留个空壳。
     */
    handler({
      path: `${ROUTE_BASE}/accounts/remove`,
      method: 'POST',
      async run(req, res) {
        try {
          const body = await readJsonBody(req)
          const id = typeof body?.id === 'string' ? body.id.trim() : ''
          if (!id) return json(res, 400, { ok: false, error: '需要 id（账号 uid）' })

          const r = removeAccount(deps.credPath ?? defaultCredentialFile(), id)
          if (!r.ok) return json(res, 404, { ok: false, error: r.error ?? '账号不存在' })

          deps.invalidateCredentialCache?.()
          deps.logger?.info?.(`dsh-connect-lingxi: 已移除账号 uid=${id}（剩 ${r.total} 个）`)
          // 带回完整列表，前端一次请求就能重画
          json(res, 200, {
            ok: true,
            removed: id,
            total: r.total,
            activeId: r.activeId,
            ...describeAccounts(deps.credPath ?? defaultCredentialFile()),
          })
        } catch (e) {
          json(res, 500, { ok: false, error: String(e?.message ?? e) })
        }
      },
    })

    /**
     * 多账号：改名。
     *
     * 只改本地显示用的昵称，不动 cookie。空字符串表示清掉昵称
     * （界面会退回显示 uid）。
     */
    handler({
      path: `${ROUTE_BASE}/accounts/rename`,
      method: 'POST',
      async run(req, res) {
        try {
          const body = await readJsonBody(req)
          const id = typeof body?.id === 'string' ? body.id.trim() : ''
          if (!id) return json(res, 400, { ok: false, error: '需要 id（账号 uid）' })

          /**
           * 设的是**备注**（\`note\`），不是 WPS 昵称。
           *
           * 请求体字段名仍叫 \`nickname\` 是为了兼容 3.9.x 的旧前端 ——
           * 但写进去的是 note 位，不会覆盖上游给的显示名。
           */
          const r = renameAccount(
            deps.credPath ?? defaultCredentialFile(),
            id,
            typeof body?.note === 'string' ? body.note : typeof body?.nickname === 'string' ? body.nickname : '',
          )
          if (!r.ok) return json(res, 404, { ok: false, error: r.error ?? '账号不存在' })

          // 带回完整列表，前端的显示名（note > nickname > uid）一次刷新到位
          json(res, 200, {
            ok: true,
            id: r.id,
            note: r.note,
            ...describeAccounts(deps.credPath ?? defaultCredentialFile()),
          })
        } catch (e) {
          json(res, 500, { ok: false, error: String(e?.message ?? e) })
        }
      },
    })

    /**
     * 多账号：刷新显示名。
     *
     * 单独一条路由而不是塞进 /accounts —— 列表是纯本地读，这条要打上游。
     * 分开之后界面可以「先渲染列表，再后台补名字」。
     */
    handler({
      path: `${ROUTE_BASE}/accounts/refresh-nickname`,
      method: 'POST',
      async run(req, res) {
        try {
          const body = await readJsonBody(req)
          const id = typeof body?.id === 'string' ? body.id.trim() : ''
          if (!id) return json(res, 400, { ok: false, error: '需要 id（账号 uid）' })

          const path = deps.credPath ?? defaultCredentialFile()
          const r = readCredentialStore(path)
          const account = r.store.accounts.find((a) => a.id === id)
          if (!account) return json(res, 404, { ok: false, error: '账号不存在' })

          const fresh = await fetchWpsNickname(credentialFromAccount(account))
          if (!fresh) {
            return json(res, 200, {
              ok: true,
              id,
              nickname: account.nickname ?? '',
              updated: false,
              message: '拿不到显示名（网络不通或接口变更），保持原样',
            })
          }
          const w = updateAccountNickname(path, id, fresh)
          json(res, 200, { ok: true, id, nickname: fresh, updated: w.ok === true })
        } catch (e) {
          json(res, 500, { ok: false, error: String(e?.message ?? e) })
        }
      },
    })

    /**
     * 多账号：逐个验证。
     *
     * 拿每个账号的 cookie 打一次上游，返回逐个结果。慢（每个一次网络往返），
     * 所以是 POST 且要显式指定 id —— 不做「一次验证全部」的批量接口，
     * 避免用户点一下就把所有账号都打一遍。
     */
    handler({
      path: `${ROUTE_BASE}/accounts/verify`,
      method: 'POST',
      async run(req, res) {
        try {
          const body = await readJsonBody(req)
          const id = typeof body?.id === 'string' ? body.id.trim() : ''
          if (!id) return json(res, 400, { ok: false, error: '需要 id（账号 uid）' })

          const path = deps.credPath ?? defaultCredentialFile()
          const r = readCredentialStore(path)
          const account = r.store.accounts.find((a) => a.id === id)
          if (!account) return json(res, 404, { ok: false, error: '账号不存在' })

          const cred = credentialFromAccount(account)
          const v = await verifyCredential(cred)

          /**
           * 顺手刷新显示名。
           *
           * 用户可能在 WPS 那边改过昵称，而本地存的还是旧的。验证本身就是
           * 「打一次上游确认这个号还能用」，顺带把名字更新了不额外花代价。
           *
           * ⚠️ 只写 `nickname`，不动 `note` —— 后者是用户自己写的备注。
           */
          let nickname = account.nickname ?? ''
          if (v.ok) {
            const fresh = await fetchWpsNickname(cred)
            if (fresh && fresh !== nickname) {
              try {
                updateAccountNickname(path, id, fresh)
                nickname = fresh
              } catch {
                /* 写不进去不影响验证结果 */
              }
            }
          }

          json(res, 200, {
            ok: true,
            id,
            valid: v.ok === true,
            nickname,
            note: account.note ?? '',
            uid: v.uid ?? account.uid,
            error: v.ok ? null : (v.message ?? v.error ?? '验证失败'),
          })
        } catch (e) {
          json(res, 500, { ok: false, error: String(e?.message ?? e) })
        }
      },
    })

    /**
     * 多账号：连通性体检（第 1 层，只读，不消耗智点）。
     *
     *   POST { id }  → 只体检指定账号
     *   POST {}      → 逐个体检存储里的全部账号（串行，账号间隔 300ms，温和）
     *
     * 每个账号打两个只读 GET：credits/balance + growth_plan，结果按账号返回：
     *   { ok, kind, summary, totalMs, checkedAt, checks:[{id,label,ok,ms,kind,message,...}], balance, tier, claimable, consecutiveDays }
     * 响应：{ ok: true, count, results: [{ id, uid, nickname, note, ...probe }] }
     * 不写凭据、不刷昵称、不领奖。任何账号失败只影响它自己那行。
     */
    handler({
      path: `${ROUTE_BASE}/accounts/probe`,
      method: 'POST',
      async run(req, res) {
        try {
          const body = await readJsonBody(req)
          const id = typeof body?.id === 'string' ? body.id.trim() : ''
          const path = deps.credPath ?? defaultCredentialFile()
          const store = readCredentialStore(path)
          let targets
          if (id) {
            const account = store.store.accounts.find((a) => a.id === id)
            if (!account) return json(res, 404, { ok: false, error: '账号不存在' })
            targets = [account]
          } else {
            targets = store.store.accounts.slice()
          }
          const results = []
          for (let i = 0; i < targets.length; i++) {
            if (i > 0) await new Promise((r) => setTimeout(r, 300))
            const account = targets[i]
            const probe = await probeAccountHealth(credentialFromAccount(account))
            results.push({
              id: account.id,
              uid: account.uid,
              nickname: account.nickname ?? '',
              note: account.note ?? '',
              ...probe,
            })
          }
          deps.logger?.info?.(`dsh-connect-lingxi: 账号体检 ${results.length} 个，正常 ${results.filter((r) => r.ok).length} 个`)
          json(res, 200, { ok: true, count: results.length, results })
        } catch (e) {
          json(res, 500, { ok: false, error: String(e?.message ?? e) })
        }
      },
    })

    /**
     * 多账号：第 2 层「真实对话连通性探测」（单账号、单次、需用户在界面确认）。
     *
     *   POST { id, model?, maxTokens?, via? }
     *
     * 两条分支：
     *   - via = 'http'（默认 / RPC 未启用）：带该账号 cookie 走 HTTP 闭环：建临时会话 → 领 run →
     *     极短对话（hy4-flash，max_tokens 8）→ 读流 → 尽力 DELETE 临时会话。
     *   - via = 'rpc'（**只在 rpcEnabled === true 时**）：用该账号凭据起一个临时本机
     *     app-server 子进程（lingxi.exe --stdin）→ openSession → run 一轮极短对话（hy4-flash）
     *     → 读事件流 → 尽力 session/delete → dispose 子进程。
     *   - via 缺省 / 'auto'：RPC 通道启用时走 RPC，否则走 HTTP（默认 HTTP，绝不在未启用时走 RPC）。
     *
     * **会真实扣费**（约 1 智点，以实际账单为准），所以只在用户点「对话探测」并在确认框里点确定后
     * 才到这里；不做自动、不定时。RPC 未启用却显式要求 via='rpc' → 400，不启动子进程、不探测。
     * 任何探测失败都以 200 + 结果对象返回（{ ok:true, results:[{ id, uid, nickname, note, ...probeResult }] }），
     * 只有找不到账号 / 没给 id / via 非法 才是 4xx。
     */
    handler({
      path: `${ROUTE_BASE}/accounts/chat-probe`,
      method: 'POST',
      async run(req, res) {
        try {
          const body = await readJsonBody(req)
          const id = typeof body?.id === 'string' ? body.id.trim() : ''
          if (!id) return json(res, 400, { ok: false, error: '需要 id（账号 uid）' })
          const path = deps.credPath ?? defaultCredentialFile()
          const store = readCredentialStore(path)
          const account = store.store.accounts.find((a) => a.id === id)
          if (!account) return json(res, 404, { ok: false, error: '账号不存在' })
          const model = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : PROBE_DEFAULT_MODEL
          const maxTokens = Number.isFinite(body?.maxTokens) ? Number(body.maxTokens) : 8

          // 选路：只有 RPC 启用时才可能走 RPC；其它时候一律 HTTP，不启动本机客户端
          const channels = deps.getChannelState?.() ?? {}
          const rpcOn = channels.rpcEnabled === true
          const askedVia = typeof body?.via === 'string' ? body.via.trim().toLowerCase() : ''
          if (askedVia && askedVia !== 'http' && askedVia !== 'rpc' && askedVia !== 'auto') {
            return json(res, 400, { ok: false, error: `via 只支持 http / rpc / auto（收到 ${askedVia}）` })
          }
          if (askedVia === 'rpc' && !rpcOn) {
            return json(res, 400, {
              ok: false,
              error: 'RPC 通道未启用（rpcEnabled=false）：对话探测只在 RPC 启用时走 RPC，其它时候保持 HTTP',
            })
          }
          const via = askedVia === 'http' ? 'http' : askedVia === 'rpc' ? 'rpc' : rpcOn ? 'rpc' : 'http'

          let result
          if (via === 'rpc') {
            const rpcOpts = deps.getRpcOptions?.() ?? {}
            result = await probeChatWithRpc(credentialFromAccount(account), {
              model,
              logger: deps.logger,
              verbose: deps.verbose === true,
              ...rpcOpts,
            })
            result = { ...result, via: 'rpc' }
          } else {
            result = await probeChatWithCredential(credentialFromAccount(account), { model, maxTokens })
            result = { ...result, via: 'http' }
          }
          deps.logger?.info?.(
            `dsh-connect-lingxi: 账号对话探测 ${account.uid} via=${via} → ${result.ok ? 'ok' : result.kind}（${result.model}，${result.elapsedMs} ms）`,
          )
          json(res, 200, {
            ok: true,
            count: 1,
            results: [{ id: account.id, uid: account.uid, nickname: account.nickname ?? '', note: account.note ?? '', ...result, checkedAt: Date.now() }],
          })
        } catch (e) {
          json(res, 500, { ok: false, error: String(e?.message ?? e) })
        }
      },
    })
  }


// ─────────────────────────────────────────────────────────────
// 积分余额 / 每日任务（签到）
// ─────────────────────────────────────────────────────────────

/**
 * 灵犀「智点」体系。
 *
 * ## 端点（从灵犀客户端 `app.asar` 反查到，实测全部可用）
 *
 * | 用途 | 端点 |
 * |---|---|
 * | 余额 | `GET /api/public/v1/credits/balance` |
 * | 任务列表 | `GET /api/public/v1/tasks?date=YYYY-MM-DD` |
 * | 领取任务 | `POST /api/public/v1/tasks/{task_key}/claim?date=YYYY-MM-DD` |
 *
 * ## 签到规则（实测）
 *
 * `daily_check_in` 是 7 天周期：前 6 天各 100 智点，第 7 天 200。
 * 任务列表里 `extra.check_in_days` 是这 7 天的完整进度（`claimed` /
 * `available` / `locked`），`extra.today_day` 是今天对应第几天。
 *
 * ## 幂等性
 *
 * 对已领取的任务再发 claim 会返回 200，但 `total_claimed_credits` 不变，
 * 不会重复发放。所以按钮可以放心重复点 —— 不会白拿，也不会报错。
 */
const TASK_DAILY_CHECK_IN = 'daily_check_in'

/** 灵犀客户端用的本地日期（`YYYY-MM-DD`，按本机时区） */
function todayIsoDate() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 积分 / 任务请求共用的头（比对话接口少几个，实测够用） */
function accountHeaders(cred) {
  return {
    'Content-Type': 'application/json',
    'X-Client-Type': 'wps-pc',
    'X-Client-Channel': 'lingxiapp',
    'X-Biz-Type': 'lingxi',
    'X-Client-Product': 'lingxi',
    'X-Client-Language': 'zh-CN',
    'User-Agent': 'Lingxi/1.3.41',
    Cookie: `kso_sid=${cred.kso_sid}; wps_sid=${cred.wps_sid}; uid=${cred.uid}`,
  }
}

/**
 * 读积分余额。
 *
 * 返回形状对齐客户端：`total_balance` 是可用总量，`bonus_credits` 是每一笔
 * 赠送额度的明细（各自带 `balance` / `value` / `consumed` / `expire_time`）。
 * 明细对用户有用 —— 能看出哪一笔快过期了。
 */
async function fetchCredits(cred) {
  if (!cred.ok) throw new Error(cred.message)
  const res = await fetch(`${LINGXI_BASE}/api/public/v1/credits/balance`, {
    headers: accountHeaders(cred),
    signal: AbortSignal.timeout(20000),
  })
  if (res.status === 401) throw new Error('登录态已过期，请重新扫码登录')
  if (!res.ok) throw new Error(`credits/balance -> HTTP ${res.status}`)
  const j = await res.json()
  const d = j?.data ?? {}
  const now = Date.now()
  return {
    enabled: d.enabled === true,
    totalBalance: Number(d.total_balance ?? 0),
    totalBonus: Number(d.total_bonus ?? 0),
    totalPurchased: Number(d.total_purchased ?? 0),
    totalContract: Number(d.total_contract ?? 0),
    subscription: d.active_subscription ?? null,
    // 只保留有余额的池子，并按过期时间排序 —— 最先过期的排最前
    grants: (Array.isArray(d.bonus_credits) ? d.bonus_credits : [])
      .map((g) => ({
        balance: Number(g.balance ?? 0),
        value: Number(g.value ?? 0),
        consumed: Number(g.consumed ?? 0),
        expireTime: g.expire_time ?? '',
        skuKey: g.sku_key ?? '',
        expiresInDays:
          g.expire_time && !Number.isNaN(new Date(g.expire_time).getTime())
            ? Math.ceil((new Date(g.expire_time).getTime() - now) / 86400000)
            : null,
      }))
      .filter((g) => g.balance > 0)
      .sort((a, b) => {
        const ta = a.expireTime ? new Date(a.expireTime).getTime() : Infinity
        const tb = b.expireTime ? new Date(b.expireTime).getTime() : Infinity
        return ta - tb
      }),
  }
}

/**
 * 读任务列表，并归一化成界面能直接渲染的形状。
 *
 * 只挑出界面要用的字段，避免把整个上游响应吐到浏览器（那个响应里还有
 * `task_params` 之类与界面无关的东西）。
 */
async function fetchTasks(cred, date) {
  if (!cred.ok) throw new Error(cred.message)
  const day = date || todayIsoDate()
  const res = await fetch(`${LINGXI_BASE}/api/public/v1/tasks?date=${encodeURIComponent(day)}`, {
    headers: accountHeaders(cred),
    signal: AbortSignal.timeout(20000),
  })
  if (res.status === 401) throw new Error('登录态已过期，请重新扫码登录')
  if (!res.ok) throw new Error(`tasks -> HTTP ${res.status}`)
  const j = await res.json()
  const d = j?.data ?? {}
  const raw = Array.isArray(d.tasks) ? d.tasks : []

  const checkIn = raw.find((t) => t.task_key === TASK_DAILY_CHECK_IN)
  const extra = checkIn?.extra ?? {}
  const days = Array.isArray(extra.check_in_days) ? extra.check_in_days : []
  const todayDay = Number(extra.today_day ?? 0)
  const todayEntry = days.find((x) => Number(x.day) === todayDay)

  return {
    date: day,
    totalClaimedCredits: Number(d.total_claimed_credits ?? 0),
    /**
     * 签到状态。
     *
     * `available` 才是「今天能签」。`todaySigned` 与它互斥 —— 客户端也是
     * 这么判的（`canSignInToday = todayEntry.status === 'available'`）。
     */
    checkIn: {
      taskKey: TASK_DAILY_CHECK_IN,
      todayDay,
      todaySigned: todayEntry?.status === 'claimed',
      canSignInToday: todayEntry?.status === 'available',
      consecutiveDays: Number(extra.consecutive_days ?? 0),
      todayReward: Number(extra.today_reward ?? checkIn?.reward_amount ?? 0),
      reward: Number(checkIn?.reward_amount ?? 0),
      days: days.map((x) => ({
        day: Number(x.day ?? 0),
        date: x.date ?? '',
        reward: Number(x.reward ?? 0),
        status: x.status ?? '',
      })),
    },
    /** 其它一次性任务（不影响签到按钮，但值得展示） */
    oneTime: raw
      .filter((t) => t.task_key !== TASK_DAILY_CHECK_IN)
      .map((t) => ({
        taskKey: t.task_key ?? '',
        type: t.type ?? '',
        status: t.status ?? '',
        reward: Number(t.reward_amount ?? 0),
      })),
  }
}

/**
 * 把成长计划总览（`lib/growth-plan.js` 归一化后的形状）拼成界面要的
 * `{ checkIn, oneTime, growth }`。
 *
 * ## 2.0 与老接口的对应（2026-12-22）
 *
 * - **每日登录奖励** = 新的「签到」：`login_reward` 里的 `daily_check_in`。
 *   体验版每天 100、月上限 1500；订阅每天 200、无月度上限。字段名虽然还是
 *   `daily_check_in`，但判定状态的是 `status: claimable | claimed | limit_reached`，
 *   不再是老的 `extra.check_in_days` 7 天周期。
 * - **连续活跃奖励** = `milestones`：连续专家模式对话 3/7/14/28 天给奖励，
 *   每个节点有 `day` / `status`（locked | claimable | claimed | expired）/
 *   `period_key`（可领时才有；领奖要带在 body 里）。
 * - **每日任务** = `tasks` 里 `frequency === 'daily'`（如每日专家模式对话 +50）。
 * - **成长任务** = `tasks` 里 `frequency === 'one_time'`（一次性）。
 *
 * 没有 `daily_check_in`（成长计划未开放 / 老账号）就返回 null，让调用方回落
 * 到老 `/tasks`。
 */
function growthToTasks(plan, date) {
  if (!plan) return null
  const login = plan.loginReward.find((x) => x.taskKey === TASK_DAILY_CHECK_IN)
  if (!login) return null

  const checkIn = {
    taskKey: TASK_DAILY_CHECK_IN,
    kind: 'login',
    periodKey: login.periodKey,
    todaySigned: login.status === 'claimed',
    canSignInToday: login.status === 'claimable',
    limitReached: login.status === 'limit_reached',
    todayReward: login.rewardAmount,
    reward: login.rewardAmount,
    tier: login.tier,
    freeAmount: login.freeAmount,
    subscriberAmount: login.subscriberAmount,
    monthlyClaimed: login.monthlyClaimed,
    freeMonthlyLimit: login.freeMonthlyLimit,
    subscriberMonthlyLimit: login.subscriberMonthlyLimit ?? null,
    monthlyResetAt: login.monthlyResetAt,
    expiresAt: login.expiresAt,
    claimedAt: login.claimedAt,
    rewardDurationDays: login.rewardDurationDays,
  }

  const milestones = plan.milestones.map((m) => ({
    taskKey: m.taskKey,
    title: m.title,
    description: m.description,
    tier: m.tier,
    cycleDays: m.cycleDays,
    cycleStartDate: m.cycleStartDate,
    consecutiveDays: m.consecutiveDays,
    todayCompleted: m.todayCompleted,
    nextRewardDay: m.nextRewardDay,
    daysToNext: m.daysToNext,
    nodes: m.nodes.map((n) => ({
      // 节点自带的 task_key 优先（未来若上游给节点单独的任务 key），否则用所属里程碑的
      taskKey: n.taskKey || m.taskKey,
      day: n.day,
      rewardAmount: n.rewardAmount,
      freeAmount: n.freeAmount,
      subscriberAmount: n.subscriberAmount,
      // 订阅加赠拆分（2026-12-29）：节点发奖时锁定档位 tier（free|subscriber），
      // baseAmount + subscriptionBonusAmount === rewardAmount 时，加成 = subscriptionBonusAmount
      baseAmount: n.baseAmount ?? null,
      subscriptionBonusAmount: n.subscriptionBonusAmount ?? null,
      tier: n.tier ?? '',
      status: n.status,
      periodKey: n.periodKey,
      claimDeadline: n.claimDeadline,
      expiresAt: n.expiresAt,
    })),
    pendingRewards: m.pendingRewards.map((n) => ({
      taskKey: n.taskKey || m.taskKey,
      day: n.day,
      rewardAmount: n.rewardAmount,
      freeAmount: n.freeAmount,
      subscriberAmount: n.subscriberAmount,
      baseAmount: n.baseAmount ?? null,
      subscriptionBonusAmount: n.subscriptionBonusAmount ?? null,
      tier: n.tier ?? '',
      status: n.status,
      periodKey: n.periodKey,
      claimDeadline: n.claimDeadline,
      expiresAt: n.expiresAt,
    })),
  }))

  const dailyTasks = plan.tasks
    .filter((t) => t.frequency === 'daily')
    .map((t) => ({
      taskKey: t.taskKey,
      title: t.title,
      description: t.description,
      status: t.status,
      reward: t.rewardAmount,
      periodKey: t.periodKey,
      frequency: t.frequency,
      action: t.action,
    }))

  // 一次性任务（成长任务）。上游将来若把某条任务标成别的 frequency，也不让它从界面上消失：
  // 未归入 daily / one_time 的一律放进 oneTime 列表兜底（2026-12-27 审计）。
  const OTHER_ONCE = plan.tasks
    .filter((t) => t.frequency !== 'daily' && t.frequency !== 'one_time')
    .map((t) => ({
      taskKey: t.taskKey,
      title: t.title,
      description: t.description,
      type: 'one_time',
      status: t.status,
      reward: t.rewardAmount,
      periodKey: t.periodKey,
      frequency: t.frequency || 'one_time',
      action: t.action,
    }))
  const oneTime = [
    ...plan.tasks
      .filter((t) => t.frequency === 'one_time')
      .map((t) => ({
        taskKey: t.taskKey,
        title: t.title,
        description: t.description,
        type: 'one_time',
        status: t.status,
        reward: t.rewardAmount,
        periodKey: t.periodKey,
        frequency: t.frequency,
        action: t.action,
      })),
    ...OTHER_ONCE,
  ]

  return {
    date,
    source: 'growth_plan',
    totalClaimedCredits: 0,
    checkIn,
    oneTime,
    growth: { milestones, dailyTasks },
  }
}

/**
 * 统一取任务数据：优先灵犀 2.0 成长计划；拿不到（接口失败 / 没开放）回落老接口。
 *
 * 返回形状与老 `fetchTasks` 一致（`checkIn` / `oneTime`），另外多一个
 * `growth`（里程碑 nodes/pending、每日任务）和 `source`（`growth_plan` |
 * `legacy`），界面据此展示新面板。
 */
async function fetchTasksAuto(cred, date) {
  try {
    const plan = await fetchGrowthPlan(cred)
    const mapped = growthToTasks(plan, date || todayIsoDate())
    if (mapped) return mapped
  } catch {
    /* 回落老接口 */
  }
  const legacy = await fetchTasks(cred, date)
  return { ...legacy, source: 'legacy' }
}

/**
 * 领一个奖励：优先按成长计划的 `kind` 走新接口；没给 `kind` 就查一遍当前
 * 成长计划确定归属（`login` / `task` / `milestone`），查不到再走老接口。
 *
 * @param {object} cred
 * @param {{taskKey:string, kind?:string, periodKey?:string|null, date?:string}} target
 */
async function claimAny(cred, target) {
  const taskKey = target?.taskKey
  if (!taskKey) throw new Error('缺少 task_key')
  let kind = target?.kind
  let periodKey = target?.periodKey ?? null

  if (kind !== 'login' && kind !== 'task' && kind !== 'milestone') {
    // 没带 kind：查一遍成长计划确定归属
    try {
      const plan = await fetchGrowthPlan(cred)
      if (plan) {
        if (plan.loginReward.some((x) => x.taskKey === taskKey)) kind = 'login'
        else if (plan.tasks.some((x) => x.taskKey === taskKey)) kind = 'task'
        else {
          const m = plan.milestones.find((x) => x.taskKey === taskKey)
          if (m) {
            kind = 'milestone'
            const nodes = [...m.nodes, ...m.pendingRewards]
            const hit = periodKey ? nodes.find((n) => n.periodKey === periodKey) : nodes.find((n) => n.status === 'claimable')
            periodKey = hit?.periodKey ?? periodKey
          }
        }
      }
    } catch {
      /* 查询失败 → 走老接口 */
    }
  }

  if (kind === 'login' || kind === 'task' || kind === 'milestone') {
    return claimGrowth(cred, { taskKey, kind, periodKey })
  }
  return claimTask(cred, taskKey, target?.date)
}

/**
 * 领一个成长计划奖励（`kind` 来自 growthToTasks 里各条目的标注）：
 *
 * - `login`：每日登录奖励（`daily_check_in`）
 * - `task`：每日任务 / 成长任务
 * - `milestone`：连续活跃奖励节点（带 `period_key`）
 *
 * 返回 `{ taskKey, rewardAmount, totalClaimedCredits, tradeNo, extra }` 与老
 * `claimTask` 同形，路由层不用分支。
 */
async function claimGrowth(cred, target) {
  const r = await claimGrowthReward(cred, target)
  if (!r.ok) throw new Error(r.error || '领取失败')
  return {
    taskKey: r.taskKey,
    rewardAmount: r.rewardAmount ?? 0,
    totalClaimedCredits: r.raw?.total_claimed_credits ?? 0,
    tradeNo: r.raw?.trade_no ?? '',
    extra: null,
    status: r.status,
    periodKey: r.periodKey,
  }
}

/**
 * 领取一个任务。
 *
 * 已领取的任务重复调用是**幂等**的：上游返回 200，`total_claimed_credits`
 * 不变。所以这里直接把上游结果翻成人类可读的结论。
 */
async function claimTask(cred, taskKey, date) {
  if (!cred.ok) throw new Error(cred.message)
  if (!taskKey) throw new Error('缺少 task_key')
  const day = date || todayIsoDate()
  const res = await fetch(
    `${LINGXI_BASE}/api/public/v1/tasks/${encodeURIComponent(taskKey)}/claim?date=${encodeURIComponent(day)}`,
    {
      method: 'POST',
      headers: accountHeaders(cred),
      signal: AbortSignal.timeout(30000),
    },
  )
  const text = await res.text()
  let j
  try {
    j = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`claim -> 非 JSON 响应（HTTP ${res.status}）${text.slice(0, 120)}`)
  }

  if (res.status === 401) throw new Error('登录态已过期，请重新扫码登录')
  // 上游用 `result` 而不只是 HTTP 码表达业务失败
  if (j.result !== 'ok' || res.ok === false) {
    // `任务尚未完成` 这类是可解释的业务状态，不当作异常
    throw new Error(j.hint || j.msg || `claim -> HTTP ${res.status}`)
  }

  const d = j.data ?? {}
  return {
    taskKey: d.task_key ?? taskKey,
    rewardAmount: Number(d.reward_amount ?? 0),
    totalClaimedCredits: Number(d.total_claimed_credits ?? 0),
    tradeNo: d.trade_no ?? '',
    extra: d.extra ?? null,
  }
}

// ─────────────────────────────────────────────────────────────
// 每日自动签到
// ─────────────────────────────────────────────────────────────

/**
 * 从 Config 里读自动签到设置，并把越界值夹到合法范围。
 *
 * 为什么不在 Config 里就夹住：用户可能手改 `cordis.patch.yml`，里面能写任何
 * 数字。`setInterval` 不受影响（这里是每分钟固定 tick），但 `hour=99` 会让
 * 「下次触发」算出个永远不到的时刻，等于功能静默失效 —— 夹一下更稳。
 */
function autoCheckInConfigOf(config) {
  const clampInt = (v, min, max, dflt) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return dflt
    return Math.min(max, Math.max(min, Math.trunc(n)))
  }
  return {
    enabled: config?.autoCheckIn !== false,
    hour: clampInt(config?.autoCheckInHour, 0, 23, 0),
    minute: clampInt(config?.autoCheckInMinute, 0, 59, 5),
    /**
     * 签到范围（2026-12-13）。
     *
     * - `all`（默认）：本机所有账号都签
     * - `current`：只签当前选中的账号
     *
     * 非法值（手改文件写成别的）一律按 all 处理 —— 那是更「全」的行为，
     * 漏签比多签一次更难受。
     */
    scope: config?.autoCheckInScope === 'current' ? 'current' : 'all',
    /** 每天自动做一次专家模式对话（Pro 模式）并领取 +50 智点任务。默认关。 */
    expertChat: config?.autoExpertChat === true,
    /** 专家模式对话任务的独立时间（2026-12-24 起独立定时器，不再挂在签到 tick 上） */
    expertHour: clampInt(config?.autoExpertChatHour, 0, 23, 0),
    expertMinute: clampInt(config?.autoExpertChatMinute, 0, 59, 10),
    /** 执行时间随机浮动（±autoJitterSec 秒；开着浮动时执行时间不早于当天 autoJitterEarliestMinute 分） */
    jitter: {
      jitterEnabled: config?.autoJitter !== false,
      jitterSec: clampInt(config?.autoJitterSec, 60, 120, 90),
      earliestMinute: clampInt(config?.autoJitterEarliestMinute, 0, 30, 2),
    },
  }
}

/** 自动签到状态文件：`~/.dsh/dsh-connect-lingxi.autocheckin.json` */
function autoCheckInStateFile() {
  return join(homedir(), '.dsh', 'dsh-connect-lingxi.autocheckin.json')
}

/** 排程状态文件：`~/.dsh/dsh-connect-lingxi.schedule.json`（记录每天两个任务抽好的目标时刻） */
function scheduleStateFile() {
  return join(homedir(), '.dsh', 'dsh-connect-lingxi.schedule.json')
}

/** 读排程状态；坏文件当空记录。 */
function readScheduleState(file = scheduleStateFile()) {
  try {
    if (!existsSync(file)) return { days: {} }
    const j = JSON.parse(readFileSync(file, 'utf8'))
    return { days: j && typeof j.days === 'object' && j.days ? j.days : {} }
  } catch {
    return { days: {} }
  }
}

/** 记录某天某任务的固定目标时刻（原子写；`days[kind] = {date, targetAt}`）。 */
function recordScheduleTarget(kind, date, targetAt, file = scheduleStateFile()) {
  const state = readScheduleState(file)
  const prev = state.days?.[kind]
  const keep = prev && prev.date === date ? prev : {}
  const days = { ...(state.days ?? {}), [kind]: { ...keep, date, targetAt } }
  try {
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify({ days }, null, 2) + '\n', 'utf8')
    renameSync(temp, file)
  } catch {
    /* 写失败不影响本次执行；下次 tick 会按需重抽 */
  }
}

/** 失败后多久再试（毫秒）。同一目标时刻已过，重试时直接到点即执行。 */
const RETRY_DELAY_MS = 5 * 60_000
/** 每天每个任务最多重试次数（失败太多次就等明天，避免反复打上游） */
const MAX_RETRIES = 3

/** 标记某天某任务本次失败，延后 RETRY_DELAY_MS 再试。 */
function markScheduleRetry(kind, date, nextRetryAt, file = scheduleStateFile()) {
  try {
    const state = readScheduleState(file)
    const prev = state.days?.[kind]
    const keep = prev && prev.date === date ? prev : { date, targetAt: null }
    const retries = (Number.isInteger(keep.retries) ? keep.retries : 0) + 1
    const days = { ...(state.days ?? {}), [kind]: { ...keep, date, nextRetryAt, retries } }
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify({ days }, null, 2) + '\n', 'utf8')
    renameSync(temp, file)
  } catch {
    /* ignore */
  }
}

/** 标记某天某任务已执行（ranAt 存在 → 今天不再触发）。 */
function markScheduleRan(kind, date, file = scheduleStateFile()) {
  try {
    const state = readScheduleState(file)
    const prev = state.days?.[kind]
    const keep = prev && prev.date === date ? prev : { date, targetAt: null }
    const days = { ...(state.days ?? {}), [kind]: { ...keep, date, ranAt: Date.now() } }
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify({ days }, null, 2) + '\n', 'utf8')
    renameSync(temp, file)
  } catch {
    /* ignore */
  }
}

/**
 * 老格式签到记录的归属位。
 *
 * ## 为什么需要这个
 *
 * 3.9.x 及以前，签到状态是**单层**的：
 *
 * ```json
 * { "days": { "2026-12-12": { "ok": true, "reward": 20 } } }
 * ```
 *
 * 里面没有账号维度。升级到多账号后，这条历史记录属于「升级前在用的那个
 * 账号」—— 但文件里没写是谁。
 *
 * 如果把老记录直接归给「当前账号」，那么换号之后：
 * - 新账号会被判「今天已签」而跳过（本该签却没签）
 * - 老账号的历史反而看起来没了
 *
 * 所以老记录原样放进这个键下，**不归属任何具体账号**：
 * - 任何账号在今天还没有自己记录时，都能从 legacy 位读回「今天签过了」
 *   （升级当天不会让所有人重签）
 * - 某个账号一旦写入自己的记录，它就只读自己的那条，不再看 legacy
 * - legacy 位永远不会被覆盖，历史保得住
 */
const LEGACY_ACCOUNT_KEY = '__legacy__'

/**
 * 从「某一天」的桶里读某个账号的记录。
 *
 * @param {object|null|undefined} bucket - `state.days[date]`，可能是：
 *   - `null`/`undefined`：这天没记录
 *   - 老格式：`{ ok, reward, at }`（没有账号维度）
 *   - 新格式：`{ "uid1": {...}, "uid2": {...}, "__legacy__": {...} }`
 * @param {string|null|undefined} accountId - 账号 uid
 * @returns {object|null} 该账号在这天的记录；没有则 null
 */
function dayRecordOf(bucket, accountId) {
  if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) return null

  // 新格式：按账号取
  if (accountId && typeof bucket[accountId] === 'object' && bucket[accountId] !== null) {
    return bucket[accountId]
  }

  // 老格式：顶层直接有 ok 字段（没有账号维度）
  if (typeof bucket.ok === 'boolean') {
    // 标记成 legacy，调用方据此知道「这是迁移来的，不属于某个具体账号」
    return { ...bucket, legacy: true }
  }

  // 新格式但该账号还没记录 → 看 legacy 位（升级当天的兼容）
  if (bucket[LEGACY_ACCOUNT_KEY] && typeof bucket[LEGACY_ACCOUNT_KEY] === 'object') {
    return { ...bucket[LEGACY_ACCOUNT_KEY], legacy: true }
  }

  return null
}

/**
 * 往「某一天」的桶里写某个账号的记录。
 *
 * **返回新对象，不就地改** —— 调用方把返回值赋回 `state.days[date]`。
 * 这样并发写入时「基于旧快照」的问题更容易被发现（见 PR #1 的并发测试）。
 *
 * 老格式的桶会先被迁移：原记录进 `__legacy__` 位，再写新账号的记录。
 *
 * @param {object} state - 签到状态对象（只用它的 `days`）
 * @param {string} date - `YYYY-MM-DD`
 * @param {string} accountId - 账号 uid
 * @param {object} record - 要写入的记录
 * @returns {object} 新的 `days` 对象
 */
function setDayRecord(state, date, accountId, record) {
  const days = { ...(state.days ?? {}) }
  const prev = days[date]

  let bucket
  if (!prev || typeof prev !== 'object' || Array.isArray(prev)) {
    bucket = {}
  } else if (typeof prev.ok === 'boolean') {
    // 老格式 → 迁移：原记录进 legacy 位，不归属任何账号
    bucket = { [LEGACY_ACCOUNT_KEY]: prev }
  } else {
    bucket = { ...prev }
  }

  bucket[accountId || LEGACY_ACCOUNT_KEY] = record
  days[date] = bucket
  /**
   * 就地写回 \`state.days\`。
   *
   * 为什么不只返回新对象：调用点（runAutoCheckIn）后面还要读
   * \`state.lastAttempt\` 等字段并整体落盘，如果 \`state.days\` 指向旧对象，
   * 后面那次写入会把新记录丢掉。
   *
   * 同时返回 \`days\` 是为了让调用方能显式赋值（也便于单测断言「返回的是
   * 新引用」）。
   */
  state.days = days
  return days
}


/**
 * 读自动签到的历史记录。
 *
 * 记的是「哪一天签过、结果如何」，用途有两个：
 * 1. **防止同一天重复跑** —— 定时器可能因为休眠唤醒、进程重启而多次触发
 * 2. **给界面看最近结果** —— 用户想知道昨天签到成功没
 *
 * 坏文件按空记录处理：一个坏掉的 json 不该让整个自动签到永久失效。
 */
function readAutoCheckInState() {
  const file = autoCheckInStateFile()
  try {
    if (!existsSync(file)) return { days: {}, lastAttempt: null }
    const j = JSON.parse(readFileSync(file, 'utf8'))
    return {
      days: j && typeof j.days === 'object' && j.days ? j.days : {},
      lastAttempt: j?.lastAttempt ?? null,
    }
  } catch {
    return { days: {}, lastAttempt: null }
  }
}

/** 原子写自动签到记录（写临时文件再 rename，避免截断） */
function writeAutoCheckInState(state) {
  const file = autoCheckInStateFile()
  try {
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    // 只保留最近 60 天，防止文件无限长
    const days = { ...(state.days ?? {}) }
    const keys = Object.keys(days).sort()
    while (keys.length > 60) delete days[keys.shift()]
    writeFileSync(temp, `${JSON.stringify({ days, lastAttempt: state.lastAttempt ?? null }, null, 2)}\n`, 'utf8')
    renameSync(temp, file)
  } catch (e) {
    // 写不进去不该让签到本身算失败
    console.warn?.(`dsh-connect-lingxi: 写自动签到记录失败 — ${e?.message ?? e}`)
  }
}

/**
 * 执行一次自动签到。
 *
 * ## 设计要点
 *
 * 1. **先查再领**：`fetchTasks` 拿到 `canSignInToday`，已经签过就直接返回
 *    `already`，不打 claim 接口。上游虽然幂等，但没必要白跑一趟。
 * 2. **只领签到，不碰其它任务**：一次性任务（新手奖励之类）可能有副作用，
 *    自动流程不碰。
 * 3. **不抛异常**：定时任务抛错没人接。所有失败都折成 `{ ok:false, error }`
 *    并记进状态文件，界面上能看到「上次为什么没签成」。
 *
 * @param {object} cred 凭据
 * @param {boolean} force 忽略「今天已签」的本地记录（用户手动点「立即签到」时用）
 */
/**
 * 跑一次签到（**针对一个账号**）。
 *
 * ## 多账号（2026-12-12）
 *
 * 原来只签「当前账号」，状态也不分账 —— 挂两个号时甲签了乙会被判
 * 「今天已签」跳过。现在：
 *
 * - 传 `accountId`，状态写进 `days[date][accountId]`
 * - 判定也只看**这个账号自己**的记录（`dayRecordOf`）
 * - 老格式的历史记录归在 `__legacy__` 位，不归属任何账号
 *
 * ## 为什么要重读 state 再写
 *
 * 定时器和手动签到可能同时进行。如果各自基于开头的旧快照写回，
 * 后写的会把先写的整条覆盖掉（PR #1 里复现过这个 bug）。
 *
 * 所以每次写入前都重新读一次最新状态 —— 代价是一次文件读，
 * 收益是不会丢记录。
 *
 * @param {object} cred - 凭据（`{ ok, uid, ... }`）
 * @param {boolean} [force] - 强制签到，忽略「今天已签」的本地记录
 * @param {string} [accountId] - 账号 uid；缺省用 `cred.uid`
 */
async function runAutoCheckIn(cred, force = false, accountId) {
  const day = todayIsoDate()
  // 账号 id 优先用显式传入的，否则用凭据里的 uid
  const id = accountId || cred?.uid || cred?.accountId || LEGACY_ACCOUNT_KEY

  /** 写一条记录（每次写前重读，避免覆盖并发写入） */
  const persist = (record) => {
    const fresh = readAutoCheckInState()
    setDayRecord(fresh, day, id, record)
    fresh.lastAttempt = record
    writeAutoCheckInState(fresh)
  }

  // 本地记录说这个账号今天已经成功过 && 不强制 → 直接跳过，连网络都不打
  if (!force) {
    const existing = dayRecordOf(readAutoCheckInState().days?.[day], id)
    if (existing?.ok === true) {
      return { ok: true, skipped: true, reason: 'already', date: day, record: existing, accountId: id }
    }
  }

  if (!cred?.ok) {
    const rec = { ok: false, error: cred?.message ?? '凭据不可用', at: Date.now() }
    persist(rec)
    return { ok: false, error: rec.error, date: day, accountId: id }
  }

  try {
    const tasks = await fetchTasksAuto(cred, day)
    const ci = tasks.checkIn ?? {}

    // 今天已经签过（上游视角）→ 记一笔成功，不打 claim
    if (ci.todaySigned === true) {
      const rec = { ok: true, already: true, at: Date.now(), reward: ci.todayReward ?? 0 }
      persist(rec)
      return { ok: true, skipped: true, reason: 'already-signed', date: day, reward: rec.reward, accountId: id }
    }

    // 本月额度已领满（2.0 成长计划新增状态 limit_reached）→ 今天领不了，如实记录。
    // 订阅用户理论上无月度上限，但上游若给出 limit_reached 也以此为准，只是文案不要写成「体验版」。
    if (ci.limitReached === true) {
      const limitErr = ci.tier === 'subscriber'
        ? '本月签到额度已领满'
        : `本月签到额度已领满（体验版每月上限 ${ci.freeMonthlyLimit ?? 1500} 智点）`
      const rec = { ok: false, error: limitErr, at: Date.now() }
      persist(rec)
      return { ok: false, error: rec.error, date: day, accountId: id }
    }

    // 今天不能签（任务可能没开放）→ 如实记录
    if (ci.canSignInToday !== true) {
      const rec = { ok: false, error: '今日签到不可用（任务未开放）', at: Date.now() }
      persist(rec)
      return { ok: false, error: rec.error, date: day, accountId: id }
    }

    // 真正领取
    const result = await claimAny(cred, {
      taskKey: ci.taskKey,
      kind: ci.kind,
      periodKey: ci.periodKey,
      date: day,
    })
    const rec = {
      ok: true,
      reward: result.rewardAmount ?? 0,
      total: result.totalClaimedCredits ?? 0,
      tradeNo: result.tradeNo ?? '',
      at: Date.now(),
    }
    persist(rec)
    return { ok: true, claimed: true, date: day, reward: rec.reward, total: rec.total, accountId: id }
  } catch (e) {
    const msg = String(e?.message ?? e)
    const rec = { ok: false, error: msg, at: Date.now() }
    persist(rec)
    return { ok: false, error: msg, date: day, accountId: id }
  }
}

/**
 * 对所有账号执行一次签到。
 *
 * ## 为什么逐个跑而不是并发
 *
 * 这些请求打的是同一台服务器、同一个登录体系。并发上去更容易被判成
 * 异常流量（而本插件本身已经有被风控的历史，见 README 顶部的警告）。
 * 签到不是延迟敏感操作，串行几十秒完全可以接受。
 *
 * ## 单个失败不影响其它账号
 *
 * 每个账号独立 try/catch（`runAutoCheckIn` 本身就不抛），最后汇总。
 * 一个号 cookie 过期了，不该让别的号也签不上。
 *
 * ## 凭据一次读全量
 *
 * 不在循环里逐个读文件 —— 既省掉 N 次解析，也保证循环里拿到的是
 * 同一时刻的一致快照（否则中途切换账号会让结果错乱）。
 *
 * @param {Array<{id:string, uid:string, nickname?:string}>} accounts 账号列表
 * @param {boolean} force
 * @returns {Promise<{ok:boolean, results:Array, claimed:number, skipped:number, failed:number, date:string}>}
 */
async function runAutoCheckInAll(accounts, force = false) {
  const day = todayIsoDate()

  /**
   * 一次性读出所有账号的凭据。
   *
   * 用 readCredentialStore + credentialFromAccount 而不是逐个调
   * loadCredential —— 后者每次都读文件、每次都可能读到不同时刻的状态。
   */
  let credMap = new Map()
  try {
    const store = readCredentialStore(defaultCredentialFile()).store
    for (const a of store.accounts) {
      credMap.set(a.id, credentialFromAccount(a))
    }
  } catch {
    /* 读失败 → 空 Map，下面按「取不到凭据」处理 */
  }

  const results = []
  for (const account of accounts) {
    const cred = credMap.get(account.id)
    if (!cred || cred.ok !== true) {
      results.push({
        accountId: account.id,
        uid: account.uid,
        nickname: account.nickname ?? '',
        ok: false,
        error: cred?.message ?? '账号凭据不可用',
        date: day,
      })
      continue
    }
    const r = await runAutoCheckIn(cred, force, account.id)
    results.push({
      accountId: account.id,
      uid: account.uid,
      nickname: account.nickname ?? '',
      ...r,
    })
  }

  const claimed = results.filter((r) => r.claimed === true).length
  const skipped = results.filter((r) => r.skipped === true).length
  const failed = results.filter((r) => r.ok !== true).length

  return {
    // 全部成功才算 ok；部分失败在 results 里如实体现
    ok: failed === 0,
    results,
    claimed,
    skipped,
    failed,
    date: day,
  }
}


/**
 * 启动自动签到定时器。
 *
 * ## 为什么用「每分钟检查」而不是「算好等到明天」
 *
 * 一次性长定时器（`setTimeout(明天 00:05 - now)`）有两个坑：
 * - 电脑休眠/睡眠时定时器不走，醒来已经错过了
 * - 系统时钟被改（时区、手动调整）时会算错
 *
 * 改成每分钟醒一次看「现在是不是到了该签的点 && 今天还没签」，代价是每分钟一次
 * 空转（纯内存比较，不打网络），换来的是休眠唤醒后能自动补签。
 *
 * ## 补签窗口
 *
 * 只在「当天」补：如果程序 23:59 才起来，仍然会签。跨天就不补了 —— 前一天的
 * 签到已经失效，补了也没意义。
 *
 * @returns {() => void} 停止函数
 */
function startAutoCheckIn(getSettings, getCredential, logger, credPath, expertDeps = {}) {
  // 两个任务各自的单飞标志（互不阻塞）：checkin 用 running、expert 用 expertRunning
  let running = false
  let expertRunning = false

  /**
   * 专家模式对话的 RPC 客户端（懒创建、跨天复用）。
   * 只在用户打开了 `autoExpertChat` 且 HTTP 通道不可用/没点亮、真需要发 RPC 对话时才启动 lingxi.exe --stdin。
   */
  let expertRpc = null
  const getExpertRpc = () => {
    if (expertRpc) return expertRpc
    if (typeof expertDeps.createRpc === 'function') {
      expertRpc = expertDeps.createRpc()
    } else {
      expertRpc = createExpertRpcClient(getCredential, {
        logger,
        root: expertDeps.rpcRoot,
        exePath: expertDeps.rpcExePath,
        clientVersion: expertDeps.rpcClientVersion,
      })
    }
    return expertRpc
  }

  /** 每日登录奖励签到（原 tick 主体） */
  const runCheckInNow = async () => {
    if (running) return false
    running = true
    let anyOk = false
    try {
      /**
       * 遍历**所有**账号签到（多账号）。
       *
       * ## 为什么串行而不是 Promise.all
       *
       * 每个签到是「拉任务 + 领取」两次上游请求。并发打过去容易触发
       * 上游的频控（灵犀对同一 uid 的连续请求有节流），而且这里每天只跑
       * 一次，串行多花的几秒完全无所谓。
       *
       * ## 单个失败不影响其它
       *
       * 每个账号单独 try —— 一个号的 cookie 过期不该让其它号也签不上。
       *
       * ## 老行为兼容
       *
       * 拿不到账号列表时（凭据还是老格式且没升级），退回签「当前账号」。
       */
      const store = readCredentialStore(credPath ?? defaultCredentialFile())
      const accounts = store.store.accounts.filter((a) => a.enabled !== false)

      if (accounts.length === 0) {
        const cred = getCredential()
        const r = await runAutoCheckIn(cred, false)
        if (r.ok) anyOk = true
        if (r.ok && r.claimed) {
          logger?.info?.(`dsh-connect-lingxi: 自动签到成功，+${r.reward} 智点（累计 ${r.total}）`)
        } else if (!r.ok) {
          logger?.warn?.(`dsh-connect-lingxi: 自动签到未成功 — ${r.error}`)
        }
      } else {
        let claimed = 0
        let skipped = 0
        let errors = 0
        for (const account of accounts) {
          try {
            const cred = credentialFromAccount(account)
            const r = await runAutoCheckIn(cred, false, account.id)
            if (r.ok) anyOk = true
            if (r.ok && r.claimed) {
              claimed++
              logger?.info?.(
                `dsh-connect-lingxi: 自动签到成功 uid=${account.id}，+${r.reward} 智点（累计 ${r.total}）`,
              )
            } else if (r.ok && r.skipped) {
              skipped++
            } else if (!r.ok) {
              errors++
              logger?.warn?.(`dsh-connect-lingxi: 自动签到未成功 uid=${account.id} — ${r.error}`)
            }
          } catch (e) {
            errors++
            logger?.warn?.(`dsh-connect-lingxi: 自动签到异常 uid=${account.id} — ${e?.message ?? e}`)
          }
        }
        if (accounts.length > 1) {
          logger?.info?.(
            `dsh-connect-lingxi: 自动签到结束 — 共 ${accounts.length} 个账号：成功 ${claimed} 跳过 ${skipped} 失败 ${errors}`,
          )
        }
        // 全部失败且没有账号已签 → 视为失败（稍后重试）
        if (claimed + skipped === 0 && errors > 0) anyOk = false
      }
      return anyOk
    } finally {
      running = false
    }
  }

  /** 每日专家模式对话 → 领 +50（独立定时器，2026-12-24 起不再挂在签到 tick 上） */
  const runExpertNow = async () => {
    if (expertRunning) return false
    expertRunning = true
    let anyOk = false
    try {
      const store = readCredentialStore(credPath ?? defaultCredentialFile())
      const accounts = store.store.accounts.filter((a) => a.enabled !== false)
      const list = accounts.length > 0 ? accounts : [null]
      let claimedCount = 0
      let skippedCount = 0
      let failedCount = 0
      for (const account of list) {
        try {
          const cred = account ? credentialFromAccount(account) : getCredential()
          const id = account?.id ?? cred?.uid ?? cred?.accountId
          // 现读 HTTP 开关（支持热切换）：HTTP 优先，关闭/失败/没点亮任务时才回退本机 RPC
          const httpNow =
            typeof expertDeps.getHttpEnabled === 'function'
              ? expertDeps.getHttpEnabled() !== false
              : expertDeps.httpEnabled !== false
          const r = await runDailyExpert(cred, {
            getRpc: getExpertRpc,
            http: httpNow,
            httpAvailable: httpNow,
            logger,
            accountId: id,
            date: todayIsoDate(),
          })
          if (r.ok) anyOk = true
          if (r.ok && r.claimed) {
            claimedCount++
            logger?.info?.(
              `dsh-connect-lingxi: 专家对话任务完成 uid=${id}，+${r.reward} 智点（本次对话扣 ${r.cost ?? '?'}，通道 ${r.via ?? '?'}）`,
            )
          } else if (r.ok && r.skipped) {
            skippedCount++
          } else if (!r.ok) {
            failedCount++
            logger?.warn?.(`dsh-connect-lingxi: 专家对话任务未成功 uid=${id} — ${r.error}`)
          }
        } catch (e) {
          failedCount++
          logger?.warn?.(`dsh-connect-lingxi: 专家对话任务异常 uid=${account?.id ?? '?'} — ${e?.message ?? e}`)
        }
      }
      if (list.length > 1) {
        logger?.info?.(
          `dsh-connect-lingxi: 专家对话任务结束 — 共 ${list.length} 个账号：领取 ${claimedCount} 跳过 ${skippedCount} 失败 ${failedCount}`,
        )
      }
      // 全部失败且没有账号已领/已跳过 → 视为失败（稍后重试）
      if (claimedCount + skippedCount === 0 && failedCount > 0) anyOk = false
      return anyOk
    } finally {
      expertRunning = false
    }
  }

  /**
   * 浮动调度：每个 tick（每 15 秒）读配置 → 无浮动时「时间到达基准」就执行；
   * 有浮动时用 ~/.dsh/dsh-connect-lingxi.schedule.json 里当天的固定目标时刻。
   * 当天已经执行过（ranDate === 今天）就不再触发，等明天重新抽签。
   */
  const scheduleTick = (kind, cfg, runFn) => {
    if (kind === 'expert' && cfg.expertChat !== true) return
    if (kind === 'checkin' && cfg.enabled !== true) return
    const base = kind === 'expert' ? { hour: cfg.expertHour, minute: cfg.expertMinute } : { hour: cfg.hour, minute: cfg.minute }
    const nowMs = Date.now()
    const saved = readScheduleState().days?.[kind]
    let plan
    try {
      plan = planTick({ nowMs, base, jitter: cfg.jitter, saved, maxRetries: MAX_RETRIES })
    } catch (e) {
      logger?.warn?.(`dsh-connect-lingxi: 排程计算失败（${kind}）— ${e?.message ?? e}`)
      return
    }
    if (plan.fresh && plan.ev) {
      recordScheduleTarget(kind, plan.ev.date, plan.ev.targetAt)
      if (cfg.jitter?.jitterEnabled) {
        const secText = (sec) => {
          const h = Math.floor(sec / 3600)
          const m = Math.floor((sec % 3600) / 60)
          const s = Math.floor(sec % 60)
          const p = (n) => String(n).padStart(2, '0')
          return `${p(h)}:${p(m)}:${p(s)}`
        }
        logger?.info?.(
          `dsh-connect-lingxi: ${kind === 'expert' ? '专家对话' : '自动签到'} 今日目标时刻已抽签 = ${formatHMS(plan.ev.targetAt)}（基准 ${formatHMS(plan.ev.rawTargetAt)}，窗口 ${secText(plan.ev.win.lo)}–${secText(plan.ev.win.hi)}）`,
        )
      }
    }
    if (plan.action !== 'run') return
    const busy = kind === 'expert' ? expertRunning : running
    if (busy) return
    const ev = plan.ev
    logger?.info?.(
      `dsh-connect-lingxi: ${kind === 'expert' ? '专家对话任务' : '自动签到'} 开始执行（计划 ${formatHMS(saved?.date === ev.date && Number.isFinite(saved.targetAt) ? saved.targetAt : ev.targetAt)}，实际 ${formatHMS(nowMs)}${cfg.jitter?.jitterEnabled ? '，已启浮动' : ''}）`,
    )
    void runFn()
      .then((ok) => {
        if (ok === false) markScheduleRetry(kind, ev.date, Date.now() + RETRY_DELAY_MS)
        else markScheduleRan(kind, ev.date)
      })
      .catch(() => markScheduleRetry(kind, ev.date, Date.now() + RETRY_DELAY_MS))
  }

  /**
   * 两个**互相独立**的定时器（2026-12-24 起）：
   * - 自动签到：基准 `autoCheckInHour:autoCheckInMinute`（默认 00:05）
   * - 专家模式对话：基准 `autoExpertChatHour:autoExpertChatMinute`（默认 00:10）
   * 各自每 15 秒评估一次是否到了自己当天的目标时刻（开了浮动就是抽签后的那个时刻），
   * 互不阻塞、互不依赖；专家任务不再挂在签到 tick 后面，签到失败/变慢不影响它。
   */
  const checkinTick = async () => {
    const s = getSettings()
    if (!s.enabled) return
    scheduleTick('checkin', s, runCheckInNow)
  }
  const expertTick = async () => {
    const s = getSettings()
    if (s.expertChat !== true) return
    scheduleTick('expert', s, runExpertNow)
  }

  // 启动后先跑一次（补今天）：程序白天才开也不至于漏掉
  const bootCheckin = setTimeout(() => { void checkinTick() }, 5000)
  bootCheckin.unref?.()
  const bootExpert = setTimeout(() => { void expertTick() }, 7000)
  bootExpert.unref?.()
  const checkinTimer = setInterval(() => { void checkinTick() }, 15_000)
  checkinTimer.unref?.()
  const expertTimer = setInterval(() => { void expertTick() }, 15_000)
  expertTimer.unref?.()

  return () => {
    clearTimeout(bootCheckin)
    clearTimeout(bootExpert)
    clearInterval(checkinTimer)
    clearInterval(expertTimer)
    try {
      expertRpc?.dispose?.()
    } catch {
      /* 已停 */
    }
    expertRpc = null
  }
}

/**
 * 取这个账号在 WPS 侧的**显示名**。
 *
 * ## 接口（2026-12-12 实测）
 *
 * ```
 * GET https://lingxi.wps.cn/api/public/v1/account/profile
 * Cookie: kso_sid=…; wps_sid=…; uid=…
 * → { "data": { "id": "219197910", "name": "MZHZ", "corp_id": "0" }, "result": "ok" }
 * ```
 *
 * 名字在 `data.name`。
 *
 * ## 为什么不用 account.wps.cn/p/auth/check
 *
 * 那个接口**一直返回 403**：
 *
 * ```
 * {"result":"csrfRequire","msg":"非法访问（错误码：0x00018）"}
 * ```
 *
 * 它要 CSRF token，光有 cookie 不够。3.9.x 的登录流程里那段代码其实
 * 从来没成功过 —— 被 `catch` 静默吞掉，所以昵称一直是空的。
 *
 * `account/profile` 在灵犀自己的域名下，走的是灵犀的鉴权体系，
 * 带同样的三个 cookie 就能读，不需要 CSRF。
 *
 * ## 拿不到不算错
 *
 * 昵称是**展示用**的附加信息。接口挂了、字段缺失、网络超时 —— 都返回
 * `null`，让调用方退回显示 uid。不能因为拿不到名字就让账号不可用。
 *
 * @param {{kso_sid: string, wps_sid: string, uid: string}} cred
 * @returns {Promise<string|null>}
 */
async function fetchWpsNickname(cred) {
  if (!cred?.kso_sid || !cred?.wps_sid || !cred?.uid) return null
  try {
    const res = await fetch(`${LINGXI_BASE}/api/public/v1/account/profile`, {
      headers: {
        Cookie: `kso_sid=${cred.kso_sid}; wps_sid=${cred.wps_sid}; uid=${cred.uid}`,
        'User-Agent': 'Lingxi/1.3.41',
        'X-Client-Type': 'lingxi_claw',
        'X-Client-Lang': 'zh-CN',
        'X-Cc-Agent-Type': 'lingxi_claw',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return null
    const j = await res.json().catch(() => null)
    // 名字在 data.name；兼容几种可能的字段名
    const raw = j?.data?.name ?? j?.data?.nickname ?? j?.data?.nickName ?? j?.name
    const name = typeof raw === 'string' ? raw.trim() : ''
    return name || null
  } catch {
    return null
  }
}


/**
 * 打一次 `credits/balance` 判断凭据是否真的可用。
 *
 * 为什么不只看文件在不在：cookie 过期后文件依然存在、字段依然完整，
 * 只有真正发一次请求才知道。状态卡片上的「验证」按钮走这里。
 */
async function verifyCredential(cred) {
  if (!cred.ok) return { ok: false, error: cred.message }
  try {
    const res = await fetch(`${LINGXI_BASE}/api/public/v1/credits/balance`, {
      headers: {
        'User-Agent': 'Lingxi/1.3.41',
        Cookie: `kso_sid=${cred.kso_sid}; wps_sid=${cred.wps_sid}; uid=${cred.uid}`,
      },
      signal: AbortSignal.timeout(20000),
    })
    if (res.status === 401) return { ok: false, error: '登录态已过期，请重新扫码登录' }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` }
    const j = await res.json().catch(() => ({}))
    const enabled = j?.data?.enabled
    return { ok: true, creditsEnabled: enabled }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}

// ─────────────────────────────────────────────────────────────
// 账号连通性体检（2026-12-31，第 1 层：只读，不消耗智点）
// ─────────────────────────────────────────────────────────────

/** 体检会打的只读端点（全部 GET，不领奖、不写任何东西、不新建会话） */
const ACCOUNT_PROBE_PATHS = {
  balance: '/api/public/v1/credits/balance',
  growth: '/api/public/v1/growth_plan',
}
const ACCOUNT_PROBE_TIMEOUT_MS = 20000

/** HTTP 状态码 → 体检错误归类（纯函数；2xx 返回 null 表示不算错误） */
function classifyProbeHttpStatus(status) {
  if (status === 401) return { kind: 'expired', message: '登录态已过期，请重新扫码登录' }
  if (status === 403) return { kind: 'forbidden', message: '被上游拒绝（HTTP 403），账号可能被限制访问' }
  if (status === 429) return { kind: 'rate_limited', message: '请求过于频繁（HTTP 429），稍后再试' }
  if (status >= 500) return { kind: 'upstream', message: `上游服务器异常（HTTP ${status}）` }
  if (status >= 400) return { kind: 'http', message: `上游返回 HTTP ${status}` }
  return null
}

/** 抛出的异常 → 体检错误归类（纯函数） */
function classifyProbeException(e) {
  const name = String(e?.name ?? '')
  const msg = String(e?.message ?? e)
  const code = String(e?.cause?.code ?? e?.code ?? '')
  if (name === 'TimeoutError' || name === 'AbortError' || /timeout|aborted/i.test(msg)) {
    return { kind: 'timeout', message: `请求超时（${Math.round(ACCOUNT_PROBE_TIMEOUT_MS / 1000)} 秒内没有响应）` }
  }
  if (code || /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|network|socket/i.test(msg)) {
    return { kind: 'network', message: `网络不通${code ? `（${code}）` : ''}：${msg}` }
  }
  return { kind: 'error', message: msg }
}

/**
 * 从成长计划原始响应（`GET /api/public/v1/growth_plan` 的 `data`）算体检摘要素。
 * 口径同官方客户端 pendingClaimCount：login_reward + tasks 里 claimable 的都算；
 * 每个里程碑 nodes ∪ pending_rewards 里 claimable 且带 period_key 的按 period_key 去重。
 * 形状不符返回 null。
 */
function summarizeGrowthPlanProbe(data) {
  if (!data || typeof data !== 'object') return null
  const login = Array.isArray(data.login_reward) ? data.login_reward : null
  const tasks = Array.isArray(data.tasks) ? data.tasks : null
  const milestones = Array.isArray(data.milestones) ? data.milestones : null
  if (!login || !tasks || !milestones) return null
  let claimable = 0
  for (const r of login) if (r && r.status === 'claimable') claimable += 1
  for (const t of tasks) if (t && t.status === 'claimable') claimable += 1
  for (const m of milestones) {
    const keys = new Set()
    const all = [...(Array.isArray(m?.nodes) ? m.nodes : []), ...(Array.isArray(m?.pending_rewards) ? m.pending_rewards : [])]
    for (const nd of all) if (nd && nd.status === 'claimable' && nd.period_key) keys.add(String(nd.period_key))
    claimable += keys.size
  }
  const lr = login.find((x) => x && x.task_key === 'daily_check_in') ?? login[0] ?? null
  const ms = milestones[0] ?? null
  const rawTier = lr?.current_reward_tier ?? ms?.current_reward_tier ?? ''
  const tier = rawTier === 'subscriber' ? 'subscriber' : rawTier === 'free' ? 'free' : ''
  return {
    tier,
    claimable,
    todaySigned: lr?.status === 'claimed',
    consecutiveDays: Number(ms?.consecutive_days ?? 0) || 0,
    todayCompleted: ms?.today_completed === true,
  }
}

/**
 * 单个账号的只读连通性体检。
 *
 * 依次打两个只读 GET（串行，避免对上游突发）：
 *   1) `/api/public/v1/credits/balance` —— 凭据 / 网络 / 上游是否正常 + 余额
 *   2) `/api/public/v1/growth_plan`      —— 成长计划接口是否正常 + 档位 / 可领数 / 连续天数
 *
 * 全程只读：不领奖、不改凭据、不写任何文件、不新建会话、不消耗智点。
 * 任何一步失败都如实归类成结果行（不抛异常）。
 *
 * @param {object} cred 账号凭据（credentialFromAccount 的形状）
 * @param {{fetchImpl?:Function, now?:()=>number, timeoutMs?:number, base?:string, headers?:object}} [opts]
 * @returns {Promise<{ok:boolean, kind:string, summary:string, totalMs:number, checkedAt:number, checks:Array<object>, balance:number|null, tier:string, claimable:number|null, consecutiveDays:number|null}>}
 */
async function probeAccountHealth(cred, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch
  const now = opts.now ?? Date.now
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : ACCOUNT_PROBE_TIMEOUT_MS
  const base = String(opts.base ?? LINGXI_BASE).replace(/\/$/, '')
  const headers = opts.headers ?? accountHeaders(cred)
  const startedAt = now()
  const checks = []

  const fail = (id, label, t0, info, extra) => {
    const c = { id, label, ok: false, ms: Math.max(0, now() - t0), kind: info.kind, message: info.message, ...extra }
    checks.push(c)
    return c
  }

  const runStep = async (id, label, path, parse) => {
    const t0 = now()
    let res
    try {
      res = await fetchImpl(base + path, { headers, signal: AbortSignal.timeout(timeoutMs) })
    } catch (e) {
      return fail(id, label, t0, classifyProbeException(e))
    }
    let text = ''
    try {
      text = await res.text()
    } catch (e) {
      return fail(id, label, t0, classifyProbeException(e))
    }
    if (!res.ok) {
      const info = classifyProbeHttpStatus(res.status) ?? { kind: 'http', message: `上游返回 HTTP ${res.status}` }
      let hint = ''
      try {
        const j = text ? JSON.parse(text) : null
        hint = String(j?.hint ?? j?.msg ?? '')
      } catch {}
      return fail(id, label, t0, { kind: info.kind, message: hint ? `${info.message}（${hint}）` : info.message }, { status: res.status })
    }
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {}
    if (!json || typeof json !== 'object') {
      return fail(id, label, t0, { kind: 'bad_body', message: '上游返回的不是合法 JSON' }, { status: res.status })
    }
    if (json.result !== undefined && json.result !== 'ok') {
      return fail(id, label, t0, { kind: 'upstream', message: `上游返回失败：${String(json.hint ?? json.msg ?? json.result)}` }, { status: res.status })
    }
    const parsed = parse(json)
    if (!parsed.ok) {
      return fail(id, label, t0, parsed, { status: res.status })
    }
    const c = { id, label, ok: true, ms: Math.max(0, now() - t0), kind: 'ok', message: '', status: res.status, ...parsed.fields }
    checks.push(c)
    return c
  }

  // 1) 余额接口：凭证是否有效 + 网络 + 上游是否正常
  const balanceCheck = await runStep('balance', '余额接口', ACCOUNT_PROBE_PATHS.balance, (json) => {
    const d = json.data ?? {}
    if (!d || typeof d !== 'object' || d.total_balance === undefined) {
      return { ok: false, kind: 'bad_body', message: '余额接口返回里没有 total_balance' }
    }
    return { ok: true, fields: { balance: Number(d.total_balance ?? 0), creditsEnabled: d.enabled === true } }
  })

  // 2) 成长计划接口：同一 cookie 能不能读到成长计划（档位 / 可领数 / 连续天数）。
  // 凭据级失败（过期 / 被拒）就不再打第二个接口了 —— 省一次无意义的请求。
  let growthCheck
  if (!balanceCheck.ok && (balanceCheck.kind === 'expired' || balanceCheck.kind === 'forbidden')) {
    growthCheck = { id: 'growth', label: '成长计划', ok: false, ms: 0, kind: 'skipped', message: '凭据不可用，未继续检查' }
    checks.push(growthCheck)
  } else {
    growthCheck = await runStep('growth', '成长计划', ACCOUNT_PROBE_PATHS.growth, (json) => {
      const sum = summarizeGrowthPlanProbe(json.data ?? {})
      if (!sum) return { ok: false, kind: 'bad_body', message: '成长计划接口返回形状不符合预期（未开放或接口变更）' }
      return { ok: true, fields: sum }
    })
  }

  const ok = balanceCheck.ok && growthCheck.ok
  const balance = balanceCheck.ok ? balanceCheck.balance : null
  const tier = growthCheck.ok ? growthCheck.tier : ''
  const claimable = growthCheck.ok ? growthCheck.claimable : null
  const consecutiveDays = growthCheck.ok ? growthCheck.consecutiveDays : null

  let summary
  if (ok) {
    const tierLabel = tier === 'subscriber' ? '订阅用户' : tier === 'free' ? '体验版' : '档位未知'
    summary = `正常 · 余额 ${balance} 智点 · ${tierLabel}，可领 ${claimable} 项`
  } else if (!balanceCheck.ok && (balanceCheck.kind === 'expired' || balanceCheck.kind === 'forbidden')) {
    summary = balanceCheck.message
  } else if (!balanceCheck.ok && !growthCheck.ok && balanceCheck.kind === growthCheck.kind) {
    summary = balanceCheck.message
  } else if (!balanceCheck.ok) {
    summary = `余额接口异常：${balanceCheck.message}`
  } else {
    summary = `余额接口正常（${balance} 智点）；成长计划异常：${growthCheck.message}`
  }
  const firstFail = checks.find((c) => !c.ok)
  return {
    ok,
    kind: ok ? 'ok' : firstFail ? firstFail.kind : 'error',
    summary,
    totalMs: Math.max(0, now() - startedAt),
    checkedAt: now(),
    checks,
    balance,
    tier,
    claimable,
    consecutiveDays,
  }
}

// ─────────────────────────────────────────────────────────────
// provider / adapter
// ─────────────────────────────────────────────────────────────

/**
 * pi-ai 的 auth 契约：本路由只认 shim secret，不走 pi-ai 的凭据生命周期。
 * 每个 ambient 问题都答「没存过、没设过」。
 */
const INERT_AUTH = {
  credentials: {
    async read() {},
    async list() {
      return []
    },
    async modify() {
      throw new Error('dsh-connect-lingxi: 本路由没有 pi-ai 凭据生命周期')
    },
    async delete() {
      throw new Error('dsh-connect-lingxi: 本路由没有 pi-ai 凭据生命周期')
    },
  },
  // DSH 0.4 的 pi-ai 1.11 会从 auth.authContext 读环境变量 / 探测文件（默认走宿主进程）。
  // 本路由只认 loopback shim 的 token，明确给出惰性实现，避免去翻宿主环境。
  authContext: {
    async env() {
      return undefined
    },
    async fileExists() {
      return false
    },
  },
}

/**
 * 普通通道（免费 `lingxi`）的模型描述符。
 *
 * `reasoning: true` + `thinkingLevelMap` 要声明，DSH 才会给这个模型显示思考档位，
 * 用户才能在 UI 上开关思考。但免费通道上游只有 `thinking: enabled/auto/disabled`
 * 三态开关，没有上游档位，所以这里只保留插件原有的两态：
 *
 *   off  → body.thinking = 'disabled'
 *   high → body.thinking = 'enabled'（真正的 `reasoning` 流）
 *
 * 其余 DSH 认识的档位必须显式写 `null` —— DSH 的 `getSupportedThinkingLevels`
 * 只把 `null` 当「不支持」，键留空（`undefined`）会让 `minimal/low/medium` 全部漏进
 * 模型选择器，变成上游不存在的假档位。见 `lib/thinking-levels.js`。
 */

/**
 * 图片输入是否可用。
 *
 * 由 `apply()` 在启动时探测宿主是否提供 `attachments` 服务，写入这里。
 * `toPiModel` / `toRpcPiModel` 是模块级函数，拿不到 apply 内的闭包，所以用这个。
 *
 * 默认 `false`：宁可先不声明 image，也不要声明了却因为拿不到附件服务而
 * 让每个含图请求整轮失败。
 */
let lingxiImageInputSupported = false
function toPiModel(baseUrl) {
  return {
    id: LINGXI_MODEL_ID,
    name: LINGXI_MODEL_NAME,
    api: 'openai-completions',
    provider: LINGXI_PROVIDER,
    baseUrl,
    input: lingxiImageInputSupported ? ['text', 'image'] : ['text'],
    contextWindow: LINGXI_CONTEXT_WINDOW,
    maxTokens: LINGXI_MAX_TOKENS,
    reasoning: true,
    thinkingLevelMap: { ...TWO_STATE_THINKING_LEVEL_MAP },
    compat: { supportsReasoningEffort: true },
    // pi-ai 的 calculateCost() 会读 model.cost.tiers；模型对象缺 cost 时
    // 会抛 TypeError: Cannot read properties of undefined (reading 'tiers')，
    // 整轮对话直接失败。这里给一个零价占位。
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tiers: [] },
  }
}

/**
 * 模型的「输出预留」token 数（给 DSH 的 `maxTokens`）。
 *
 * ## 为什么要收紧，不能直接用上游 max_new_tokens
 *
 * DSH 的 `compaction-basic` 用这个公式决定何时压缩：
 *
 * ```
 * thresholdTokens = floor(min(W × 0.8, W − O − B))
 * ```
 *
 * `O` 就是这里返回的值（输出预留），`B` 是固定的 65536 headroom。
 *
 * 上游给的 `max_new_tokens` 是「这个模型单次最多能吐多少」，
 * 有些模型它等于甚至超过整个上下文窗口：
 *
 * | 模型 | W | 上游 max_new_tokens |
 * |---|---:|---:|
 * | kimi-k3 / kimi-k3.1-pro | 1048576 | **1048576** |
 * | doubao_seed_2_1_pro | 262144 | **262144** |
 *
 * 直接拿来当 `O`，`W − O − B` 就是负数，DSH 判定「没有压力预算」，
 * 抛 `TargetPressureConfigError`，该模型根本用不了。
 *
 * ## 取值规则
 *
 * ```
 * O = min(上游 max_new_tokens, W × 0.25)      —— 上游给了有效值
 * O = min(8192, W × 0.25)                     —— 上游缺失/无效
 * ```
 *
 * - **上限 W×0.25**：保证 `W − O − B` 至少还剩 `W×0.75 − 65536`。
 *   1M 窗口 → O 最多 262144，阈值 720896。
 * - **上游缺失时才用 8192**，而且同样受 `W×0.25` 限制
 *   （窗口 20000 时只能给 5000）。
 *
 * ⚠️ 不设「最低 8192」的强制下限：上游明确说「这个模型单次最多吐 5000」，
 * 抬到 8192 等于替它吹牛 —— DSH 会按 8192 预留，实际请求却吐不出来。
 * 上游给的小值要尊重。
 *
 * ## 会不会削弱长输出能力
 *
 * 基本不会。DSH 发请求时是：
 *
 * ```js
 * max_tokens: clampMaxTokensToContext(model, context, options?.maxTokens ?? model.maxTokens)
 * ```
 *
 * 也就是说 `model.maxTokens` 只是**默认值**：
 * - 请求显式指定 maxTokens → 用指定的，这里改不到
 * - 没指定 → 用这个默认值，而且还会被 DSH 按「窗口 − 已用输入」再 clamp 一次
 *
 * 所以它主要影响「没指定输出上限、且窗口还很空」的场景，那种场景
 * 本来也不需要几十万 token 的输出。
 *
 * @param {number} contextWindow 模型上下文窗口（token）
 * @param {number|undefined|null} upstreamMaxNewTokens 上游声明的单次最大输出
 * @returns {number} 给 DSH 的输出预留
 */
function toRpcPiModel(model, baseUrl) {
  const key = model.model_name
  /**
   * 思考档位（2026-12-26 改）：
   *
   * 上游（HTTP `/sessions/plans` 与 RPC `model/list`）给内置模型的 `reasoning_efforts`
   * 只有两种形态：`['low','high','max']`，或没有该字段。官方灵犀客户端内置模型也只
   * 渲染这三档（低/高/超高），没有字段的模型不显示档位。
   *
   * DSH 的 `getSupportedThinkingLevels` 只把 `thinkingLevelMap` 里值为 `null` 的档位
   * 隐藏；未写的键是 `undefined`，`off/minimal/low/medium/high` 都会被当成支持。
   * 所以这里用 thinkingLevelMetaFor 把 7 个档位全部显式写出：上游声明过的映射为自身、
   * 其余写 null；上游没有声明任何档位时 `reasoning: false`（不显示档位菜单，思考文本
   * 照常显示 —— pi-ai 与 DSH 的 reasoning 块组装都不看 `model.reasoning`）。
   */
  const thinkingMeta = thinkingLevelMetaFor(model.reasoning_efforts)
  const ctxWindow = model.max_context_tokens || LINGXI_CONTEXT_WINDOW

  return {
    id: key,
    name: model.name ? `${model.name}` : key,
    api: 'openai-completions',
    provider: LINGXI_RPC_PROVIDER,
    baseUrl,
    /**
     * ⚠️ 恒为 `['text']`，**不声明 image**，即使 model/list 里
     * `support_multimodal: true`。我们的适配器没有 `resolveAttachments`，
     * 一旦消息里出现图片，pi-ai 会抛
     * 「pi-ai image input requires the durable attachment service」整轮失败。
     * （`toPiModel` 也是同样的取舍，那边注释有完整踩坑记录。）
     */
    input: lingxiImageInputSupported ? ['text', 'image'] : ['text'],
    // 上游给的真实上下文（可到 1048576）；不封顶，交给 DSH 的 compaction 决定何时压缩
    contextWindow: ctxWindow,
    // 输出预留按窗口比例收紧，见 outputReserveOf 的注释
    maxTokens: outputReserveOf(ctxWindow, model.max_new_tokens),
    /**
     * 思考能力元数据（2026-12-26 改）：由上游 `reasoning_efforts` 决定。
     *
     * - 声明了档位的模型：`reasoning: true` + `thinkingLevelMap` 只包含上游给的那几档
     *   （当前是 low/high/max），其余 DSH 档位显式为 null，选择器不会再出现
     *   minimal/medium 这类上游不存在的假档位。
     * - 没有 `reasoning_efforts` 的模型（`pro` / `max` / `mimo-v2.6-pro` / `hy4` /
     *   `hy4-flash` 等）：`reasoning: false`，DSH 不显示档位菜单。
     *
     * 它们照样吐 `c_reasoning` 思考流（实测 pro 有 34–217 字符思考）。思考块仍然
     * 正常显示：pi-ai 解析 `reasoning_content` 生成 thinking 事件、DSH 组装
     * reasoning 块都不检查 `model.reasoning`；这个字段只影响「能不能选档位」。
     * 不能反过来给它们编一个 `high` 假档位 —— DSH 要求 `reasoning: true` 的模型
     * 必须有非空 efforts 列表，编出来就是上游不存在的档位。
     */
    reasoning: thinkingMeta.reasoning,
    thinkingLevelMap: thinkingMeta.thinkingLevelMap,
    compat: { supportsReasoningEffort: thinkingMeta.reasoning },
    // pi-ai calculateCost() 读 model.cost.tiers，缺 cost 会崩整轮
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tiers: [] },
  }
}

/**
 * RPC 通道的模型目录：静态兜底 + 异步真实刷新。
 *
 * `getModels()` 是同步契约，不能 await，所以先发布兜底表，
 * `refresh()` 在后台拉 `model/list` 并替换。
 */
/**
 * 通用模型目录：静态兜底 + 异步真实刷新 + 启用过滤。
 *
 * ## 为什么要抽成通用（3.1.1 修的真 bug）
 *
 * 原来只有 `createRpcCatalog`，HTTP 通道**借用**了它。后果：
 *
 * - RPC 默认关闭（3.1.0 起）后 `rpcCatalog.refresh()` 再也不被调用
 *   （只有 `rpc` 存在时才刷），HTTP 通道的模型目录永远停在兜底表
 * - 用户在设置里改的启用选择作用于同一份目录，但那份目录没被刷过
 *   → 表现就是「HTTP 通道只有一个模型可选」+「设置页改不了启用选择」
 *
 * 两条通道的模型来源本来就不同（RPC 走 app-server `model/list`，
 * HTTP 走 `/sessions/plans` 还带倍率），不该共用一份。
 *
 * @param {object} opts
 * @param {() => Promise<Array>} opts.loader  拉真实目录（返回空数组表示失败）
 * @param {Array} opts.fallback               兜底表
 * @param {object} opts.logger
 * @param {() => string[]|undefined} opts.getEnabledIds
 * @param {string} opts.label                 日志用（'RPC' / 'HTTP'）
 */
function createModelCatalog({ loader, fallback, logger, getEnabledIds = () => undefined, label = 'model' }) {
  let models = fallback
  let lastError = null
  /**
   * 目录刷新是否**成功过**。三个状态必须分开，否则界面会误报：
   *
   * | 状态 | lastError | refreshedOnce |
   * |---|---|---|
   * | 还没尝试过（刚启动） | null | false |
   * | 成功过 | null | true |
   * | 失败过 | 错误文本 | false/true |
   */
  let refreshedOnce = false

  return {
    /** 已过滤的模型（provider 发布用）。返回空数组表示「这条 provider 不该发布」 */
    models: () => filterRpcModels(models, resolveSelection(getEnabledIds()).rpc),
    /** 未过滤的全量（设置卡片展示用） */
    allModels: () => models,
    lastError: () => lastError,
    refreshedOnce: () => refreshedOnce,
    /** 热启用新客户端前重置诊断状态，避免沿用上一个实例的「已失败/已成功」记录 */
    resetStatus() {
      lastError = null
      refreshedOnce = false
    },
    async refresh() {
      try {
        const list = await loader()
        if (Array.isArray(list) && list.length > 0) {
          models = list
          lastError = null
          refreshedOnce = true
        } else {
          lastError = '上游返回空列表'
        }
        return models
      } catch (e) {
        lastError = String(e?.message ?? e)
        logger?.warn?.(`dsh-connect-lingxi: ${label} 模型目录刷新失败 — ${lastError}`)
        return models
      }
    },
  }
}

/**
 * RPC 通道的模型目录（保留原签名，内部走通用实现）。
 *
 * @param {() => object|null} getRpc
 * @param {object} logger
 * @param {() => string[]|undefined} getEnabledIds 现读启用列表（设置改了要立刻生效）
 */
function createRpcCatalog(getRpc, logger, getEnabledIds = () => undefined) {
  return createModelCatalog({
    loader: async () => {
      const rpc = getRpc()
      if (!rpc) return []
      return rpc.listModels({ force: true })
    },
    fallback: RPC_FALLBACK_MODELS,
    logger,
    getEnabledIds,
    label: 'RPC',
  })
}

/**
 * 组装 HTTP agent 通道的 provider。
 *
 * 和 `createRpcProviderBundle` 几乎一样 —— 它们共用同一个模型目录（都是灵犀的
 * 真模型，列表一致），区别只在 **shim 上的路径前缀**：
 *
 * - RPC  → `/v1-rpc` → `handleRpcChat`（app-server，提示词模拟工具）
 * - HTTP → `/v1-http` → `handleHttpChat`（纯 HTTP，原生 tool_calls）
 *
 * 为什么分成两个 provider 而不是一个带开关：DSH 的模型选择器按 provider 分组，
 * 用户能一眼看出「这条是原生的、那条是模拟的」，出问题时也好对比。
 */
function createHttpProviderBundle(shim, catalog, options = {}) {
  /** HTTP 通道是否启用（现读 cfgRef.current，热切换后无需重新注册 provider） */
  const isChannelEnabled = options.isEnabled ?? (() => true)
  const buildModels = () => {
    // 和 RPC provider 一样：通道关闭时返回空数组，DSH 的模型选择器会过滤掉空分组
    if (!isChannelEnabled()) return []
    const baseUrl = shim.baseUrl()
    const list = catalog.models()
    if (list.length === 0) return []
    const prefix = (baseUrl ?? 'http://127.0.0.1:1/v1').replace(/\/v1$/, LINGXI_HTTP_PATH_PREFIX)
    return list.map((m) => toRpcPiModel(m, prefix))
  }

  return {
    ...createProvider({
      id: LINGXI_HTTP_PROVIDER,
      name: LINGXI_HTTP_DISPLAY_NAME,
      auth: {
        apiKey: {
          name: '灵犀 loopback shim secret',
          async resolve({ credential }) {
            const key = credential?.key
            return key === undefined || key.length === 0
              ? undefined
              : { auth: { apiKey: key }, source: 'Lingxi HTTP' }
          },
        },
      },
      models: buildModels(),
      api: creditHeaderApi(),
    }),
    getModels: buildModels,
  }
}

function createRpcProviderBundle(shim, catalog, options = {}) {
  /**
   * RPC 通道是否启用（现读，设置改了立即生效）。
   *
   * 缺省 `() => true` 是为了让调用方不传时行为与旧版一致 —— 但实际调用点
   * 一定会传，见 apply() 里的说明。
   */
  const isChannelEnabled = options.isEnabled ?? (() => true)

  const buildModels = () => {
    /**
     * ## 通道关闭时不发布任何模型（2026-12-02 修）
     *
     * ### 原来的 bug
     *
     * `lingxi-rpc` 的 provider 是**无条件注册**的（3.1.2 为了修
     * 「Unknown provider: lingxi-rpc」—— RPC 关掉后旧会话整轮崩溃）。
     * 但注册的同时它还把 `httpCatalog` 的模型原样发布出去，
     * 于是用户在模型选择器里看到**同一个模型出现两次**：
     * 一次来自 `lingxi-http`，一次来自 `lingxi-rpc`。
     *
     * 更糟的是**首次安装**：`enabledModelIds` 从未配置时
     * `resolveSelection` 返回 `{all:true}`，RPC 侧发布全部 14 个模型 ——
     * 新用户装完看到 28 个条目，14 个是重复的。
     *
     * ### 为什么返回 `[]` 就够
     *
     * DSH 组装模型选择器时会过滤空分组：
     *
     * ```js
     * options: groups.filter((group) => group.options.length > 0)
     * ```
     *
     * （见 `LlmRuntime` 的 configurable-providers 组装逻辑）
     *
     * 所以 `models()` 返回空数组 → `lingxi-rpc` 这一组在选择器里**完全消失**，
     * 不会留一个空壳分组。
     *
     * ### 旧会话为什么不受影响
     *
     * **注册 provider** 和 **发布模型** 是两件事：
     * - provider 仍注册 → `routes` 里有 `lingxi-rpc` → 旧会话的 route 能解析
     * - 请求打到 shim 的 `/v1-rpc/chat/completions` → 转发到 `handleHttpChat`
     *
     * 所以旧会话照常工作，只是底层走 HTTP 通道。
     *
     * ⚠️ 不能改成「通道关就不注册 provider」—— 那会复活 3.1.2 修掉的
     * `Unknown provider` 崩溃。
     */
    if (!isChannelEnabled()) return []

    const baseUrl = shim.baseUrl()
    // ⚠️ 这里**不能再兜底成 RPC_FALLBACK_MODELS**。
    //
    // 旧代码是 `list.length > 0 ? list : RPC_FALLBACK_MODELS`，那会让「用户在设置里
    // 只勾了免费通道 → RPC 侧一个都不要」被兜底成「全部 14 个」。空列表必须
    // 原样传出去，DSH 才会真的不显示这条 provider 的模型。
    const list = catalog.models()
    if (list.length === 0) return []
    const prefix = (baseUrl ?? 'http://127.0.0.1:1/v1').replace(/\/v1$/, LINGXI_RPC_PATH_PREFIX)
    return list.map((m) => toRpcPiModel(m, prefix))
  }

  return {
    ...createProvider({
      id: LINGXI_RPC_PROVIDER,
      name: LINGXI_RPC_DISPLAY_NAME,
      auth: {
        apiKey: {
          name: '灵犀 loopback shim secret',
          async resolve({ credential }) {
            const key = credential?.key
            return key === undefined || key.length === 0
              ? undefined
              : { auth: { apiKey: key }, source: 'Lingxi RPC' }
          },
        },
      },
      models: buildModels(),
      api: creditHeaderApi(),
    }),
    getModels: buildModels,
  }
}

/**
 * 组装免费通道的 provider（照 workbuddy 的 `createWorkBuddyAdapter`）。
 *
 * `getModels()` 每次现读 `shim.baseUrl()`：端口落定后第一次快照自然带上
 * 正确端口，之前的快照不会被缓存住。
 */
/**
 * 组装免费通道的 provider（照 workbuddy 的 `createWorkBuddyAdapter`）。
 *
 * `getModels()` 每次现读 `shim.baseUrl()` 与**统一选择池**：端口落定后第一次
 * 快照自然带上正确端口；用户在设置里取消勾选 `lingxi` 后这里会返回空数组，
 * DSH 的模型选择器随即不再显示它。
 *
 * @param {object} shim
 * @param {() => string[]|undefined} getEnabledIds 统一选择池的勾选
 */
function createProviderBundle(shim, getEnabledIds = () => undefined) {
  const buildModels = () => {
    // 池里没勾这个模型 → 返回空数组，provider 仍在但无模型可选
    const sel = resolveSelection(getEnabledIds())
    if (!sel.free) return []
    const baseUrl = shim.baseUrl()
    // 端口未落定时给一个不可达的占位；getModels 会在落定后被再次调用
    return [toPiModel(baseUrl ?? 'http://127.0.0.1:1/v1')]
  }

  return {
    ...createProvider({
      id: LINGXI_PROVIDER,
      name: LINGXI_DISPLAY_NAME,
      auth: {
        apiKey: {
          name: '灵犀 loopback shim secret',
          async resolve({ credential }) {
            const key = credential?.key
            return key === undefined || key.length === 0
              ? undefined
              : { auth: { apiKey: key }, source: 'Lingxi' }
          },
        },
      },
      models: buildModels(),
      api: creditHeaderApi(),
    }),
    getModels: buildModels,
  }
}

export function apply(ctx, config) {
  const cfg = config ?? {}
  /**
   * 配置的**实时视图**，且已经叠上插件自己的设置文件。
   *
   * 宿主在用户改设置后可能会原地 mutate 传进来的 `config` 对象（也可能换一个新
   * 对象再回调）。用 `cfgRef.current` 读同一个对象引用，两边都能跟上：
   * 原地 mutate 时 `cfg` 本身就是最新的；换对象时宿主会重新 apply。
   *
   * 再叠一层 `withStoredSettings`：设置卡片保存的勾选写到插件自己的文件里
   * （宿主的 `settings.mutate` 路径在本插件上不可靠，见 settingsFilePath 注释），
   * 文件优先级高于 Loader config。
   *
   * 只用于「必须立刻生效」的字段（`enabledModelIds`），其余字段仍在 apply
   * 时快照 —— 那些改完本来就要重启才有意义。
   */
  const cfgRef = { current: { ...cfg, ...withStoredSettings(cfg) } }
  const credPath = cfg.credentialFile || defaultCredentialFile()
  /** 灵犀数据目录：cowork 会话记录（真实 token / 思考过程）存在这下面 */
  const lingxiHome = cfg.lingxiHome || defaultLingxiHome()
  const verbose = cfg.verbose === true
  const maxSystemChars = cfg.maxSystemChars ?? 4000
  const maxHistoryTurns = cfg.maxHistoryTurns ?? 6
  const logger = ctx.logger ?? console

  let credential = loadCredential(credPath)
  if (!credential.ok) {
    logger.warn?.(`dsh-connect-lingxi: ${credential.message}`)
  } else if (verbose) {
    logger.info?.(`dsh-connect-lingxi: 凭据就绪 uid=${credential.uid}（采集于 ${credential.capturedAt ?? '未知'}）`)
  }

  /**
   * 凭据读取器：**带缓存，但缓存会失效**。
   *
   * 为什么不只在 apply 期读一次：kso_sid 约 3 天过期，用户重跑 refresh 脚本后
   * 不该被迫重启 DSH。这里按文件 mtime 判断 —— 文件变了就重读，没变就用缓存
   * （避免每个请求都打一次磁盘 + JSON.parse）。
   *
   * 为什么不在每个请求都无条件重读：请求热路径上多一次 readFileSync + parse，
   * 而这个插件是纯对话通道，文件几乎从不变化。mtime 比较是 1 次 stat，足够轻。
   */
  let cachedMtimeMs = (() => {
    try {
      return existsSync(credPath) ? statSync(credPath).mtimeMs : 0
    } catch {
      return 0
    }
  })()

  /**
   * 当前生效的凭据（**带缓存**）。
   *
   * ## 缓存策略
   *
   * 用文件 mtime 判断要不要重读 —— 扫码登录、导入、refresh 脚本都会改这个
   * 文件，mtime 一变就重读，不用重启 DSH。
   *
   * ## 多账号切换（2026-12-12）
   *
   * 切换账号只改文件里的 `activeId`，文件内容变了但**凭据字段可能一字未动**
   * （比如两个号的 cookie 恰好都在）。所以除了 mtime，还要比对 `accountId`：
   *
   * - mtime 变了 → 重读（老逻辑）
   * - mtime 没变但 activeId 与缓存的不一致 → 也要重读
   *
   * 第二条是必需的：同毫秒内完成「切换 → 发请求」时，mtime 可能因为文件系统
   * 精度而相同，只靠 mtime 会拿旧账号去请求 —— 那是**串号**，比报错更糟。
   *
   * 实现上不额外 stat 一次文件，而是让 `loadCredential` 每次都读（它本来
   * 就要读文件才知道 activeId）。代价是每次调用多一次 JSON.parse，收益是
   * 不会串号。对一个本地小文件来说这个代价可以忽略。
   */
  function currentCredential() {
    let mtimeMs = 0
    try {
      mtimeMs = existsSync(credPath) ? statSync(credPath).mtimeMs : 0
    } catch {
      mtimeMs = 0
    }
    if (mtimeMs === 0) {
      // 文件消失：把缓存也清掉，避免继续用已经删掉的凭据
      if (credential.ok) {
        credential = loadCredential(credPath)
        logger.warn?.(`dsh-connect-lingxi: ${credential.message}`)
      }
      cachedMtimeMs = 0
      return credential
    }

    const fresh = loadCredential(credPath)
    /**
     * 什么时候采用新读到的值：
     * - mtime 变了（文件被外部改过）
     * - 或者 activeId 变了（用户切换了账号）
     *
     * 两者都不满足时沿用缓存，省掉重复赋值与日志噪音。
     */
    const activeChanged = fresh.ok && credential.ok && fresh.accountId !== credential.accountId
    if (mtimeMs !== cachedMtimeMs || activeChanged) {
      if (fresh.ok) {
        credential = fresh
        cachedMtimeMs = mtimeMs
        if (activeChanged) {
          logger.info?.(
            `dsh-connect-lingxi: 已切换账号 → uid=${fresh.uid}${fresh.nickname ? `（${fresh.nickname}）` : ''}`,
          )
        } else {
          logger.info?.(`dsh-connect-lingxi: 凭据已刷新 uid=${fresh.uid}`)
        }
      } else {
        logger.warn?.(`dsh-connect-lingxi: 凭据重读失败，沿用上一份 —— ${fresh.message}`)
      }
    }
    return credential
  }

  /**
   * 强制清掉凭据缓存，让下一次 `currentCredential()` 重新读文件。
   *
   * 账号切换 / 移除 / 改名后调它。虽然上面的 activeId 比对已经能兜住，
   * 但显式清缓存更直接 —— 而且切换后如果**马上**要读 uid 做别的事，
   * 不用等一次完整请求周期。
   */
  function invalidateCredentialCache() {
    cachedMtimeMs = 0
  }

  const upstream = createUpstream(currentCredential, logger)

  // ── 通道运行时（热切换）──
  //
  // 依赖本机装了灵犀的 RPC 客户端与 HTTP 客户端都由 createChannelHotSwitch 管理：
  //   - 开关的当前值在 cfgRef.current；启用/停用由 applyChannelPatch() 即时应用到实例；
  //   - 停用时有在途请求的旧客户端会等最后一个请求结束后才释放，不打断正在进行的回合；
  //   - 目录（catalog）只负责模型列表；provider 通过 isEnabled() 现读 cfgRef.current。
  //
  // ⚠️ `rpcEnabled` 必须用 `=== true`：schema 默认 false，但实测 cfg 不保证经过 schema
  //    填充默认值，缺省是 undefined。用 `!== false` 会把 RPC 意外开启、模型重复两遍。
  //    其余字段（toolsEnabled / httpEnabled）默认 true，保持 `!== false` 语义。
  /** 供 provider / shim / 诊断共用：当前 HTTP 客户端（停用时 null） */
  let channels = null
  /**
   * 启用列表**现读**而不是快照：设置页改勾选后宿主会 mutate 配置并重新广播。
   */
  const rpcCatalog = createRpcCatalog(
    () => channels?.rpc?.() ?? null,
    logger,
    () => effectiveEnabledIds(cfgRef.current),
  )

  /**
   * HTTP 通道的模型目录（**独立**，不借用 rpcCatalog）。
   *
   * 以前 HTTP 借用 rpcCatalog，RPC 降为默认关闭后 rpcCatalog.refresh() 不再被调用，
   * 目录永远停在兜底表。现在两条通道各刷各的 catalog；HTTP 的 loader 现取当前客户端，
   * 停用时返回 []（refresh 内部接住异常/空列表，不抛到外面）。
   */
  const httpCatalog = createModelCatalog({
    loader: async () => {
      const client = channels?.http?.() ?? null
      if (!client) return []
      return client.listModels()
    },
    /**
     * 兜底表：和 RPC 共用同一批真实模型（手动抄的，上游加模型时会过时，
     * 但真实目录一旦拉到就会覆盖它）。
     */
    fallback: RPC_FALLBACK_MODELS,
    logger,
    getEnabledIds: () => effectiveEnabledIds(cfgRef.current),
    label: 'HTTP',
  })

  /**
   * 客户端构造器（只在启用时按需调用；RPC 构造本身不启动子进程，真正握手由 catalog refresh / 首次请求触发）。
   * root / exePath / clientVersion 现读 cfgRef.current，与对话探测临时实例同一口径。
   */
  const createRpcInstance = () =>
    createAppServerRpc({
      logger,
      verbose,
      getCredential: currentCredential,
      root: cfgRef.current.rpcRoot || defaultAppServerRoot(),
      exePath: cfgRef.current.rpcExePath || resolveAppServerExe(),
      clientVersion: cfgRef.current.rpcClientVersion || '1.3.47',
    })
  const createHttpInstance = () =>
    createLingxiHttp({
      logger,
      verbose,
      getCredential: currentCredential,
    })

  channels = createChannelHotSwitch({
    logger,
    createHttp: createHttpInstance,
    createRpc: createRpcInstance,
  })
  // 初始状态按启动时的开关建实例（之后的切换走 applyChannelPatch）
  channels.apply({
    httpEnabled: cfgRef.current.httpEnabled !== false,
    rpcEnabled: cfgRef.current.rpcEnabled === true,
  })

  /**
   * 当前模型的真实输出能力（单次请求默认 max_tokens）。
   *
   * 目录顺序：真实目录（HTTP `/sessions/plans` 或 RPC `model/list`）→ 静态兜底表 RPC_FALLBACK_MODELS
   * → 仍找不到才退回 LINGXI_MAX_TOKENS(8192)。公式与模型描述符 outputReserveOf 同口径：
   * min(上游 max_new_tokens, floor(contextWindow × 0.25))。
   * HTTP 与 RPC 两个通道的主对话在 DSH 没给请求级 max_tokens 时都用它。
   */
  const maxTokensLookupOptions = {
    fallback: LINGXI_MAX_TOKENS,
    fallbackModels: RPC_FALLBACK_MODELS,
    defaultContextWindow: LINGXI_CONTEXT_WINDOW,
  }
  const resolveHttpMaxTokens = (modelId) =>
    resolveModelMaxOutputTokens(httpCatalog.allModels?.() ?? [], modelId, maxTokensLookupOptions)
  const resolveRpcMaxTokens = (modelId) =>
    resolveModelMaxOutputTokens(rpcCatalog.allModels?.() ?? [], modelId, maxTokensLookupOptions)

  // 思考模式默认值：只接受灵犀的三个真实取值，别的一律退回 enabled
  const THINKING_VALUES = ['enabled', 'auto', 'disabled']
  const thinkingMode = THINKING_VALUES.includes(cfg.thinking) ? cfg.thinking : 'enabled'

  const shim = createShim({
    upstream,
    logger,
    verbose,
    maxSystemChars,
    maxHistoryTurns,
    thinkingMode,
    toolsEnabled: cfg.toolsEnabled !== false,
    toolsReadonlyOnly: cfg.toolsReadonlyOnly !== false,
    // 热切换：每次请求现取当前客户端，不再捕获 apply 时的快照
    getRpc: () => channels.rpc(),
    getHttpClient: () => channels.http(),
    trackUse: (kind, client) => channels.track(kind, client),
    rpcCatalog,
    httpCatalog,
    httpToolsEnabled: cfg.httpToolsEnabled !== false,
    defaultMaxTokens: LINGXI_MAX_TOKENS,
    resolveHttpMaxTokens,
    resolveRpcMaxTokens,
  })

  // ── 同步注册（必须在 apply 返回前完成）──
  const provider = createProviderBundle(shim, () => effectiveEnabledIds(cfgRef.current))
  /**
   * `lingxi-rpc` **永远注册**，即使启动时 `rpcEnabled=false`（3.1.2 修过
   * `Unknown provider: lingxi-rpc` 导致旧会话打不开）；通道关闭时返回空模型列表
   * （`isEnabled()` 现读 `cfgRef.current`），热启用后下一次 `getModels()` 立刻发布模型。
   * 请求路由见 shim：RPC 关着时 `/v1-rpc` 自动转发到 HTTP，反过来 HTTP 关着时 `/v1-http` 转发到 RPC。
   */
  const rpcProvider = createRpcProviderBundle(shim, rpcCatalog, {
    isEnabled: () => cfgRef.current.rpcEnabled === true,
  })
  /**
   * HTTP provider 也改成**始终注册、按开关发布模型**（和 RPC 同一模式）：
   * 这样从「HTTP 关闭」热切到「HTTP 开启」时不需要在运行中补注册 adapter，
   * 只需 `broadcastCatalogChanged` 让宿主重新读模型列表。关闭时返回 []，DSH 会过滤掉空分组。
   */
  const httpProvider = createHttpProviderBundle(shim, httpCatalog, {
    isEnabled: () => cfgRef.current.httpEnabled !== false,
  })

  /**
   * 图片请求的预算参数。
   *
   * ## 为什么必须显式给
   *
   * ResolvedPiAiProviderProfile 把这几项声明成**必填**（无可选标记）：
   *
   *   maxRequestImageBytes / maxRequestImages / imageOffloadCountQuantum
   *   requestImagePixelBudget / requestImageMaxBytes
   *
   * 插件配置层的解析器会给它们补默认值（source.xxx ?? 20971520 之类），
   * 但我们是**直接构造 profile 对象**、没走那个解析器 —— 所以这里缺字段就是
   * undefined。
   *
   * ## 症状（2026-11-30 实测）
   *
   * 用户发图后整轮直接失败：
   *
   *   本轮运行失败 Image request width must be a positive integer.
   *
   * 来自 DSH 的 validateTarget()：checkedInteger(target.width, "Image request width")。
   * imageRequestTarget() 从 profile 的 requestImagePixelBudget 算宽高，
   * 字段是 undefined 时算出 NaN，被 Number.isSafeInteger 拦下。
   *
   * ## 取值理由
   *
   * 与 DSH 给 llm-pi-ai 的默认值一致，不自己发明：
   *
   *   requestImagePixelBudget  4194304   总像素预算（约 2048x2048）
   *   requestImageMaxBytes     1048576   base64 展开前的原始字节目标
   *   maxRequestImageBytes     20971520  单请求累计 base64 载荷上限
   *   maxRequestImages         50        单请求保留的图片次数
   *   imageOffloadCountQuantum 10        计数溢出时每次卸载多少张
   */
  const IMAGE_BUDGET = {
    requestImagePixelBudget: 4194304,
    requestImageMaxBytes: 1048576,
    maxRequestImageBytes: 20971520,
    maxRequestImages: 50,
    imageOffloadCountQuantum: 10,
    // DSH 0.3.0-rc.5 / 0.4 的 resolveImageRequestBudget 会除以这个值算单图字节上限；
    // 缺省时 maxRequestImageBytes / undefined = NaN，图片请求会带着 NaN 预算失败。
    requestImageBudgetCount: 20,
  }

  const profile = {
    provider: LINGXI_PROVIDER,
    displayName: LINGXI_DISPLAY_NAME,
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    ...IMAGE_BUDGET,
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    reasoning: undefined,
    piProvider: provider,
  }
  // 三条 provider 始终都在 profiles 里；http/rpc 是否发布模型由各自 bundle 的 isEnabled() 现读开关决定。
  const rpcProfile = {
    provider: LINGXI_RPC_PROVIDER,
    displayName: LINGXI_RPC_DISPLAY_NAME,
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    ...IMAGE_BUDGET,
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    reasoning: undefined,
    piProvider: rpcProvider,
  }
  const httpProfile = {
    provider: LINGXI_HTTP_PROVIDER,
    displayName: LINGXI_HTTP_DISPLAY_NAME,
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    ...IMAGE_BUDGET,
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    reasoning: undefined,
    piProvider: httpProvider,
  }
  const profiles = new Map([
    [LINGXI_PROVIDER, profile],
    [LINGXI_HTTP_PROVIDER, httpProfile],
    [LINGXI_RPC_PROVIDER, rpcProfile],
  ])

  /**
   * 图片输入支持（2026-11-30 实现）。
   *
   * ## 为什么需要这两个回调
   *
   * pi-ai 的 adapter 收到含图片的消息时会做两次检查：
   *
   *   if (containsImage && !model.input.includes('image'))
   *     throw new LlmError('does not support image input', 'UNSUPPORTED_CONTENT')
   *   const attachments = containsImage ? this.config.resolveAttachments?.() : undefined
   *   if (containsImage && attachments === undefined)
   *     throw new LlmError('pi-ai image input requires the durable attachment service', ...)
   *
   * 两条都要过：第一条靠模型描述符的 `input` 声明，第二条靠这里注入的服务。
   *
   * ## 服务从哪来
   *
   * `attachments` 是 DSH 宿主提供的 Cordis 服务。官方 DeepSeek provider 也是
   * 这么接的（见 dsh-llm-pi-ai 源码）：
   *
   *   resolveAttachments: () => ctx.get('attachments'),
   *   resolveImageAccess: (attachments, ref) =>
   *     resolveImageAttachmentAccess(attachments,
   *       hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath), ref),
   *
   * `resolveImageAccess` 把附件的宿主路径桥接进当前模型的工具执行沙箱 ——
   * 上游模型拿到的是「一张可读的图片路径」，不是二进制。
   *
   * ## 拿不到服务时
   *
   * `attachments` 不是所有 profile 都有。返回 undefined 时 pi-ai 会退回纯文本
   * 占位符（`[image omitted because this model accepts text only]`），而不是崩溃 ——
   * 这也是官方行为，headless profile 属于这种情况。
   */
  const resolveAttachments = () => {
    try {
      return ctx.get?.('attachments')
    } catch {
      return undefined
    }
  }

  const resolveImageAccess = (attachments, ref) => {
    try {
      const hostPath = attachments.imageHostPath(ref)
      if (hostPath === undefined) return undefined
      const fsSvc = ctx.get?.('fs')
      if (fsSvc?.processPathFromHostPath === undefined) return { readonlyPath: hostPath }
      const readonlyPath = fsSvc.processPathFromHostPath(hostPath)
      return readonlyPath === undefined ? undefined : { readonlyPath }
    } catch {
      return undefined
    }
  }

  /**
   * 宿主是否真的提供附件服务 —— 决定模型描述符要不要声明 image。
   *
   * 写进模块级变量（toPiModel / toRpcPiModel 是模块级函数，读不到这里的闭包）。
   * 必须在 provider bundle 构造**之前**赋值，否则模型描述符拿到的是旧的 false。
   */
  lingxiImageInputSupported = resolveAttachments() !== undefined
  if (verbose) {
    logger?.info?.(
      'dsh-connect-lingxi: 图片输入 ' +
        (lingxiImageInputSupported
          ? '已启用（宿主提供了 attachments 服务）'
          : '不可用（宿主无 attachments 服务，图片会降级成占位符）'),
    )
  }

  const adapter = new PiAiAdapter({
    profiles: () => profiles,
    auth: INERT_AUTH,
    resolveApiKey: async () => shim.token(),
    resolveAttachments,
    resolveImageAccess,
  })
  /**
   * 给 adapter 的 stream 套一层「智点消耗捕获」：包一层 AsyncLocalStorage
   * 关联 id，流收尾时把 `lingxiCredits` 注入 usage 事件。
   *
   * 只包「有 sessionId」且不是宿主内部用途的调用（对齐 workbuddy 的守卫）：
   * 标题生成（purpose: 'session-title'）、压缩摘要（purpose: 'compaction'）
   * 不算某一轮对话的消耗，不往它们的 usage 里塞。
   *
   * 三个 provider 共用同一个 adapter 实例，所以这里按 methods 包三个入口。
   */
  const creditAdapter = withCreditCapture(adapter)

  const release = ctx.llm.registerAdapter([LINGXI_PROVIDER, LINGXI_HTTP_PROVIDER, LINGXI_RPC_PROVIDER], creditAdapter)

  /**
   * 热应用通道开关：保存设置后立即使新开关生效，不再需要重启 DSH。
   *
   * 步骤：
   *   1) 更新 `cfgRef.current`（provider 的 `isEnabled()`、shim 的 getter、`/status`、`/channels` 都现读它）；
   *   2) `channels.apply()` 创建新启用通道的客户端 / 摘下并（空闲时）释放停用通道的客户端；
   *      停用时有在途请求的旧客户端等最后请求结束再释放（见 lib/channel-hot.js）；
   *   3) 新启用的通道异步刷新一次模型目录（HTTP 拉 `/sessions/plans`；RPC 触发懒握手 + `model/list`）；
   *   4) 广播 `llm/adapters-updated`，让模型选择器立刻重读。
   *
   * @param {{httpEnabled?: boolean, rpcEnabled?: boolean}} patch
   */
  function applyChannelPatch(patch = {}) {
    const prev = cfgRef.current
    const next = { ...prev }
    if (typeof patch.httpEnabled === 'boolean') next.httpEnabled = patch.httpEnabled
    if (typeof patch.rpcEnabled === 'boolean') next.rpcEnabled = patch.rpcEnabled
    cfgRef.current = next

    const res = channels.apply({
      httpEnabled: next.httpEnabled !== false,
      rpcEnabled: next.rpcEnabled === true,
    })

    if (res.httpCreated) {
      void httpCatalog
        .refresh()
        .then((list) => {
          if (verbose) logger.info?.(`dsh-connect-lingxi: HTTP 模型目录已刷新（${list.length} 个，热启用）`)
          broadcastCatalogChanged(ctx, logger)
        })
        .catch(() => {
          /* refresh 内部已记日志 */
        })
    }
    if (res.rpcCreated) {
      // 新 RPC 实例的握手/目录结果还没出来：先清掉上一个实例的旧诊断，让 /status 显示「正在握手」而不是误报
      rpcCatalog.resetStatus?.()
      void rpcCatalog
        .refresh()
        .then((list) => {
          if (verbose) logger.info?.(`dsh-connect-lingxi: RPC 模型目录已刷新（${list.length} 个，热启用）`)
          broadcastCatalogChanged(ctx, logger)
        })
        .catch(() => {
          /* refresh 内部已记日志 */
        })
    }

    const changed =
      (prev.httpEnabled !== false) !== (next.httpEnabled !== false) ||
      (prev.rpcEnabled === true) !== (next.rpcEnabled === true)
    if (changed) {
      // provider 的 isEnabled() 现读 cfgRef；无论是否新建客户端都广播一次，让模型列表立即变化
      broadcastCatalogChanged(ctx, logger)
      logger?.info?.(
        `dsh-connect-lingxi: 通道开关已热应用 http=${next.httpEnabled !== false} rpc=${next.rpcEnabled === true}` +
          `${res.httpCreated ? '（新建 HTTP 客户端）' : ''}${res.rpcCreated ? '（新建 RPC 客户端）' : ''}` +
          `${res.httpDisposed || res.rpcDisposed ? '（已释放停用客户端）' : ''}${res.httpDeferred || res.rpcDeferred ? '（有在途请求，旧客户端等请求结束后释放）' : ''}`,
      )
    }
    return res
  }

  // ── 设置页状态 / 登录路由 ──
  //
  // 用 `ctx.inject(['webServer'], …)` 而不是直接读 `ctx.webServer`：
  // Cordis 的服务访问受依赖声明闸门控制，未声明的服务读属性会抛
  // `cannot get property "webServer" without inject`。
  // 也不放进顶层 `inject`：headless profile 没有 webServer，
  // 那样会让整个插件（含 provider 注册）加载失败。
  const routeDeps = {
    logger,
    verbose,
    credPath,
    lingxiHome,
    getCredential: currentCredential,
    /**
     * 对话探测 RPC 分支用的临时实例参数（root/exePath/clientVersion）。
     * 和主 RPC 通道读同一份配置；真正的 getCredential 由 rpc-probe 按账号覆写。
     */
    getRpcOptions: () => ({
      root: cfgRef.current.rpcRoot || defaultAppServerRoot(),
      exePath: cfgRef.current.rpcExePath || resolveAppServerExe(),
      clientVersion: cfgRef.current.rpcClientVersion || '1.3.47',
    }),
    forceReload: () => {
      credential = loadCredential(credPath)
      try {
        cachedMtimeMs = existsSync(credPath) ? statSync(credPath).mtimeMs : 0
      } catch {
        cachedMtimeMs = 0
      }
      return credential
    },
    /**
     * 清掉凭据缓存，让下一次 getCredential() 重新读文件。
     *
     * 账号切换 / 移除 / 改名后调它。currentCredential() 本来就会比对
     * accountId，但显式清一下能让紧随其后的读取立刻拿到新号，
     * 不用等一次完整请求周期。
     */
    invalidateCredentialCache: () => {
      cachedMtimeMs = 0
    },
    verify: () => verifyCredential(currentCredential()),
    /**
     * 模型目录（设置卡片列全部可选模型用）。
     *
     * ⚠️ **优先 HTTP 的目录**。
     *
     * 原来是 `() => (rpc ? rpcCatalog : null)` —— RPC 默认关闭后这里返回
     * `null`，设置卡片的「模型启用」面板直接拿不到列表，用户改不了任何东西。
     * 而 HTTP 通道才是默认启用的那条，它的目录才是用户该看的。
     *
     * fallback 顺序：HTTP 启用 → HTTP 目录；否则 RPC 启用 → RPC 目录。
     */
    getModelCatalog: () => {
      // 现取当前实例：热切开关后模型启用面板立刻拿到对的那份目录
      if (channels.http()) return httpCatalog
      if (channels.rpc()) return rpcCatalog
      return null
    },
    /**
     * 通道开关的当前状态（给设置卡片显示「启用了哪条」）。
     *
     * `rpcAvailable` / `httpAvailable` 反映**实际能不能用**，不只是开关：
     * - HTTP：开关开着 + 有凭据
     * - RPC：开关开着 + `lingxi.exe` 存在
     *
     * 两者分开报，用户才看得出「我开了但起不来」和「我关了」的区别。
     */
    /**
     * HTTP agent 客户端实例（测速用）。
     *
     * 拿现成的 `httpClient` 而不是新建一个：它内部有 run 缓存、
     * 会用同一个 `getCredential`，新建会造成两套状态各算各的。
     *
     * 通道关掉时这里是 null —— 调用方据此回答「测速不可用」，
     * 而不是拿一个关掉的客户端去发请求然后报个莫名其妙的错。
     */
    getHttpClient: () => channels.http(),
    getChannelState: () => {
      const c = cfgRef.current
      const cred = currentCredential()
      const httpNow = channels.http()
      const rpcNow = channels.rpc()
      return {
        httpEnabled: c.httpEnabled !== false,
        rpcEnabled: c.rpcEnabled === true,
        /** HTTP 通道是否真的可用（开关 + 实例 + 凭据） */
        httpAvailable: c.httpEnabled !== false && !!httpNow && cred?.ok === true,
        /** RPC 通道实例是否已创建（开关 + 实例）；真正能否握手看 /status 的 desktop.rpcUp */
        rpcAvailable: c.rpcEnabled === true && !!rpcNow,
        /** 免费通道始终可用（只要登录） */
        freeAvailable: cred?.ok === true,
      }
    },
    /** 热应用通道开关（由 POST /channels 写盘成功后调用） */
    applyChannelPatch,
    /** 当前启用列表；`undefined` = 全部启用 */
    getEnabledIds: () => effectiveEnabledIds(cfgRef.current),
    /**
     * 保存启用列表。
     *
     * 先落盘（失败会抛），再更新内存快照 —— 顺序不能反：先改内存再写盘失败的话，
     * UI 看起来成功了但下次启动就回滚，正是要避免的「静默回滚」。
     */
    async saveEnabledIds(ids) {
      writeEnabledModelIds(ids)
      cfgRef.current = { ...cfgRef.current, enabledModelIds: ids }
      // 关键：广播出去，让 DSH 的模型选择器立刻重新读目录。
      // 不广播的话用户必须重启 DSH 才看得到变化 —— 实测其他插件都不是那样。
      broadcastCatalogChanged(ctx, logger)
      return true
    },
    /** 自动签到的当前配置（路由与定时器共用同一份读取逻辑） */
    getAutoCheckInConfig: () => autoCheckInConfigOf(cfgRef.current),
    /**
     * 手动跑一次「专家模式对话 → 领 +50 智点」（不依赖定时器是否开启）。
     *
     * 通道与定时任务一致：HTTP 云端专家优先（纯网络，不启动本机客户端）；
     * HTTP 关闭或没点亮任务时才回退到 RPC。只有真的轮到 RPC 才懒创建临时客户端、
     * 用完即关。同一账号当天已成功过则直接跳过；与定时任务并发时由单飞表合并。
     */
    runExpertChatNow: async (cred, accountId) => {
      let rpcClient = null
      const getRpc = () => {
        if (rpcClient) return rpcClient
        rpcClient = createExpertRpcClient(currentCredential, {
          logger,
          root: cfg.rpcRoot,
          exePath: cfg.rpcExePath,
          clientVersion: cfg.rpcClientVersion,
        })
        return rpcClient
      }
      try {
        // 现读开关：热切 HTTP 后专家任务立即按新的开关状态选通道（HTTP 优先，关闭才回退 RPC）
        const httpNow = cfgRef.current.httpEnabled !== false
        return await runDailyExpert(cred, {
          getRpc,
          http: httpNow,
          httpAvailable: httpNow,
          logger,
          accountId,
          force: true,
        })
      } finally {
        try {
          await rpcClient?.dispose?.()
        } catch {
          /* 已关 */
        }
      }
    },
    /** 读当前账号今天的专家任务状态（只读） */
    getExpertChatState: async () => {
      try {
        return await fetchDailyExpertState(currentCredential())
      } catch {
        return null
      }
    },
    /**
     * 把 `/autocheckin` PATCH 写进来的配置立刻叠到内存快照上。
     *
     * 定时器每 60 秒 `getSettings()` 一次（读的就是 `cfgRef.current`），
     * 所以只要更新这里，**开关和改时间都即时生效**，不需要重启。
     *
     * 只叠合法值：路由已经校验过范围，这里再兜一次是为了防止直接调用。
     */
    applyAutoCheckInPatch: (patch) => {
      const next = { ...cfgRef.current }
      if (typeof patch.autoCheckIn === 'boolean') next.autoCheckIn = patch.autoCheckIn
      if (typeof patch.autoExpertChat === 'boolean') next.autoExpertChat = patch.autoExpertChat
      if (Number.isInteger(patch.autoCheckInHour) && patch.autoCheckInHour >= 0 && patch.autoCheckInHour <= 23) {
        next.autoCheckInHour = patch.autoCheckInHour
      }
      if (
        Number.isInteger(patch.autoCheckInMinute) &&
        patch.autoCheckInMinute >= 0 &&
        patch.autoCheckInMinute <= 59
      ) {
        next.autoCheckInMinute = patch.autoCheckInMinute
      }
      if (Number.isInteger(patch.autoExpertChatHour) && patch.autoExpertChatHour >= 0 && patch.autoExpertChatHour <= 23) {
        next.autoExpertChatHour = patch.autoExpertChatHour
      }
      if (Number.isInteger(patch.autoExpertChatMinute) && patch.autoExpertChatMinute >= 0 && patch.autoExpertChatMinute <= 59) {
        next.autoExpertChatMinute = patch.autoExpertChatMinute
      }
      if (typeof patch.autoJitter === 'boolean') next.autoJitter = patch.autoJitter
      if (Number.isInteger(patch.autoJitterSec) && patch.autoJitterSec >= 60 && patch.autoJitterSec <= 120) {
        next.autoJitterSec = patch.autoJitterSec
      }
      if (Number.isInteger(patch.autoJitterEarliestMinute) && patch.autoJitterEarliestMinute >= 0 && patch.autoJitterEarliestMinute <= 30) {
        next.autoJitterEarliestMinute = patch.autoJitterEarliestMinute
      }
      cfgRef.current = next
    },
    /**
     * RPC 通道诊断（给 `/status` 判断「有没有装客户端」用）。
     *
     * `describe()` 给的是**静态**信息（exe 在不在、路径、配置路径），
     * 不触发启动，所以可以随便调。
     *
     * `ready` 只有真的握手成功才为 true，用来区分「装了但起不来」和「没装」。
     *
     * ⚠️ `ready=false` 有两种含义，必须靠 `refreshedOnce` 区分：
     * - 刚启动、还没尝试过 → 不该报警，界面应显示「检测中」而不是「起不来」
     * - 尝试过但失败 → 该报警
     */
    /** 现读的 RPC 开关（热切换后 /status 立即反映；以前是启动时快照） */
    get rpcEnabled() {
      return cfgRef.current.rpcEnabled === true
    },
    getRpcDiagnostics: () => {
      const rpcNow = channels.rpc()
      const rpcOn = cfgRef.current.rpcEnabled === true
      if (!rpcNow) {
        return { exeExists: false, rpcEnabled: rpcOn, ready: false, attempted: false }
      }
      try {
        const d = rpcNow.describe?.() ?? {}
        const cat = rpcCatalog
        const refreshedOnce = cat?.refreshedOnce?.() === true
        const lastError = cat?.lastError?.() ?? null
        return {
          ...d,
          rpcEnabled: rpcOn,
          ready: d.ready === true,
          // 有没有真的试过（决定界面该显示「检测中」还是「失败」）
          attempted: refreshedOnce || lastError !== null,
          lastError,
        }
      } catch (e) {
        return { exeExists: false, rpcEnabled: rpcOn, ready: false, attempted: true, lastError: String(e?.message ?? e) }
      }
    },
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      try {
        registerAccountRoutes(webCtx, routeDeps)
      } catch (e) {
        logger?.error?.(`dsh-connect-lingxi: 账号路由挂载失败 — ${e?.message ?? e}`)
      }
    })
  } else {
    logger?.info?.('dsh-connect-lingxi: 宿主无 ctx.inject，跳过账号路由（provider 不受影响）')
  }

  // ── 异步收尾：端口错误上报 + 目录刷新 + 卸载清理 ──
  shim.ready
    .then(() => {
      /**
       * HTTP 目录：**无条件刷**。
       *
       * ⚠️ 这里以前是 `if (rpc) { rpcCatalog.refresh() }` —— RPC 默认关闭后
       * 就再也不刷了，HTTP 通道因为借用同一份 catalog 而永远停在兜底表。
       * 现在两条各自独立，各刷各的。
       */
      // HTTP 目录：只在启动时 HTTP 开着才刷（热启用时由 applyChannelPatch 刷新）
      if (channels.http()) {
        void httpCatalog
          .refresh()
          .then((list) => {
            if (verbose) {
              logger.info?.(`dsh-connect-lingxi: HTTP 模型目录已刷新（${list.length} 个）`)
            }
            // 目录变了，通知客户端重读（否则用户要重启才看到）
            broadcastCatalogChanged(ctx, logger)
          })
          .catch(() => {
            /* refresh 内部已记日志 */
          })
      }

      // RPC 目录：app-server 要现启动，失败只影响 lingxi-rpc 那条 provider（热启用时由 applyChannelPatch 刷新）
      if (channels.rpc()) {
        void rpcCatalog
          .refresh()
          .then((list) => {
            if (verbose) {
              logger.info?.(`dsh-connect-lingxi: RPC 模型目录已刷新（${list.length} 个）`)
            }
            broadcastCatalogChanged(ctx, logger)
          })
          .catch(() => {
            /* refresh 内部已记日志 */
          })
      }
    })
    .catch(() => {
      // ready 内部已记日志；这里只防止未处理的 rejection
    })

  /**
   * 每日自动签到。
   *
   * 放在 provider 注册之后启动：即使 shim 或 RPC 通道起不来，签到仍然能跑
   *（它只依赖凭据和一个 HTTP 接口）。这对「只想白拿每日智点」的用户是有意义的
   * —— 不该因为模型通道故障就断签。
   *
   * 定时器 `unref()` 过，不会把 DSH 进程钉住；`ctx.effect` 的清理函数负责停掉它。
   */
  let stopAutoCheckIn = null
  try {
    stopAutoCheckIn = startAutoCheckIn(
      () => autoCheckInConfigOf(cfgRef.current),
      currentCredential,
      logger,
      credPath,
      {
        // 正式运行时用 createExpertRpcClient（懒创建，只在 expertChat 打开且 HTTP 没成、真需要走 RPC 时才启动 lingxi.exe）
        rpcRoot: cfg.rpcRoot,
        rpcExePath: cfg.rpcExePath,
        rpcClientVersion: cfg.rpcClientVersion,
        // 现读开关（getHttpEnabled 函数）：热切换 HTTP 后专家任务立即走新开关状态
        getHttpEnabled: () => cfgRef.current.httpEnabled !== false,
      },
    )
    const acCfg = autoCheckInConfigOf(cfgRef.current)
    const hmOf = (h, m) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
    const jitterDesc = acCfg.jitter.jitterEnabled
      ? `随机浮动开（基准 ±${acCfg.jitter.jitterSec}s，最早不早于当天 00:${String(acCfg.jitter.earliestMinute).padStart(2, '0')}:00）`
      : '随机浮动关（严格按基准时刻）'
    if (acCfg.enabled || acCfg.expertChat) {
      logger?.info?.(`dsh-connect-lingxi: ${jitterDesc}`)
      logger?.info?.(
        acCfg.enabled
          ? `dsh-connect-lingxi: 自动签到已启用（独立定时器），每天 ${hmOf(acCfg.hour, acCfg.minute)} 领智点`
          : 'dsh-connect-lingxi: 自动签到已关闭',
      )
      if (acCfg.expertChat) {
        logger?.info?.(
          `dsh-connect-lingxi: 专家模式对话任务已启用（独立定时器），每天 ${hmOf(acCfg.expertHour, acCfg.expertMinute)} 执行，发一句最短专家对话并领取 +50 智点（优先 HTTP 云端专家${cfgRef.current.httpEnabled !== false ? '' : '（已关闭，走 RPC）'}，失败回退 RPC，约 1~2 智点）`,
        )
      }
    }
  } catch (e) {
    // 定时器起不来不该影响 provider
    logger?.warn?.(`dsh-connect-lingxi: 自动签到定时器启动失败 — ${e?.message ?? e}`)
  }

  ctx.effect(() => () => {
    try {
      stopAutoCheckIn?.()
    } catch {
      /* 已停 */
    }
    try {
      release?.()
    } catch {
      /* 已释放 */
    }
    shim.dispose()
    try {
      // 释放当前 HTTP/RPC 实例、在途旧实例与智点延迟对账定时器（账本文件已落盘，重启后自动接上）
      channels.disposeAll()
    } catch {
      /* 已释放 */
    }
  })

  if (verbose) {
    // 三条 provider 现在始终注册；HTTP / RPC 是否发布模型由各自 isEnabled() 现读开关决定
    const parts = [`"${LINGXI_PROVIDER}"`, `"${LINGXI_HTTP_PROVIDER}"`, `"${LINGXI_RPC_PROVIDER}"`]
    logger.info?.(`dsh-connect-lingxi: provider ${parts.join(' + ')} 已注册`)
  }
}
