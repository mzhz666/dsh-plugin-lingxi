# 更新日志

## v4.5.0（2026-12-27）

### 连续活跃奖励节点可直接领取（2026-12-27）

- **2026-12-27 补：全量审计不漏项** —— `milestones` 改为遍历全部（不再只看 `[0]`）；节点自带 `task_key` 时优先用它（否则继承所属里程碑）；`pending_rewards` 与 `nodes` 中同 `period_key` 的条目去重不重复画（官方按 period_key 去重计数）；后端 `growthToTasks` 对未知 `frequency` 的任务兜底进 `oneTime` 列表不丢；`rewardRow` 对 `expired` 显示「已过期」。对齐官方客户端 `pendingClaimCount` 的统计口径：`login_reward + tasks` 的 claimable + 各里程碑 `nodes ∪ pending_rewards` 中 `status==='claimable' && period_key` 按 period_key 去重。回归：`test/growth-plan-mapping.test.mjs` 7 条、`test-milestone-claim-ui.mjs` 扩到 23 项。

- **问题**：成长计划里程碑（连续活跃奖励 3/7/14/28 天）界面把节点画成静态格子，`claimable` 只显示「可领」文字；下面的领取行只读 `pending_rewards`，而实测账号的第 7 天节点 `status: claimable`、`periodKey: 20261221_d7` 在 `nodes` 里、`pending_rewards` 为空 → 插件里领不了。
- **修法**：`lib/client.js` 里 `status === 'claimable' && periodKey` 的节点渲染「领取」按钮，点击走既有 `doClaim` → `POST /plugins/dsh-plugin-lingxi/claim { taskKey: 'expert_dialogue_milestone', kind: 'milestone', periodKey }` → `growth-plan.js` 的 `POST /growth_plan/tasks/{taskKey}/claim { period_key }`；后端无需改动。
- 回归：`E:\work\_lx_probe\keep\test-milestone-claim-ui.mjs`（迷你 React 挂载真实 `CreditsPanel`，mock api 验证按钮只出现在 claimable 节点、请求体、成功刷新、失败提示、pendingRewards 兼容）。

### 体验版每月免费权益（800 智点）领取（2026-12-26）

- 新增 `lib/monthly-privilege.js`（接口封装）与 `lib/monthly-claim-flow.js`（交互流程），设置卡片智点页新增「体验版每月免费权益」区块：`GET /plugins/dsh-plugin-lingxi/monthly` 查状态、`POST /plugins/dsh-plugin-lingxi/monthly/claim` 领取；`/credits` 路由一并返回 `monthly`。
- 上游规则（从灵犀桌面客户端 2.0.0 renderer 包与实时抓包确认）：`POST /api/public/v1/privileges/monthly/status` → `manual_claim` 时需要**极验（Geetest v4）滑块**，通过后 `POST …/claim` 带 `{ captcha_type: 'geetest', captcha_params }` 才发放；白名单 `auto_claim` 账号才可由 `POST …/auto_claim` 直接发放。实测本机账号 `manual_claim / 800 智点 / auto_claim_enabled:false`，`auto_claim` 返回 `granted_amount: 0`。
- 交互：点「立即领取」打开插件自己的回环验证窗口（Edge/Chrome `--app`，官方 `gt4.js` 渲染滑块），用户亲自通过后插件代为提交并回读余额；窗口页不接触 cookie，验证结果不缓存不重放。**未做静默自动领取**（上游要求人机验证）。
- 单测 `test/monthly-privilege.test.mjs` 15 条（已加入 `npm test`）；另用真实 Edge 窗口跑通「状态 → 滑块 → 提交 → 成功」全链路（领取接口用 mock 拦截，未真实消耗/领取）。

### 思考档位按上游声明如实映射（2026-12-26）

