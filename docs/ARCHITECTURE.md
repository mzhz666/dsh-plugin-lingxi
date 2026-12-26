# 架构与协议

这份文档讲**怎么做到的**。想直接用插件的话看 [README](../README.md) 就够了。

---

## 四条通道

灵犀有四套并行接口，能力天差地别：

| # | 通道 | 端点 | 能选模型 | 真实 token | 单次智点 | 工具调用 | 本插件用它吗 |
|---|---|---|---|---|---|---|---|
| ① | 免费 HTTP | `/api/aigc/v3/assistant/...` | ❌ 恒 `model-s` | ❌ | ❌ | ❌ 上游已砍 | ✅ `lingxi` |
| ② | **HTTP Agent** | `/api/public/v1/agent-runtime/chat/completions` | ✅ 14 个 | ✅ | ✅ 账本按 `session_id` 对账 | ✅ **原生 `tool_calls`** | ✅ **`lingxi-http`（默认）** |
| ③ | app-server RPC | 本机 `lingxi.exe --stdin` | ✅ 14 个 | ✅ | ✅ `credit_consumed` | ⚠️ 提示词模拟 | ✅ `lingxi-rpc`（备用） |
| ④ | cowork | 客户端自己用 | ✅ | ✅ | ✅ | ✅ | 早期用过，2.0 已弃 |

### ② 和 ③ 的分工

**②（HTTP Agent）是默认通道**，因为它：

- **原生支持 `tool_calls`** —— 上游直接返回结构化工具调用，不需要提示词模拟
- **不需要本机客户端** —— 只要登录 cookie
- 协议是三步握手：建会话 → 领 run → 对话（详见 `lib/lingxi-http.js` 头部注释）

**③（app-server RPC）降为备用**，它不可替代的价值是：

- 单次消耗的智点直接由 `run.end` 的 `credit_consumed` 给出，不用额外查询
- 两条通道失效原因不同，互为备份

**②（HTTP Agent）的智点消耗**：对话 SSE 里确实没有这个字段，但官方客户端的
账单接口（`GET /api/public/v1/credits/transaction/list/v2?type=expense`）每条记录都带
`session_id` 和 `task_consumed` / `actual_deducted`。插件每轮都知道自己建的
`session_id`，流结束后只读查一次账本就能对上号（同样适用「本轮消耗」显示）。

两条通道的消耗都会通过 `lib/credit-capture.js` 的关联 id 机制注入到该轮
assistant 消息的 `usage.lingxiCredits`，由前端底部显示「灵犀 · 本轮消耗 X 智点」。

**宿主内部调用（`purpose` 有值）也计入**（2026-12-23 起）：标题生成、时间线报告、
压缩摘要等调用同样真扣智点，关联头里带 `purpose` 与宿主会话 id 传到 shim；它们
不挂到任何 assistant 消息，而是由 `lib/credit-meter.js` 单独记成 `kind:'internal'`
（带 `hostSessionId` 与发起时间 `startedAt`），照常约 10 分钟后按账单对账。前端
把 `startedAt` 落在一轮窗口内的内部调用并入该轮「本轮消耗」，并在括号里注明几次、
多少智点（例如「灵犀 · 本轮消耗 15 智点（含 2 次内部调用 14 智点）」）。实测一
个 3 轮会话：29 步主对话 97 + 内部调用 16（3 次标题 3 + 1 次时间线 13）= 账户实际
扣费 113；旧版只显示 97。没有 `purpose` 且不落记录的调用（测速、非 200 作废）仍
只参与余额差计量。

③ 的工具调用是**提示词模拟**，可靠性不如原生 —— 详见 [TOOL-CALLING](TOOL-CALLING.md)。

**关着 ③ 时，`lingxi-rpc` 的请求会自动转发到 ②**（`/v1-rpc/chat/completions` 路由里
判断 `!rpc` 就转），所以旧会话里保存的 `lingxi-rpc` 选择不会报 `Unknown provider`。

### ④ 为什么弃用

第 ④ 条是灵犀客户端自己走的通道，会把事件写进
`app-server-data/state/accounts/<uid>/sessions/<sid>/rollout.jsonl`。
它能拿到完整数据，但**不是给第三方用的接口**，且会污染客户端会话列表
（实测跑几十轮测试后积了 95 个目录），所以弃用。

---

## 为什么需要中间层

