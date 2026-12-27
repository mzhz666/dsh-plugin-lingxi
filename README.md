# dsh-plugin-lingxi

把 **WPS 灵犀**（金山办公 AI 助手）接入 [DeepSeek Harness](https://github.com/deepseek-ai/dsh)。

接入后，在 DSH 的模型选择器里就能选灵犀的 14 个真实模型，支持**原生工具调用**
和**图片输入**，用你自己的灵犀账号对话、跑工具、消耗智点 —— 和用其他 provider
没有区别。

> **安装时用 `dsh-plugin-lingxi`。** npm 包名、GitHub 仓库名、插件市场条目
> 现在完全一致（市场里显示 `mzhz666/dsh-plugin-lingxi`）。

---

> ## ⚠️ 使用前必读：账号可能被封（作者已经中过）
>
> **这个插件会让你的 WPS 账号被金山风控封禁，导致灵犀在官方客户端里也无法使用。**
>
> 这不是理论风险 —— **开发者本人的账号曾因此被封过**（2026-12-01 被封，12-03 恢复）。
> 症状是对话接口返回 `403 PermissionDenied`，而客户端、网页版、手机 APP
> 同时报「暂无使用权限(403000001)」。
>
> WPS 官方论坛的[明确回复](https://bbs.wps.cn/topic/103035)（@金山办公）：
>
> > 「目前会对**反代等灰产手段**进行风控，触发风控系统封禁会提示这个。
> > 如有问题可以点击反馈申诉」
>
> **为什么会命中**：从上游视角看，第三方程序复用你的 Cookie 调用私有接口，
> 和「代理转发、账号共享」在行为特征上无法区分 —— 即使你只是自己用。
>
> **封了之后**：
> - 智点余额不会退回（余额本身还在，但用不了）
> - 没有找到「自动解封」的证据，只能走官方申诉
> - 申诉不一定通过
>
> **如果你不能接受这个风险，请不要安装。**
> 如果你只是想在 DSH 里用 AI，有大量官方支持的正规 provider 可选。

---

## 它提供什么

| provider | 模型 | 工具调用 | 看图 | 需要客户端 | 定位 |
| --- | --- | --- | --- | --- | --- |
| **`lingxi-http`** | **14 个真实模型** | ✅ **原生 `tool_calls`** | ✅ | ❌ 不需要 | **默认，推荐** |
| `lingxi-rpc` | 同一批 14 个 | ⚠️ 提示词模拟 | ✅ | ✅ 需要 | 备用通道 |
| `lingxi` | 1 个（`model-s`） | ❌ 上游已砍 | ❌ | ❌ 不需要 | 免费兜底，仅对话 |

三条通道的开关都在**插件设置卡片顶部**，带实时状态（运行中 / 未就绪 / 已关闭）。

**默认只开 `lingxi-http`。** 你只需要登录，不需要装任何客户端。

兼容 DSH 0.3.x（含 0.3.0-rc.5，实机验证）与 0.4.x 预发布（已按 0.4.0-alpha.1 / 0.4.0-rc.1 源码适配并核对，0.4 未实机运行）。

各版本更新内容见 [CHANGELOG.md](CHANGELOG.md)。

---

## 安装

### 1. 安装

**方式 A：用 dsh 的插件命令（推荐）**

```powershell
# 从 npm 装
dsh plugin --profile desktop add dsh-plugin-lingxi

# 或者直接从 GitHub 装（不需要 npm 上有包）
dsh plugin --profile desktop add github:mzhz666/dsh-plugin-lingxi
```

两条命令装出来的东西**完全一样** —— `package.json` 的 `name` 都是 `dsh-plugin-lingxi`，
所以落在 `node_modules/dsh-plugin-lingxi/`，行为没有区别。

**方式 B：手动放进 profile**

```powershell
# 从 npm 装到 profile
cd "$env:USERPROFILE\.dsh\profiles\desktop"
pnpm add dsh-plugin-lingxi
```

或者从源码拷（改代码调试时用）：

```powershell
git clone https://github.com/mzhz666/dsh-plugin-lingxi.git `
  "$env:USERPROFILE\.dsh\plugins\dsh-plugin-lingxi"

$src = "$env:USERPROFILE\.dsh\plugins\dsh-plugin-lingxi"
$dst = "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-plugin-lingxi"
Copy-Item $src $dst -Recurse -Force
```

### 2. 登录

在 DSH 的「设置 → 插件 → DSH Connect 灵犀」里点**扫码登录**。

如果本机已登录过灵犀客户端，可以省掉扫码 —— **完全退出灵犀**（托盘也要退），然后：

```powershell
cd "$env:USERPROFILE\.dsh\plugins\dsh-plugin-lingxi"
powershell -ExecutionPolicy Bypass -File .\refresh-lingxi-cred.ps1
```

这会从客户端的 Chromium Cookie 库里解出 `kso_sid` / `wps_sid` 写到 `~/.dsh/lingxi-cred.json`。
脚本做的是本地离线解密，不联网、不上传任何东西。

#### 换设备：导出 / 导入账号

扫码登录要开本机的 Edge / Chrome 才能读到 Cookie，而 `BROWSER_CANDIDATES`
里全是 `%ProgramFiles%\...` 的 Windows 路径 —— **Linux、macOS、手机上都找不到浏览器**。

所以设置卡片里有「账号迁移」：

1. **电脑上**：登录好 → 点「导出账号」→ 复制文本框里的 JSON
2. **新设备上**：点「导入账号」→ 粘贴 → 「校验」→ 「确认导入」

> **手机上能用这套流程。** 已在 DSH Go（Android，本机引擎）实测通过：
> 从电脑导出、在 DSH Go 的插件设置卡片里导入，导入后智点余额正常显示。
>
> 但要注意：**扫码登录在手机上永远不可用**（没有 Edge/Chrome），
> 只能用导入。凭据过期后要重新从电脑导出一次。

文件是一个 JSON 数组，长这样：

```json
[
  {
    "uid": "219197910",
    "kso_sid": "...",
    "wps_sid": "...",
    "nickname": "MZHZ",
    "captured_at": "2026-12-08T..."
  }
]
```

校验那一步只显示「有几条、字段全不全」，**不会把 Cookie 明文打出来** ——
可以先确认文件对不对，再决定贴不贴进聊天窗口。

⚠️ **`kso_sid` / `wps_sid` 等同于账号密码。** 导出的内容别发给别人，
用完记得删。这两个值会过期，过期后要重新从电脑导出。

### 3. 重启 DSH

模型选择器里会出现 14 个模型。

### 4. 挑模型（可选）

设置卡片里的「模型启用」可以逐项勾选，列表带**智点倍率**（`hy4-flash` 是 0.04x，
`kimi-k3` 是 1.60x），勾之前就知道哪个费智点。

---

## 每日自动签到

默认开启，每天 `00:05` 自动领智点（**不消耗任何模型 token**）。

设置卡片里可以：

- **开关**：点复选框直接开/关，不用重启
- **改时间**：选小时与分钟，立即生效
- **立即手动签到**：错过定时、或想确认今天签没签时用

自动签到和手动签到**不是重复功能** —— 前者到点自动领，后者是现在领一次。
两者调同一个上游接口，重复领会被上游拒绝（回 `skipped`），不会多领也不会白扣。

卡片上还有近 7 天网格，能一眼看出连续签到情况。

### 灵犀 2.0「成长计划」（2026-12-22 起）

灵犀客户端 2.0 起签到改成了「灵犀成长计划」，插件已同步：

- **每日登录奖励**（即签到）：体验版每天 100 智点、每月上限 1,500；订阅用户每天 200、无月度上限；领取后 31 天有效。签到接口换成 `GET /api/public/v1/growth_plan` + `POST /api/public/v1/growth_plan/tasks/{task_key}/claim`。月度额度领满会返回 `limit_reached`，界面显示「本月已领满」。
- **连续活跃奖励**：连续完成「专家模式」对话 3 / 7 / 14 / 28 天，分别发 100 / 200 / 300 / 500 智点（订阅翻倍）；节点可领时带 `period_key`，领奖 body 为 `{ period_key }`。设置卡片里**可领的节点直接显示「领取」按钮**（2026-12-27 修：此前节点只显示不可点的「可领」文字、`pending_rewards` 为空时领不了）。
- **每日任务**：每日专家模式对话 +50 智点。
- **成长任务**：下载客户端 +800、定时任务 / 记忆 / 云文档 / 技能各 +100（一次性）。

### 体验版每月免费权益（800 智点，2026-12-26 新增）

灵犀体验版每月还有一笔 **800 智点** 的免费权益（官方客户端里叫「体验版每月免费权益」，每月 1 号重置）。
它**不在成长计划里**，而是一个独立接口：

- 状态：`POST /api/public/v1/privileges/monthly/status`。本机账号实测返回 `status: manual_claim`、`reward_amount: 800`、`auto_claim_enabled: false`、`captcha: { type: geetest, captcha_id }`。
- 自动发放：`POST /api/public/v1/privileges/monthly/auto_claim`，**只有白名单账号**（`status: auto_claim`）才能不走验证直接到账；实测本机账号调它仍返回 `manual_claim / granted_amount: 0`。
- 手动领取：`POST /api/public/v1/privileges/monthly/claim`，body 为 `{ captcha_type: 'geetest', captcha_params: '{"lot_number","captcha_output","pass_token","gen_time"}' }`，必须带**真过极验（Geetest v4）滑块**的验证结果，服务端才会发放。

插件怎么做的（设置卡片 → 智点页 → 「体验版每月免费权益」）：

- 打开卡片时显示本月状态：可领 / 本月已领取（+800）/ 下次可领日期；
- 点「立即领取」→ 插件在本机起一个一次性回环小页面并打开一个 Edge/Chrome 小窗口，页面用极验官方 `gt4.js` 渲染滑块，**由你亲自拖动通过**；通过后插件把 `getValidate()` 的四个字段提交给领取接口，成功后自动回读余额并关闭窗口（全程不把 cookie 交给页面，验证结果不缓存、不重放）；
- `auto_claim` 白名单账号（`auto_claim_enabled: true`）无需滑块，点一下由上游直接发放；
- 这一步**没有**做成后台静默自动领：服务端要求极验人机验证，只有你本人交互通过才会发，这是上游的规则。

接口封装见 `lib/monthly-privilege.js`，交互流程见 `lib/monthly-claim-flow.js`，路由为 `GET /plugins/dsh-plugin-lingxi/monthly`（查状态）与 `POST /plugins/dsh-plugin-lingxi/monthly/claim`（领取）。

### 每日专家模式对话 +50（自动，可选）
成长计划里 `daily_expert_mode` 要求「用专家模式完成一次对话」。插件可以每天自动做一次：

- **两条能点亮任务的通道**（都真扣智点，记录里 `via` 字段注明实际用的通道）：
  - **HTTP 云端专家（优先）**：纯 HTTP/WS 打 `lingxi.wps.cn` —— 建 `cowork_web` 会话 → 连
    `/api/aioffice/v1/cowork/sessions/{sid}/sandbox/completions/ws` → 发 `user.input`
    （`expect_model: "plan_pro"`、`client_ingress: "native"`、`headers@data: {client_type:"lingxi_claw", open_position:"clawapp"}`）。
    **不需要本机灵犀客户端**，只要登录 cookie；实测 `run.end` 后任务立刻变 claimable，扣 **1 智点**。
  - **app-server RPC（兜底）**：本机 `lingxi.exe --stdin`，`model: { provider:'lingxi', model_name:'pro' }`，实测扣约 2 智点。
  - 不算数的旧路径：HTTP agent 通道 `lingxi-http` 的模型对话（哪怕带 `with_expert`）、以及 RPC 的 `hy4-flash` 会话 —— 任务仍 incomplete。
- **通道选择**：`httpEnabled` 开着就先走 HTTP；HTTP 报错、或回了话但任务没点亮，才回退到 RPC（需要本机装有灵犀客户端）。
  `httpEnabled` 关掉时只走 RPC。两条都开着时先 HTTP、成功了就不再碰 RPC。
- **不冲突 / 不重复**：每个账号每天只发一次 —— 跑前先看上游任务状态（`claimed` 跳过、`claimable` 只领不发）；
  同账号同一天的并发触发（定时任务与手动「立即执行」撞车、或双通道）在 `auto-expert.js` 里有单飞表合并成一次。
- **成本**：一句「好」→ 专家模型回一句。HTTP 云端约 1 智点、RPC 约 2 智点换 +50，净赚约 48~49。
- **开关**：设置卡片「每日专家模式对话 +50」块里的开关（`autoExpertChat`，默认**关**）。
  开启后由**独立的定时器**每天到点执行（不再挂在自动签到的 tick 上，签到关掉或失败都不影响它）；
  默认 00:10，可在卡片里单独选时间（`autoExpertChatHour` / `autoExpertChatMinute`）；多账号逐个跑。
- **随机浮动（2026-12-24 起）**：自动签到与专家对话都受 `autoJitter` 控制（默认开）。每天第一次评估时在
  基准时间 ± `autoJitterSec`（60~120 秒，默认 90）内随机一个**当天固定**的目标时刻，存入
  `~/.dsh/dsh-connect-lingxi.schedule.json`，之后到点才执行、跨重启不变。开了浮动后实际执行时间
  **绝不早于当天 00:02:00**（`autoJitterEarliestMinute`，默认 2 分钟）——避免负向浮动把签到推到前一天；
  基准早于 00:02 时窗口整体从 00:02 起算。当天已成功执行后不再触发（`ranAt`）；失败 5 分钟后重试，最多 3 次；
  跨天自动重抽。可在卡片里开关与选幅度，最早时刻在设置文件里调 `autoJitterEarliestMinute`。
- **手动**：同一块的「立即执行一次」或 `POST /plugins/dsh-plugin-lingxi/expert`。
- **不重复（本地记录）**：`~/.dsh/dsh-connect-lingxi.autoexpert.json`；跑前先看上游任务状态，
  已经是 `claimable` 就只领不发对话，`claimed` 就直接跳过。
- **依赖**：HTTP 云端专家只依赖登录 cookie；RPC 兜底才需要本机装有灵犀客户端（`lingxi.exe --stdin`，独立懒启动）。

老接口 `/api/public/v1/tasks` 仍可用但已过时（7 天签到周期被换掉）。
插件优先走成长计划接口，拿不到时回落老接口，界面自动切换两套展示。

### HTTP 通道 DSML 兜底（2026-12-22）

`lingxi-http` 通道下，模型偶尔不走原生 `tool_calls`，而是把工具调用写成 DSML 文本
（`<｜DSML｜tool_calls><｜DSML｜invoke name="…">…` 及其双竖线/空格/`calls` 别名变体）
直接放进正文，DSH 会把整段标记当普通文字渲染、工具不执行。

`lib/dsml-fallback.js` 会在 `http-chat.js` 的出站方向做兜底还原，条件全部满足才介入：
请求带了 tools、上游没有原生 `tool_calls`、正文出现完整闭合的 DSML 块、工具名在本次
传给上游的 tools 列表里、参数是合法 JSON 对象、标记不在 Markdown 代码围栏内。
任何一条不满足就原样当文本输出。流式下跨分片的标记会先缓冲到闭标签；上游中途报错
时已缓冲文本照样放出，不丢字。原生 `tool_calls` 与纯对话路径完全不受影响。

---

## 图片输入

**两条通道都支持看图**，但机制不同：

| | `lingxi-http` | `lingxi-rpc` |
|---|---|---|
| 支持 | 是 | 是 |
| 机制 | 图片作为 `image_url` 分段直发 chat 端点 | 给模型**本地文件路径**，它自己调 `view_image` |
| 需要客户端 | 不需要 | 需要 |
| 依赖 DSH 附件服务 | 需要（`attachments`） | 不需要 |

> 如果你的宿主 profile 没有 `attachments` 服务（headless 之类），HTTP 通道的模型
> 就只声明文本输入，图会被换成占位符 —— 这是 DSH 的降级行为，不是崩溃。

### 实测能力（2026-11-30）

都是「文件名无线索 + 无法靠像素统计猜到」的图：

| 图 | 通道 | 结果 |
|---|---|---|
| 白底蓝环 96×96 | RPC | `"蓝色的圆环（空心圆）…外径约 86 像素，内孔直径约 46 像素"` |
| 白底蓝环 96×96 | HTTP | `"blue ring or circle with a white center, resembling a donut"` |
| 黄黑条纹 80×80 | HTTP | `"黄色和黑色相间的竖条纹…通常被用作警示标志"` |
| 黑色三角 80×80 | HTTP | `"solid black, downward-pointing triangle"` |
| 纯绿 80×80 | HTTP | 5/5 全部正确 |

图片 token 约占 **180**（`prompt_tokens` 从 32 涨到 214）。

### 一个容易踩的坑：分段 content 一半能用

上游对 `content` 形状的要求是**条件性的**：

| 输入 | 结果 |
|---|---|
| `content: '纯字符串'` | 200 |
| `content: [{type:'text'}]`（**纯文本**分段） | `400 InvalidArgument` |
| `content: [{type:'text'}, {type:'image_url'}]` | **200，能看图** |

所以归一逻辑必须是：

- **没有图片** → 展平成字符串
- **有图片** → 保持分段数组

实现在 `lib/lingxi-http.js` 的 `flattenContent`，注释有完整记录。

> 早期版本把这条通道判定为「不支持图片」，直接把 image 分段丢掉 —— 依据是
> 2026-11-29 的实测（当时确实全失败）和同类项目 2026-11-10 的记录。
> **那个结论在当时是对的，上游后来放开了。**

---

## 已知限制

| 限制 | 原因（实测结论） |
| --- | --- |
| **不能插话** | HTTP 通道没有 steer 端点（试了 4 个路径全 404）；RPC 的 `run/steer` 返回 `NoImpl`。上游根本没实现 |
| **`lingxi-rpc` 的工具调用不如 HTTP 稳** | 它是提示词模拟，`deepseek-v4.1-flash` / `GLM-5.4` 比较稳，`kimi-k3` 偶尔会绕过去 |
| **账号可能被风控封禁** | 这是最严重的风险，见上方「使用前必读」。第三方程序调用私有接口，在协议层和反代无法区分。开发者账号已实际中过招（2026-12-01 封、12-03 恢复） |
| **协议可能随灵犀升级漂移** | 走的是未公开的内部接口，灵犀改一次就可能失效 |

> **缓存 token 是正常的。** 上游返回真实的 `cached_tokens`，命中时能看到具体数字
> （实测：同一段 prompt 第二次请求命中 256 个）。这项能力 RPC 和 HTTP 通道都支持，
> 之前的版本曾误标为「常为 0」。



---

## 常见问题

**Q：模型选择器里只有一个模型？**

检查设置卡片顶部的通道状态。可能原因：

1. 模型启用里只勾了 1 个 → 点「全部启用」
2. HTTP 通道显示「未就绪」→ 登录态过期，重新扫码
3. 本地有残留设置 → 删掉 `~/.dsh/dsh-connect-lingxi.settings.json` 重启

**Q：报 `InvalidArgument | 参数错误`？**

这是上游对请求形状的拒绝。日志里会打出「请求形状」，带 `roles=` / `content=` / `tools=`
等信息。把那一行贴到 issue 里即可定位。

**Q：报 `Unknown provider: lingxi-rpc`？**

已在 3.1.2 修复：`lingxi-rpc` 现在始终注册，关着时会自动转发到 HTTP 通道。
升级到最新版即可。

**Q：报 `Stream ended without finish_reason`？**

已在 3.2.0 修复。升级即可。

**Q：需要装灵犀客户端吗？**

**不需要。** 默认的 `lingxi-http` 通道只要登录态，**每轮智点消耗都实时显示**
（挂在 assistant 回复底部的「灵犀 · 本轮消耗 X 智点」：每一步结束后按官方 `credits/balance` 的差值实时累计，工具调用步骤同样即时计入；对话一有回复落定，输入框贴士也会自动刷新余额）。

- 同一时刻只有一个调用在结束时，实时值就是最终账单的精确扣费。
- 多个调用同时结束（例如工具步与标题生成重叠）时，差值按个数均分，本轮合计显示「约 N 智点（并发估算，稍后按账单校正）」，
  同时把每一步登记到本地对账文件；约 10 分钟后官方账单（`transaction/list/v2`）
  出现对应记录，插件按 `session_id` + `run_id` 自动换成账单里的权威值（界面会轮询
  宿主路由 `/plugins/dsh-plugin-lingxi/credit-turns`，无需刷新页面）。
- 实时值没测出来（网络抖动等）的步骤在本轮里标为「N 步账单待结算」，同样在对上账单后补上。
- 对账文件在 `~/.dsh/dsh-connect-lingxi.credits.json`，只保存关联 id 与金额，
  不保存对话内容；账单查询是只读 GET，约每几分钟一次，直到对上或超时（约 45 分钟）。
- **宿主内部调用也计入「本轮消耗」**：标题生成、时间线报告、压缩摘要等调用同样真扣智点。它们带
  `purpose` 与宿主会话 id 走同一条通道，由 `credit-meter` 单独记为 `kind:'internal'` 并照常对账；
  界面按发起时间把它们归到所在的那一轮，和对话步骤合并显示，并在括号里注明其中有多少来自内部调用
  （例如「灵犀 · 本轮消耗 15 智点（含 2 次内部调用 14 智点）」）。这样各轮页脚之和等于账户实际扣费；
  测试/测速等无从归属的调用仍只参与余额差计量，不落记录、不显示。

只有你主动打开备用通道 `lingxi-rpc` 时才需要客户端。

---

## 技术细节

实现原理、协议坑、实测数据都在单独文档里：

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) —— 三条通道的架构、协议细节、模型清单
- [`docs/TOOL-CALLING.md`](docs/TOOL-CALLING.md) —— 工具调用：原生 vs 提示词模拟
- [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) —— 踩过的坑与修复记录

想贡献代码看 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

---

## 卸载

1. 删掉插件目录（npm 装的在 `~/.dsh/profiles/desktop/node_modules/dsh-plugin-lingxi`，
   源码装的在 `~/.dsh/plugins/<你起的目录名>`）
2. 删掉 `~/.dsh/lingxi-cred.json` —— 这是你的凭据
3. 删掉本地状态（可选，删了就丢签到记录与勾选）：
   - `~/.dsh/dsh-connect-lingxi.settings.json`
   - `~/.dsh/dsh-connect-lingxi.autocheckin.json`

> 两个状态文件的文件名带 `dsh-connect-lingxi` 前缀，是插件早期版本留下的路径。
> 现在没改是因为改了会让老用户的配置失效。
4. 重启 DSH

---

## 免责与合规

- 这是**第三方工具**，与金山办公（WPS）无关，未获其授权或认可。
- 你需要**自己的 WPS 账号**。插件不提供、不共享任何账号。
- `refresh-lingxi-cred.ps1` 会**解密本机浏览器的 Cookie 库**来读取登录态。这是它工作的
  必要步骤，全程本地完成、不联网。你可以不用它，改走扫码登录。
- 插件走的是灵犀**未公开的内部接口**，属于逆向工程范畴。
  使用它是否符合 WPS 的服务条款，**由你自己判断和承担**。
- **账号封禁风险**：WPS 已明确将「反代等灰产手段」列为风控对象。
  本插件的调用方式在协议层与之无法区分，**开发者本人的账号曾因此被封过**
  （2026-12-01 触发，三天后恢复，期间智点不可用、只能走官方申诉）。
  **作者不对你账号的任何后果负责，包括封禁、智点损失、数据丢失。**
- **不要在重要账号上使用。** 如果你的 WPS 账号绑定了工作文档、企业协作或付费订阅，
  请先用小号验证，或者干脆不要在这个账号上用。
- 作者不对因使用本插件导致的服务中断、协议变更导致的失效负责。

## 致谢

- **[@Simon404Error](https://github.com/Simon404Error)** —— 多账号凭据存储
  与签到分账的设计与实现，来自
  [PR #1](https://github.com/mzhz666/dsh-plugin-lingxi/pull/1)。

  他贡献的部分：`lib/credential-store.js` 的基础实现、
  `test/credential-store.test.mjs`、`test/autocheckin-multi.test.mjs`（两个测试文件未作修改）。
  `__legacy__` 迁移位、按 uid 幂等、纯函数可离线单测这些思路都是他提出的。

  在此基础上我加了：`note` 字段（用户备注，与自动获取的 `nickname` 分开）、
  `updateAccountNickname`、以及「登出只移除当前账号」的语义修正。

## 许可

MIT
