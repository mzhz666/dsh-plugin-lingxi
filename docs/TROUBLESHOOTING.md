# 排障与历史修复记录

用户遇到问题先看 [README 的常见问题](../README.md#常见问题)。这份文档更深一层：
**每个症状的根因是什么、当时怎么修的**。

---

## 模型列表为空 / 只有「直接 model-s」

### 根因

`model-s` 是灵犀免费通道的固定模型名。早期版本给它挂了 11 个假模型名
（`lingxi-expert` provider），实际全部跑 `model-s`。

`expect_model` 实测 **8 种写法全部无效**：传 `deepseek-v4.1-flash` / `kimi-k3` /
`zzz-fake-999` / 空字符串，响应里的 `model` 字段恒定是 `model-s`。

### 已修

2.0.0 删掉了 `lingxi-expert`。现在真模型只走 `lingxi-rpc`。

---

## 智点不降 / token 偏低

同上面：假模型通道走的是免费接口，不消耗智点。

`lingxi-rpc` 能拿到真实智点（`run.end` 的 `credit_consumed`）和真实 token
（`token_usage.updated`）。

`lingxi-http` 的对话 SSE 里没有智点字段，但流结束后插件会只读查一次账本
（`GET /api/public/v1/credits/transaction/list/v2?type=expense`），按本轮
`session_id` 对出 `task_consumed` / `actual_deducted`。查不到就显示「未计价」，
不影响对话。回复底部的「灵犀 · 本轮消耗 X 智点」来自这个机制（两条通道都支持）。

---

## 缓存 token 永远是 0

**上游从不返回缓存命中数。** 五条路径都验证过：

1. 免费通道 SSE 全部叶子键——29 个键里没有 cache 相关
2. 响应头——没有
3. cowork 的 `c_token_usage`——没有 cache 字段
4. 13 个候选端点——全 404
5. 智点余额变化——请求前后不变

所以插件明确报 `prompt_tokens_details.cached_tokens: 0` 且
`cache_data_available: false`，**不假装有**。

---

## 上下文超限但没报错

早期版本把上游的超限错误吞掉了。修法：识别超限类错误后显式抛 `context_length_exceeded`。

**2026-12-15 更新**：`LINGXI_CONTEXT_WINDOW` 已从 300000 恢复为上游真值 **1048576**，
不再给 `contextWindow` 封顶；什么时候压缩交给 DSH 的 `compaction-basic`
（默认 80% 阈值），上游自己的 `compaction_limit` 是 350000。

同时 `maxTokens` 改为 `min(上游 max_new_tokens, 窗口 × 0.25)` —— 有些模型的
`max_new_tokens` 等于甚至超过整个窗口（kimi-k3、doubao_seed_2_1_pro），
不收紧会让 DSH 算出负的压缩阈值、直接报 `TargetPressureConfigError`。

### 「30 万上限」不适用于 agent-runtime 通道（2026-12-15 实测）

下面这张表是 2026-11-24 的记录，但**它测的是旧 assistant 端点**
（`/api/aigc/v3/assistant/`），插件现在走的是
`/api/public/v1/agent-runtime/chat/completions`，两条通道限制不同。

实测反驳：一个真实会话跑到 `pressureTokens = 476,423`（占 1M 的 45.4%），
请求正常完成，既没报错也没静默返回空。

所以**不要**为「30 万」加主动压缩提示。让 DSH 按 80% 阈值（~72 万）正常压缩。

| 输入 | 结果（旧 assistant 端点，仅供参考） |
|---|---|
| 中文 390K 字符 | 通过 |
| 中文 420K 字符 | 失败 |
| 英文 1.2M 字符 | 通过 |
| 英文 1.5M 字符 | 失败 |

⚠️ 将来复测上限时**别再用 assistant 端点**，那条通道的结论不能代表 agent-runtime。

---

## 思考过程很长且重复

### 现场

2678 字符的思考里「不对」出现 67 次，正文只有 300 字。

### 两个成因

**成因 1：结尾指令写成了强制终止**

原来的提示词结尾：「不要再调用任何工具」。模型理解成「必须立刻给出最终答案」，
于是在多步任务里反复自我否定。

改成**判据式**：「先判断完成了吗」——多步任务成功率从 7/12 提升到 12/12。

**成因 2：缺参数时反复猜**

模型不知道按钮坐标时，会假设「1920 宽的窗口，右下角大概 x=1750」，
然后反复推翻自己（「不对…」89 次），最后仍填了个猜的值。

加了硬规则「不要猜参数值」后，行为变成直接说「我不知道，需要先截图识别」。

---

## 一轮做不完一件事

### 根因

同上（强制终止指令）。实测 12 次/变体 × 2 场景对照：

| 结尾指令 | 多步任务完成率 |
|---|---|
| 「不要再调用任何工具」 | 7/12 |
| 「先判断完成了吗」 | **12/12** |

---

## 图片输入崩溃

### 症状

```
pi-ai image input requires the durable attachment service
```

### 原因

在模型描述符里声明 `input: ['text', 'image']` 但没接 pi-ai 的附件服务。

### 已修

`input: ['text']` 恒不声明 image。上游协议也没给稳定的图片通道，
声明了只会让每个请求都失败。

---

## 模型描述符导致整轮失败

### 症状

```
TypeError: Cannot read properties of undefined (reading 'tiers')
```

### 原因

pi-ai 的 `calculateCost()` 会读 `model.cost.tiers`，模型对象缺 `cost` 时直接抛。

### 已修

```js
cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tiers: [] }
```

零价占位，不是真实计费。

---

## 设置保存失败 / 静默回滚

### 症状

设置卡片显示「保存失败」，或显示成功但重启后回滚。

### 根因

宿主 `settings.mutate` 对这个插件不可靠：插件 fiber 永远到不了 ACTIVE
（停在 LOADING），`entry.fiber.runtime.Config` 从未被填充。
`mutate()` 报 `No configurable plugin entry`，**每次写入都被静默丢弃**。

这是从 `dsh-connect-doubao` 的注释里学到的（它踩过同样的坑）。

### 已修

改用自己的设置文件 `~/.dsh/dsh-connect-lingxi.settings.json`，原子写
（临时文件 + rename）。

`Config` 里的字段必须用 `asVolatile()` 包，否则 `settings.describe()` 里
根本不出现这个插件。

---

## 保存后必须重启 DSH 才生效

> 2026-12-31 晚补充：**通道开关（`httpEnabled` / `rpcEnabled`）已改为保存即热生效**，不再需要重启 DSH（见 CHANGELOG v4.5.1「通道开关保存即热生效」）。下文是当年修复「模型启用勾选保存后不生效」的记录（`enabledModelIds`），仍然适用。

### 根因

DSH 客户端的 `ModelCatalogDirectory` 把模型目录缓存进一个 `status === 'ready'`
就短路返回的 store，只在四个宿主事件上重读：

- `llm/adapters-updated` ← 关键
- `settings/document-updated`
- `credentials/record-updated`
- `credentials/reference-updated`

不广播就没有任何东西通知客户端重读。

### 已修

保存后 `ctx.emit('llm/adapters-updated')`。照
`dsh-providers-hub/lib/catalog-broadcast.js` 的实现，带三条语义：

1. **同 tick 合并** —— 一次保存可能牵动多个调用点
2. **`queueMicrotask` 派发** —— 同步 emit 会让监听器重入
3. **`pending` 在 emit 之后才删** —— 否则 emit 期间的重入会形成广播风暴

---

## 会话同步到灵犀客户端

### 症状

在 DSH 里聊天，灵犀客户端的历史列表里也多出会话。

### 根因

早期用的 `cowork_client` session_type 是客户端可见的类型。

### 已修

改用 `cowork_timer_client`（不进客户端列表），并且每轮 `finally` 里
`session/delete` 清理。

---

## 打开客户端类应用闪退

### 症状

让插件打开哔哩哔哩 / aDrive / GameSir Connect 等 Electron 应用，
进程启动后立即静默退出（code=0，无报错）。

浏览器（Edge）却正常。

### 根因

`ELECTRON_RUN_AS_NODE=1` 被 DSH 主进程注入到子进程环境。

DSH 自己要用这个变量让同一个 Electron 二进制跑内部 Node 脚本
（`dsh-desktop-host`、`dsh-subprocess-local/runner.js`、
`computer-use-win/mcp/server.mjs`），但子进程默认继承环境，
于是漏到了 `desktop_launch` 启动的用户程序上。

任何 Electron 应用看到它就会把自己当成 Node 运行时，找不到入口脚本就退出。

实测对照（4 组，只改这一个变量）：

| 应用 | 有变量 | 剔掉后 |
|---|---|---|
| 哔哩哔哩 | 退出 | **存活** |
| aDrive | 退出 | **存活** |
| GameSir Connect | 退出 | **存活** |
| quark | 存活 | 存活（自带启动器） |

旁证：给应用传 `--enable-logging` 会回报 `bad option: --enable-logging` ——
只有以 Node 模式运行时才会这样拒绝 Electron 自己的开关。

### 这个不在本插件范围内

要先说明：这是 **DSH 的 `dsh-desktop-sidecar`** 的问题，不是本插件的。
修它是改 DSH 自带包，升级会被覆盖。

如果你遇到这个，两个选择：

1. 改 `dsh-desktop-sidecar/lib/index.js` 的 `spawnSafe`，启动时 `delete env.ELECTRON_RUN_AS_NODE`
2. 等 DSH 官方修

`ELECTRON_RUN_AS_NODE` **不能全局删** —— DSH 内部有 3 个进程靠它跑，
删了 DSH 自己会崩（实测清掉后 `DSH.exe script.js` 输出为空）。

---

## 灵犀客户端历史面板看不到内容

2.2.1 起这个面板从设置卡片移除了，代码保留。

原因：`rollout.jsonl` 里**也包含 RPC 通道自己的对话**（实测跑几十轮测试后多出
95 个会话），展示的是「RPC 已经实时给过你的东西」，但时机更晚、模型名全空、还会无限膨胀。

`/cowork` 路由仍然可用，想查客户端历史可以直接访问。

---

## 会话是旧的但代码改了没生效

### 症状

改了 `profiles/desktop/node_modules/dsh-plugin-lingxi/` 下的代码，文件时间戳确实是新的，
但 DSH 里跑的还是旧行为 —— 比如明明补了字段，还是报上一个版本的错。

### 根因

**DSH 进程启动时把插件读进内存了，ESM 模块有缓存，改磁盘不会热更新。**

真实案例（2026-11-30）：

```
23:20:58  DSH 启动
23:24:20  改了 profiles 里的 lib/index.js
00:05:43  用户发图，报的仍是旧代码的错
```

### 怎么判断

对比两个时间：

```powershell
# DSH 最早启动时间
Get-Process -Name 'DeepSeek Harness' | Sort-Object StartTime | Select-Object -First 1 -ExpandProperty StartTime

# 插件文件修改时间
(Get-Item "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-plugin-lingxi\lib\index.js").LastWriteTime
```

**如果启动时间早于文件修改时间 —— DSH 跑的一定是旧代码。**

### 修法

完整退出 DSH 再重开。不是关窗口，要从托盘退出，或者：

```powershell
Get-Process -Name 'DeepSeek Harness' | Stop-Process -Force
```

### 为什么写进文档

因为这个坑我踩了两次，两次都误判成「代码有问题」。第一次花了一小时重写逻辑，
第二次才想起查进程启动时间。

**改完插件后，先比时间，再怀疑代码。**

---

## 403 无权限 —— 账号被上游风控

### 症状

```
[灵犀 HTTP 错误] chat 失败（403/auth）：PermissionDenied | 无权限
```

同时**灵犀官方客户端也发不出消息**，提示「暂无使用权限(403000001)」。

### 这不是插件的问题

真实案例（2026-12-01）的排查结果：

| 检查项 | 结果 |
| --- | --- |
| 智点余额 | 3149，最近一批 24 天后才过期 —— 正常 |
| 账号 profile | 正常返回 |
| 建会话 `/cowork/sessions` | **200** |
| 领 run `/credits/runs` | **200** |
| **对话 `/chat/completions`** | **403** |
| 官方客户端同一账号 | **403000001 暂无使用权限** |

响应头暴露了拦截点：

```
x-lb-waf: 1
x-waf: ksec                                    ← 金山自己的 WAF
x-envoy-upstream-service-time: 11              ← 只用了 11 毫秒
```

11 毫秒说明请求**在 WAF 层就被拒了，根本没进入业务逻辑**。

### 官方的定性

WPS 官方论坛（[@金山办公 回复](https://bbs.wps.cn/topic/103035)）：

> 「目前会对**反代等灰产手段**进行风控，触发风控系统封禁会提示这个。
> 如有问题可以点击反馈申诉」

资深用户的说法：

> 「这个回复是**被关进小黑屋了**。如果是误报可以在设置→提交反馈中提交说明。」

### 没有自动解封的证据

翻过 [灵犀执行异常403000001](https://bbs.wps.cn/topic/102546)、
[暂无使用权限(403000001)](https://bbs.wps.cn/topic/103035) 等帖子：

- 有用户「两天了」仍未恢复
- 楼主追问「还有机会放出来吗」—— **官方没有回复**
- 没人报告过「等几天自动好了」

### 能做什么

**只有申诉这一条路。**

1. 位置：灵犀客户端 → 设置 → 提交反馈
2. 内容：什么时候开始、影响哪些功能、余额正常、排查过什么
3. **不要提第三方程序** —— 客户端自己也报同样的错，这是账号级限制，
   提了反而会把「误判」变成「确认违规」

### 技术上为什么会被判成「反代」

从上游的视角看，第三方程序直接请求私有接口，和反代的**行为特征无法区分**：

| 特征 | 官方客户端 | 第三方程序 |
| --- | --- | --- |
| 请求来源 | 客户端进程 | 任意进程 |
| 凭证 | 自己的 Cookie | **复用的用户 Cookie** |
| 接口 | 私有 | **同一批私有接口** |
| UA | 客户端 | 可伪造，但不是真客户端 |

所以高频调用时被风控命中，是这条技术路线的**固有风险**，不是偶发 bug。

### 插件侧的改进（3.5.2）

现在遇到 403 会给出可操作的中文说明，而不是只报错误码：

```
灵犀账号被上游风控限制（403 无权限）。

这不是插件的问题，也不是登录失效 —— 你的智点余额和登录态都正常，
只是「对话推理」这一个能力被上游 WAF 拦了。

判断依据：同样报错在灵犀官方客户端里也会出现（403000001 暂无使用权限）。

能做的只有一件事：联系 WPS 官方申诉。
  · 位置：灵犀客户端 → 设置 → 提交反馈
  · 说明：什么时候开始、影响哪些功能、余额正常、排查过什么
  · 不要提第三方程序 —— 客户端自己也报同样的错，这是账号级限制

在账号恢复前，插件这一侧无论怎么改都绕不过去（换官方客户端也一样）。
```

识别逻辑在 `lib/lingxi-http.js` 的 `looksLikeRiskControl()`：
不靠单一信号，`x-waf` 头、`PermissionDenied` 文案、极短耗时任一命中即判定。

**刻意不把 401 算进风控** —— 那是真的登录失效，提示必须区分开。


---

## 回答被截断并提示「已达到输出 token 上限」

DSH 在收到 `turn/end reason = max-tokens`（pi-ai `stopReason: "length"`）时显示这条提示，已有输出保留，发送「继续」会开新的一轮请求续写。

**2026-12-31 晚修**：以前 HTTP 主对话 DSH 不发请求级 `max_tokens`，插件就落到固定 `8192` 并写进 `base_llm_arguments.max_tokens`，导致 `deepseek-v4.1-flash-1214`（上游 `max_new_tokens=393216`、窗口 1,048,576，描述符上限 262144）在思考阶段吐满 8192 就被截断。现在 HTTP 与 RPC 两个通道都按模型目录声明的真实输出能力取默认上限，公式与描述符相同：`min(max_new_tokens, floor(contextWindow × 0.25))`，逻辑在 `lib/model-limits.js`。显式传入的 `max_tokens`（标题生成等）仍优先。模型不在目录里且兜底表也没有时，才退回 8192。