两条通道各有各的不兼容，中间层要处理的也不同。

### `lingxi`（免费通道）

三处和 OpenAI 不兼容：

1. 只接受单条 `question`，没有 `messages` 数组
2. 返回**私有 SSE**，不是 OpenAI 流格式
3. 鉴权是 Cookie `kso_sid`，不是 `Authorization: Bearer`

所以要把 `messages` **压平成一条 question**，再把私有 SSE 翻成 OpenAI 流。

### `lingxi-http`（默认通道）

形状上更接近 OpenAI（有 `messages` 数组、`tools`、`tool_calls`），但仍有五处差异：

1. **必须先做两步握手**拿到 `session_id` 和 `run_id`，不能直接打 chat 端点
2. **缺 4 个自定义请求头**会直接 `400 InvalidArgument`：
   `X-Client-Type` / `X-Cc-Agent-Type` / `X-Cc-Session-ID` / `X-Cc-Run-ID`
3. **`messages[].content` 必须是字符串**，分段数组（`[{type:'text',text}]`）会被拒
4. **`tool_choice` 必须是字符串**，对象形式（`{type:'function',...}`）会被拒
5. **`role: 'developer'` 会被拒** —— 只认 `system` / `user` / `assistant` / `tool`

第 5 条是 2026-11-29 逐字段隔离测出来的：17 种字段组合里只有 `developer` 挂，
其余（含 `tools` + `strict`、`stream_options`、`parallel_tool_calls`、5000 字 system）全部 200。

第 3、4、5 条都在 `lib/lingxi-http.js` 的 `normalizeMessages` / `normalizeToolChoice` 里处理。

### 共同的中间层

```js
DSH ──pi-ai──▶ loopback shim（插件内）──▶ 灵犀
                  │
                  ├─ 注入 Cookie + 客户端指纹
                  ├─ 把私有 SSE 翻成 OpenAI 兼容流
                  └─ 按通道归一请求形状
```

shim 用 `node:http` 监听 `listen(0, '127.0.0.1')` —— 内核随机分配端口、只连回环，
不占固定端口、不对外暴露。

---

## app-server JSON-RPC 协议

### 启动

```js
spawn(exePath, [
  '--stdin',
  '--auth-storage=runtime',
  '--config', '<app-server-data>\\config.json',
  '--data-dir', '<app-server-data>\\state',   // ← 注意 state 子目录
], { windowsHide: true, stdio: ['pipe','pipe','pipe'] })
```

报文格式：**换行分隔的 JSON**，id 用 `desktop_N` 字符串（照客户端）。

### 握手三步

```js
rpc.request('initialize', {
  protocol_version: '2026-08-13',   // 硬编码，实测匹配 lingxi 166
  client_info: { name: 'wps-lingxi-desktop', version: '1.3.47' },
  capabilities: { bash_approval:false, skill_management:false, timer_task:true, auth_refresh:true },
  device_id, device_name,
})
rpc.notify('initialized')            // 必须紧跟，少了会卡住
rpc.request('account/login/start', { auth_mode:'wps_sid', wps_sid })  // 复用已有凭据
```

`initialize` 返回的 `capabilities` 里有 `run_steer: true` —— 但实测**接口未实现**（见下方「插话」一节）。

### 发消息

```js
rpc.request('session/start', { session_type: 'cowork_timer_client' })  // 见坑 3
rpc.request('session/subscribe', { session_id })
rpc.request('run/start', {
  action: 'chat',
  session_id,
  prompt,
  model: { provider:'lingxi', model_name },       // ★ 对象，不是字符串
  agent_input: { text: prompt, reasoning_effort, skills: [] },  // ★ 顶层，不在 data 里
})
```

### 事件流

```js
// component.content:   { type:'c_text'|'c_reasoning', delta }   ← type 直接在 params 上
// component.end:       { type, full_content }
// token_usage.updated: { usage:{input_tokens,output_tokens,total_tokens}, context }
// run.end:             { credit_consumed, session_credit_consumed }
// 其它:                stream.start/end, run.start, turn.start/end, session/title_updated
```

---

## 5 个必踩的坑（全部实测确认）