- **问题**：DSH 的 `getSupportedThinkingLevels` 只隐藏 `thinkingLevelMap` 里值为 `null` 的档位，未写的键（`undefined`）会被当作支持。旧实现只写了 `off` 与上游声明的档位，导致有档位的模型在选择器里多出上游不存在的 `minimal`、`medium`（共 6 档），没有档位的模型也出现 5 档假档位。
- **修法**：新增 `lib/thinking-levels.js` 的 `thinkingLevelMetaFor`，把 DSH 认识的 7 个档位全部显式写出：上游声明过的（当前是 `low` / `high` / `max`）映射为自身，其余（含 `off`）写 `null`。
- **没有 `reasoning_efforts` 的模型**（`pro` / `max` / `mimo-v2.6-pro` / `hy4` / `hy4-flash` 等）：`reasoning: false`，DSH 不再显示思考档位菜单；思考文本照常显示（pi-ai 与 DSH 的 reasoning 块组装都不看 `model.reasoning`）。
- **免费通道 `lingxi`**：只有 `off` / `high` 两态，其余档位显式写 `null`。
- **依据**：2026-12-26 实测上游 HTTP `/sessions/plans` 与 RPC `model/list` 都只返回 `["low","high","max"]` 或没有该字段；官方灵犀客户端内置模型也只渲染低/高/超高，没有档位的模型无此控件。单测见 `test/thinking-levels.test.mjs`。
- **注意**：旧会话里如果保存过 `medium` 等现在不再提供的档位，DSH 会报 `UNSUPPORTED_REASONING_EFFORT`，在模型选择器里重新选一次真实档位（或改选其他模型）即可。

### 适配 DSH 0.4.0（0.4.0-alpha.1）

- **兼容范围放宽**：`peerDependencies` 增加 `>=0.4.0-alpha.1 <0.5.0-0` 分支（`dsh-llm` / `dsh-llm-pi-ai` / `dsh-settings`），并补上 DSH 0.4 依赖的 `cordis 4.2.2-alpha.3`、`schemastery 3.20.2-alpha.3` 预发布版本分支；0.3.x 与更早版本仍照旧满足。
- **前端聊天快照兼容层**：DSH 0.4 移除了 `ChatSnapshot.legacy`（`legacy.nodes` / `legacy.turnTimings`）。新增 `chatNodesOf` / `turnTimingsOf` / `normalizeChatNode040` 统一两代快照形状：
  - 0.3：继续读 `snapshot.legacy.nodes`、`snapshot.legacy.turnTimings`；
  - 0.4：读 `snapshot.nodes.values()` 的 `assistant-step` 节点（`data.turn / data.time / data.usage` 与 `data.finalNode.messageId / time / usage / interrupted`），轮次时间取 `snapshot.timeline.turns` 的 `start.time` / `end.time`；
  - 归一结果按原始数组 / 对象缓存，保持 `useChat` 选择器引用稳定。
  - 消息底部「灵犀 · 本轮消耗」、输入框贴士弹层「最近一轮」、回复落定后约 1 秒自动刷新余额在 0.4 上继续工作。
- **图片预算补齐**：`IMAGE_BUDGET` 增加 `requestImageBudgetCount: 20`。DSH 0.3.0-rc.5 与 0.4 的 `resolveImageRequestBudget` 都要除以该值，缺省时会算出 `NaN` 字节上限。
- **pi-ai 1.11 鉴权上下文**：`INERT_AUTH` 增加惰性的 `authContext.env()` / `fileExists()`，不再让 pi-ai 去读宿主环境变量或探测文件。

### 验证口径

- 依据 npm 上 `@deepseek-ai/dsh@0.4.0-alpha.1` 与 `@deepseek-ai/dsh@0.4.0-rc.1` 的源码逐项比对（rc.1：`dsh-llm-pi-ai` / `dsh-settings` / `dsh-host-webserver` / `dsh-client-ui-slots` / `dsh-web-frontend` / `dsh-web-app` 与 alpha.1 一致；`dsh-llm` 仅图片坐标提示等非破坏性改动，`registerAdapter` / `resolveCallWithInfo` / 思考档位判定不变；`cordis` 4.3.0 仅新增 task/namespace；`schemastery` 3.21.0 与 3.20.2-alpha.3 同字节；`pi-ai` 1.12.0 的 `openai-completions` / `models` 与 1.11.0 同字节；rc.1 客户端模块图新增 `dsh.client.external` 排序，插件的 `react` / `react-dom` 属基线共享模块、无需声明）。rc.1 自带 `evaluatePluginCompatibility` 对 v4.5.0 的 peer 范围判定为兼容。
- 用 0.4 真实节点 / timeline 形状构造快照做行为测试；本机仍为 DSH 0.3.0-rc.5（实机验证），**未在 0.4 实机运行**（rc.1 只做了源码级核对，未安装）。
- 实机验证（DSH 0.3.0-rc.5）：三类奖励、专家对话、每月 800 智点领取弹窗、连续活跃奖励第 7 天 +200 领取（`claimedAt` 与余额 +200 额度均对上）、成长计划全量审计；`npm test` 117/117。