| # | 坑 | 正确做法 |
|---|---|---|
| 1 | `agent_input` 放 `data.agent_input` | **必须放顶层** |
| 2 | `model` 传字符串 | **必须是对象** `{provider, model_name}` |
| 3 | `session_type` 用 `"chat"` | **必须用** `"cowork_timer_client"` |
| 4 | 事件类型读 `params.data.type` | **直接在** `params.type` |
| 5 | `--data-dir` 指向 `app-server-data` | **必须** `app-server-data\state` |

**第 1 条最致命** —— 前 4 条都改对了仍是 `InvalidArgument`，就因为位置错。
这个结论是从 Go 二进制的 struct tag 推出来的：`AgentInput` 与 `SessionID` / `Model`
平级，没有嵌套的 `data` 层。

**第 3 条**：直觉上应该用 `cowork_client`，但**灵犀客户端运行时会占住它**
（它要 workspace 上下文），报 `InvalidArgument 40001`。实测 10 种类型：

| 类型 | 建会话 | 能跑 run/start | 进客户端列表 |
|---|---|---|---|
| `cowork_client` | ❌ | — | — |
| `cowork_cloud` / `cowork_client_project` | ❌ | — | — |
| `chat` | ✅ | ❌ | — |
| `cowork_mobile` | ✅ | ❌ 无正文 | — |
| **`cowork_timer_client`** | ✅ | ✅ | **否** |
| `cowork_wiki_client` / `cowork_mobile_remote` / `cowork_web` | ✅ | ✅ | 否 |

选 `cowork_timer_client` 的理由：跑得通、删得掉、不进客户端的历史列表。

---

## 14 个真实模型

### HTTP 通道的目录（`/api/aioffice/v1/sessions/plans`）

这是**默认通道**的模型来源，比 RPC 的 `model/list` 多给两个字段：`multiplier`（智点倍率）
和 `support_multimodal`。

| id | 倍率 | 上下文 | 最大输出 |
|---|---|---|---|
| `deepseek-v4.1-flash` | ～0.12x | 1048576 | 393216 |
| `deepseek-v4-pro-0813` | 0.40x | 1048576 | 393216 |
| `qwen3.8_flash` | ～0.08x | 1048576 | 131072 |
| `qwen4_max` | 0.65x | 1000000 | 262144 |
| `mimo-v2.6-pro` | 0.10x | 1048576 | 131072 |
| `GLM-5.4` | ～0.75x | 1048576 | 131072 |
| `GLM-5.3-Flash` | ~0.11x | 1048576 | 131072 |
| `GLM-5.3` | ~0.75x | 1048576 | 131072 |
| `minimax_m3` | 0.20x | 1048576 | 524288 |
| `doubao_seed_2_1_pro_260628` | ～0.50x | 262144 | 262144 |
| `kimi-k3` | 1.60x | 1048576 | 1048576 |
| `kimi-k3.1-pro` | ~1.10x | 1048576 | 1048576 |
| `hy4` | 0.40x | 1048576 | 65536 |
| `hy4-flash` | 0.04x | 1048576 | 65536 |

### ⚠️ `plans` 不是模型，不要发布出去

同一个响应里还有一个 `plans` 数组：

```json
{"key": "plan_pro", "name": "Pro 模式", "max_context_tokens": 1048576, ...}
{"key": "plan_max", "name": "Max 模式", ...}
```

3.1.x 一度把它们当模型加进选择器（`model_name: 'plan_pro'`），结果用户一选就报：

```
[灵犀 HTTP 错误] chat 失败（400/notfound）：InvalidArgument | 参数错误
```

实测：**`plan_pro` / `plan_max` 在领 run 那一步就 400**
（`POST /credits/runs` 的 `model_id` 不接受这两个值），而 14 个真实模型全部 200。

它们是「模式」，由上游按任务自动挑，不是一个可以直接指定的模型 id。

### 与 RPC 通道的差异

`lingxi-rpc` 走 app-server 的 `model/list`，返回的是同一批模型（也可能包含
`pro` / `max` 这两个模式项）。两条通道的模型 id 一致，所以：

- 用户在设置里勾的启用列表对两条都生效
- 关掉 RPC 后 `lingxi-rpc` 的请求转发到 HTTP，模型名仍然对得上

### 思考档位

上游（HTTP `/api/aioffice/v1/sessions/plans` 与 RPC `model/list`）给内置模型的
`reasoning_efforts` 只有两种真实形态：

- 声明了档位的模型（2026-12-26 实测 11 个：`deepseek-v4.1-flash-1214`、`deepseek-v4-pro-0813`、
  `qwen3.8_flash`、`qwen4_max`、`GLM-5.4`、`GLM-5.3-Flash`、`GLM-5.3`、`minimax_m4`、
  `doubao_seed_2_1_pro_260628`、`kimi-k3`、`kimi-k3.1-pro`）返回 `["low","high","max"]`；
- `pro` / `max` / `mimo-v2.6-pro` / `hy4` / `hy4-flash` **没有** `reasoning_efforts` 字段，
  不能选档位。

官方灵犀客户端对内置模型也只渲染 `low / high / max` 三档（「低 / 高 / 超高」），
没有字段的模型不渲染思考强度控件。

DSH 的 `getSupportedThinkingLevels` 只隐藏 `thinkingLevelMap` 里值为 `null` 的档位；
未写的键（`undefined`）会被当成支持，`off / minimal / low / medium / high` 全都会出现在选择器里。
所以 `lib/thinking-levels.js` 的 `thinkingLevelMetaFor` 把 DSH 认识的 7 个档位全部显式写出：

- 有 `reasoning_efforts`：`reasoning: true`，上游声明的档位映射为自身，其余（含 `off`）写 `null`；
  选择器只出现上游真实给的那几档；
- 没有 `reasoning_efforts`：`reasoning: false`，选择器不显示档位菜单。

没有档位的模型照样吐 `c_reasoning` 思考流（实测 `pro` 有 34–217 字符思考），思考块仍正常显示：
pi-ai 解析 `reasoning_content` 生成 thinking 事件、DSH 组装 reasoning 块都不检查 `model.reasoning`；
这个字段只影响「能不能选档位」。免费通道 `lingxi`（`model-s`）上游没有档位、只有
`thinking: enabled / auto / disabled` 三态开关，插件保持两态（`off` → disabled、`high` → enabled），
其余档位同样显式写 `null`。

上游会加模型（`hy4` / `hy4-flash` 就是 2026-11-26 新增的），插件内置的离线快照会过时，
但真实目录一旦拉到就会覆盖它。

---

## 插话：协议声明支持，实际未实现

`initialize` 的 `capabilities.run_steer: true`，二进制里也有 `RunSteer.json:"run_steer"`、
`steerAdmissionReady`、`persistFailedSteers` 这些符号 —— 看起来设计过。

**但实测不可用**：

| 尝试 | 结果 |
|---|---|
| `run/steer` | `NoImpl（40303）` |
| `run/input` / `run/inject` / `run/append` | 方法不存在 |
| `session/steer` / `agent/steer` | 方法不存在 |
| `run/start` + `run_steer` 字段 | 能调用，但**开了新 run**，老 run 照常跑完 |

最后一条的现场：让它数 1–30，中途插话「停，只数到 5」，最终输出是
`"1,2,...,30" + "1,2,3,4,5"` —— 两段拼接，老 run 没被打断。

所以 DSH 里的插话只能靠 step 边界。灵犀纯对话时是**一个 step 到底**，插不进去；
有工具调用的多轮任务才有间隙。

---

## 会话清理

每次 `session/start` 都会在 `app-server-data/state/accounts/<uid>/sessions/<sid>/` 落一个目录。
不删会无限堆积（实测跑几十轮测试后积了 95 个）。

插件的 `handleRpcChat` 在 `finally` 里 `session/delete`，清理失败只记日志不抛错。

---

## 并发隔离（v2.5.0 修的严重 bug）

事件派发原来是裸广播：

```js
// 错：所有监听器都收到所有通知
function emitNotification(method, params) {
  for (const fn of listeners) fn(method, params)
}
```

DSH 会在同一个 step 里并发发多个请求（主对话 + 会话标题生成），于是两个 `run()`
互相收到对方的事件。实测症状：标题请求的正文变成
`"Greeting我先搜索一下天津今天的天气情况。\`\`\`json{"tool":"web_search",…}"`。

修法：通知带 `session_id` 一起派发，监听器按自己的 sid 过滤。

---

## 自动签到

不用 DSH 的 `schedule` 工具，理由：那个是**会话级**的 —— 到点投递一条提示词给 agent
让模型去做事。签到只是 `POST /tasks/daily_check_in/claim`，让模型绕一圈既慢又花 token。