## v4.4.0（2026-12-24）

### 智点消耗：更准、更及时

- **HTTP 通道补齐智点计量**：每次模型调用结束后按账户余额差实时计量智点（约 100ms 落账）；并发时均分估算并标「约」，约 10 分钟后按官方账单 `task_consumed` 自动校正。
- **宿主内部调用也计入「本轮消耗」**：标题生成、时间线报告等调用同样扣智点，现在会按发起时间归到所在轮次，显示为「含 N 次内部调用 X 智点」，不再漏算。实测一轮 29 步主对话 97 智点 + 内部调用 16 智点，与账户实际扣费 113 完全一致。
- **输入框智点贴士及时刷新**：
  - 点开贴士立即拉取最新余额（不再展示最长 3 分钟前的旧数字）；
  - 对话有回复落定后约 1 秒内自动刷新余额；
  - 弹层新增「最近一轮」消耗（已结算取账单值，未结算取实时值，含内部调用）；
  - 弹层打开时每 8 秒、贴士常驻时每 60 秒静默刷新；切回 DSH 窗口也会刷新一次。

### 每日专家模式对话 +50：HTTP / RPC 双通道

- **新增纯 HTTP/WS 云端专家通道**：走灵犀云端专家会话（`cowork_web` + `plan_pro`），不需要本机灵犀客户端，实测约扣 1 智点；`run.end` 后任务立即变为可领取。
- **app-server RPC + `pro` 模型保留为兜底**：约扣 2 智点；HTTP 关闭、失败或未点亮任务时才回退到 RPC。
- **不重复扣费**：同一账号同一天只发一次；先查上游任务状态，`claimable` 只领不发、`claimed` 直接跳过；定时任务与手动「立即执行」并发触发会合并为一次。
- **零依赖 WebSocket 客户端**：新增 `ws-lite`（仅用 Node 内置 `tls`），支持携带 Cookie 完成握手。

### 定时任务：独立定时器 + 随机浮动

- **每日专家对话改为独立定时器**：不再挂在自动签到之后，默认每天 **00:10**，可在设置卡片单独设置；签到关闭或失败都不影响专家任务。
- **执行时间随机浮动（默认开启）**：自动签到与专家对话各自在基准时间 **±60 / ±90 / ±120 秒**（默认 ±90 秒）内随机抽取当天固定的目标时刻，跨重启保持不变，减少整点脚本特征。
- **最早时间红线**：开启浮动后实际执行时间**不早于当天 00:02:00**，避免负向浮动落到前一天导致漏签。
- **重试与幂等**：失败 5 分钟后重试，每天最多 3 次；当天成功后不再重复触发；跨天自动重新抽签。

### 界面

- 自动签到卡片的排程收成一行：`签到 [时:分]  自动对话 [时:分]  浮动 开/关  [±幅度]`，并显示 `下次：签到 … · 自动对话 …`。
- 去掉「自动签到」与「每日专家模式对话」之间的分割线，合并为同一张自动任务卡片。
- 顶部「三条通道有什么区别？」对比表更新：模型数更正为 14；补上 HTTP 通道的智点消耗状态；新增「看图」「每日专家对话 +50」两行。
- 专家对话块的说明文案更新为双通道与最新扣费口径。

### 其他

- HTTP 通道新增 DSML 文本式工具调用的兜底解析（模型偶尔把 tool call 当正文输出时仍能执行）。
- 新增智点计量、内部调用捕获、双通道专家任务、排程随机浮动等自动化测试；`npm test` 共 89 项通过。

### 升级提示

- 更新后请重启 DSH（模型通道需要重建连接）；新版贴士界面刷新一次页面即可生效。
- 专家模式对话任务仍是可选开关（`autoExpertChat`，默认关闭），在「灵犀 (WPS)」设置卡片里开启。
- 升级前已结束的旧会话不追溯内部调用记录；升级后的新对话开始生效。