改用插件自己的 `setInterval` 每分钟检查一次「到点了吗 / 今天签过没」（纯内存比较），
比一次性长 `setTimeout` 更可靠：后者在电脑休眠时不走、系统时钟被改会算错。

状态存在 `~/.dsh/dsh-connect-lingxi.autocheckin.json`，保留 60 天，原子写。

### 排程：两个独立定时器 + 随机浮动（2026-12-24）

- **两个定时器**（都在 `startAutoCheckIn` 里，各用 `setInterval(15000)` + 启动后一次性补跑）：
  签到 `checkinTick` 基准 `autoCheckInHour:autoCheckInMinute`（默认 00:05）；
  专家对话 `expertTick` 基准 `autoExpertChatHour:autoExpertChatMinute`（默认 00:10）。
  两者单飞标志分开（`running` / `expertRunning`），专家任务不再依赖自动签到开关或签到结果。
- **随机浮动**：`lib/auto-schedule.js`（纯函数，可单测）。`autoJitter`（默认开）、`autoJitterSec`
  （60~120 秒，默认 90）、`autoJitterEarliestMinute`（默认 2 → 00:02:00）。
  每天第一次评估用 `evaluateDue` 在窗口 `[max(最早时刻, 基准-j), 基准+j]` 内随机抽出**当天的固定目标时刻**，
  写入 `~/.dsh/dsh-connect-lingxi.schedule.json` 的 `days[kind]`（`{date, targetAt}`），之后每个 tick 只跟它比较。
  窗口被最早时刻截断时（基准太早）窗口抬到 `[最早时刻, 最早时刻+2j]`。
  因此开着浮动实际执行绝不早于当天 00:02:00，不会串到前一天。
- **执行与重试**：`planTick` 给出 `idle / run / done / wait / exhausted`；`run` 后成功记 `ranAt`（当天不再触发），
  失败记 `retries++` 与 `nextRetryAt = now+5min`，最多 3 次；跨天自动重抽。
  GET `/autocheckin` 会带上 `nextAt`（签到下次）、`nextExpertAt`（专家下次）、`schedule`（今天抽好的目标）。

### 每日专家模式对话任务（`daily_expert_mode`，+50）双通道

`lib/auto-expert.js` 管这条任务：先查成长计划状态，`incomplete` 才需要发一次**专家模式**对话，
然后轮询到 `claimable` 并 `POST /growth_plan/tasks/daily_expert_mode/claim` 领取。

- **HTTP 云端专家（优先）** `runCloudExpertChatOnce`：纯 HTTP/WS，不依赖本机客户端。
  `POST /api/aioffice/v1/cowork/sessions {session_type:'cowork_web'}` → WebSocket
  `/api/aioffice/v1/cowork/sessions/{sid}/sandbox/completions/ws` → 发 `user.input`
  （`expect_model:'plan_pro'`、`current_mode:'agent'`、`permission_mode:'default'`、
  `client_ingress:'native'`、`headers@data:{client_type:'lingxi_claw',open_position:'clawapp'}`）→
  等 `run.end`（`credit_consumed`）→ `DELETE /api/public/v1/sessions/{sid}` 清理会话。
  2026-12-24 实测扣 1 智点、`run.end` 后 0.2 秒任务变 claimable。WS 客户端是
  `lib/ws-lite.js`（基于 `node:tls`，支持握手携带 Cookie，无第三方依赖）。
- **app-server RPC（兜底）** `runExpertChatOnce`：本机 `lingxi.exe --stdin` + `pro` 模型，扣约 2 智点。
- **通道顺序与冲突**：`httpEnabled` 开着就先 HTTP；失败或没点亮才走 RPC。`rpc` 客户端懒创建，
  只在真要走 RPC 时才启动。`runDailyExpert` 内有模块级单飞表（`date:accountId`），
  同一账号同一天的并发触发复用同一个 Promise；上游已是 `claimable`/`claimed` 时不发对话。
  实际用的通道记在 `~/.dsh/dsh-connect-lingxi.autoexpert.json` 的 `via` 字段（`http`/`rpc`）。

---

## 协议漂移

硬编码 `protocol_version: '2026-08-13'`，实测匹配 lingxi 166 / 客户端 1.3.47。

代码做了漂移检测：版本不匹配时 warn 但**不阻断** —— 万一只是版本号变了字段没变，
硬拦反而误伤。

灵犀升级后如果专家模式起不来，先看设置卡片里的 `lastError`。
