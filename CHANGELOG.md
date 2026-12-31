# 更新日志

## v4.5.1（2026-12-31）

### 对话探测新增 HTTP / RPC 通道选择器（2026-12-31 晚）

- **需求**：此前对话探测按开关自动选路，HTTP 与 RPC 同时启用时固定走 RPC（`client.js` 的 `chatProbeVia = rpcEnabled ? 'rpc' : 'http'`，后端 `auto` 同口径），用户无法在两条都开时指定测哪条。现在账号面板顶部提示行（只读体检 / 成长计划 HTTP 标识旁）新增「**对话探测通道：`HTTP` `RPC`**」分段按钮（`role=group aria-label=对话探测通道`，各按钮 `aria-pressed` + `data-lx-probe-via`）。
- **行为**：
  - `HTTP` 始终可选（HTTP 探测直接打云端 HTTP 接口，不依赖模型通道开关）；`RPC` 只在 `rpcEnabled === true` 时可点，RPC 未启用时禁用、tooltip 提示「先在『通道与模型』打开『灵犀专家 RPC』，保存即生效」。探测进行中（`chatProbing !== null`）两个按钮都禁用，防止中途改选择混淆运行中文案。
  - 选择存 `localStorage['dsm-lx.chat-probe-via']`（`'http' | 'rpc'`；读写异常吞掉只在本会话生效），重开设置页 / 重启 DSH 保留；非法值按未选择处理。
  - **从未手动选过（null）**：保持原有自动口径——`rpcEnabled=true` 时默认 `RPC`，否则 `HTTP`；静态文案末尾显示「· 默认」。
  - 手动选 `http`：即使 `rpcEnabled=true` 也走 HTTP（前端显式 POST `via:'http'`）；手动选 `rpc`：走 RPC。若保存的偏好是 `rpc` 但当前 `rpcEnabled=false`，实际回落到 `HTTP`、静态文案显示「当前：HTTP（RPC 未启用）」、RPC 按钮禁用；偏好仍保留在 localStorage，重新启用 RPC 后恢复选中 RPC。
  - 确认框（HTTP 文案含 `max_tokens 8` / RPC 文案「通过本机 RPC 通道…」）、进行中提示、POST `/accounts/chat-probe` 的 `via`、行内「通道 HTTP / 通道 RPC」标签全部跟随当前有效选择；`doChatProbe` 进入时已保存当时的 `via`，单次探测进行中不会改变。
  - 后端无需改动：`POST /accounts/chat-probe` 原本就支持显式 `via:'http' | 'rpc'`；`rpc` 仅在 `rpcEnabled===true` 时允许（未启用显式传 rpc 仍 400），`http` 任何时刻允许，`auto`/省略仍自动。前端现在总是发显式 `http` 或 `rpc`。
  - **配色修正（2026-12-31 晚）**：选中按钮的前景色原先写死 `#fff`，而 DSH 暗色主题下 `--dsw-alias-brand-primary` 解析为近白色（`--dsw-static-neutral-bluish-50`），出现白底白字。改为与插件 `.dsm-lx-btn.primary` / 原生主按钮一致的主题变量 `color: var(--dsw-alias-label-primary-foreground)`（暗色主题下为深色）并加粗；未选中仍用 `--dsw-alias-label-secondary` + 透明底；补 `appearance:none` 避免原生按钮外观干扰。探针新增 1 项配色断言（总计 73 项）。
  - 仅改动 `lib/client.js` 的 `AccountsPanel`（新增一个 `useState`，位于组件顶部 hooks 区，遵守 hooks 顺序）；README 同步更新说明。
- **测试**：`E:\work\_lx_probe\keep\test-account-probe-ui.mjs` 59 → **72 项**全部通过（新增 13 项：两通道都开且未选时默认选中 RPC 并标「· 默认」；点 HTTP → `aria-pressed` 切换、写 localStorage=`http`、文案「当前：HTTP」；选 HTTP 后即使 rpcEnabled=true 确认框/请求 `via:'http'`/结果均为 HTTP；重新挂载记住 HTTP；点 RPC 切回、存 `rpc`、探测 `via:'rpc'` 且结果「通道 RPC」；保存 rpc 但 rpcEnabled=false 时实际回落 HTTP、RPC 按钮禁用、点击无效且偏好保留；重新启用 RPC 恢复选中 RPC 且不标默认）。原有 59 项（HTTP 默认、RPC 分支、只读体检、订阅/成长计划标识等）全部保持通过；`npm test` 202/202 不变；其余 keep 探针与 check/precheck/pack 通过。纯前端离线测试，未触发真实扣费请求。

### 默认输出上限按模型真实能力取值（HTTP + RPC 两个通道）（2026-12-31 晚）

- **问题**：会话日志显示 turn 390 step 35 与 turn 391 step 2 使用 `lingxi-http` / `deepseek-v4.1-flash-1214` 时 `outputTokens` 恰好都是 **8192**、`finish_reason: length`、DSH `turn/end reason=max-tokens`，且只输出了半截思考（reasoning）。根因不是灵犀该模型的真实上限：上游目录给的是 `max_context_tokens=1048576`、`max_new_tokens=393216`，插件描述符算出的上限是 262144；但 DSH 主对话请求头无请求级 `maxTokens`，pi-ai 不写顶层 `max_tokens`，[lib/http-chat.js](lib/http-chat.js) 于是落到 `defaultMaxTokens = LINGXI_MAX_TOKENS = 8192` 并把它写进 `base_llm_arguments.max_tokens`，把模型截在 8192。
- **新增 `lib/model-limits.js`（纯函数、无 IO，HTTP/RPC 共用）**：
  - `MODEL_OUTPUT_FALLBACK_TOKENS = 8192`（最终兜底）；`outputReserveOf(contextWindow, upstreamMaxNewTokens, fallback)` 从 index.js 迁入并保持公式 `min(上游 max_new_tokens 或 fallback, floor(W×0.25))`（25% 上限保证 DSH compaction 的压力预算不落负）。
  - `resolveModelMaxOutputTokens(models, modelId, opts)`：从模型目录条目（`model_name`/`id` 匹配）取 `max_context_tokens` 与 `max_new_tokens` 计算真实能力上限；主目录查不到再查兜底表（RPC_FALLBACK_MODELS）；都查不到才退回 fallback。缺少 `max_new_tokens` 时用 fallback 且仍受窗口 25% 限制。
  - `pickRequestMaxTokens({body, modelId, resolveMaxTokens, fallbackTokens})`：统一优先级 —— ① DSH 显式 `body.max_tokens` / `body.max_completion_tokens`（标题生成 64 等）原样采用 → ② `resolveMaxTokens(modelId)` 的模型真实能力 → ③ `fallbackTokens`（HTTP 用 defaultMaxTokens，RPC 传 null）→ ④ none。非法值（0/负数/NaN/非数字）忽略；resolver 抛错吞掉不失败。
- **HTTP 通道**（`lib/http-chat.js`）：`handleHttpChat` 的 `maxTokens` 改用 `pickRequestMaxTokens`，传入 shim 注入的 `resolveMaxTokens(modelId)`。DSH 没给 `max_tokens` 的主对话不再落到 8192，而是用模型真实能力：`deepseek-v4.1-flash-1214` → **262144**、`qwen3.8_flash` → 131072、`qwen4_max` → 250000、`hy4`/`hy4-flash` → 65536 等。显式 `max_tokens`/`max_completion_tokens` 仍优先；无 resolver 或 resolver 失败时退回 `defaultMaxTokens ?? 4096`（旧调用方/旧测试兼容）。verbose 日志的 `maxTokens` 后标注来源 `(explicit|model-capability|default)`。
- **RPC 通道**（`lib/index.js` `handleRpcChat` + `lib/appserver-rpc.js`）：`handleRpcChat` 用同一个 `pickRequestMaxTokens` 按当前模型算 `maxTokens`（无 fallback：目录里查不到就 null），算到值时通过 `rpc.run(sid, { …, maxTokens })` 传给 app-server；`lib/appserver-rpc.js` 新增导出纯函数 `buildRunStartParams({sid,text,model,effort,maxTokens})`，只有合法正整数 `maxTokens` 才写入 `run/start` 的**顶层可选字段 `max_tokens`**（不放进 `agent_input`；不传/非法则整个字段省略，委托 app-server 默认）。`run()` 改用它构造请求。RPC 主对话现在与 HTTP 同口径取真实输出能力；标题生成等 DSH 显式传 `max_tokens` 的请求原样尊重；对话探测 RPC 分支与自动专家对话不传 maxTokens，行为不变。
- **`lib/index.js`**：导入 `outputReserveOf` / `resolveModelMaxOutputTokens` / `pickRequestMaxTokens`（删除本地 outputReserveOf 副本，模型描述符仍用同一函数）；apply() 里定义 `resolveHttpMaxTokens(modelId)`（`httpCatalog.allModels()` → 兜底表 → 8192）与 `resolveRpcMaxTokens(modelId)`（`rpcCatalog.allModels()` → 兜底表 → 8192），经 `createShim({ resolveHttpMaxTokens, resolveRpcMaxTokens })` 注入；shim 内四处 `handleHttpChat` / `handleRpcChat` 调用（HTTP 直连、RPC 直连及两条热切换互转回退）都带上对应 resolver，所以即使某条通道关闭被转发到另一条，仍按模型能力取值。`LINGXI_MAX_TOKENS = 8192` 改为「未知模型最终兜底」，不再是一般主对话默认值。
- **测试**：新增 `test/model-output-cap.test.mjs` 9 条（`outputReserveOf` 各窗口/缺省；真实上游目录逐模型解析 deepseek-flash/1214、qwen、doubao、kimi、hy4、缺字段、零值；fallbackModels 与未知模型；`pickRequestMaxTokens` 全优先级与非法值；真实 `handleHttpChat` 在无 max_tokens 时给客户端 `req.maxTokens=262144/131072/65536`、显式 `max_tokens=64`/`max_completion_tokens=32` 优先、resolver 缺失/抛错/0 退回 defaultMaxTokens；`buildRunStartParams` 有值写顶层 `max_tokens`、未给/非法省略且不在 `agent_input` 重复）。已加入 `npm test`（193 → **202/202**）；`npm run check` 增加 `node --check lib/model-limits.js`、`node --check lib/http-chat.js`。全部离线 mock，未在真实账号上触发新的长输出请求；RPC 的 `run/start.max_tokens` 是否被本机灵犀 app-server 采纳待实机确认（离线只验证请求体构造）。

### 通道开关保存即热生效（2026-12-31 晚）

- **问题**：`lingxi-http` / `lingxi-rpc` 开关以前只在 `apply()` 启动时读一次，`POST /channels` 只写设置文件并返回 `restartRequired:true`，点开关后必须重启 DSH 才生效。
- **新增 `lib/channel-hot.js`** → `createChannelHotSwitch()`：纯状态机管理当前 HTTP/RPC 客户端实例与在途请求计数（不依赖 DSH / 网络 / 定时器）。`apply({httpEnabled,rpcEnabled})` 启用时按需调用注入的 `createHttp` / `createRpc`；停用空闲实例立即 `dispose`；停用时若该实例仍有在途请求则**延迟到最后一次 `track()` 返回的 release 归零才释放**（release 幂等；用 WeakSet 防重复 dispose）；停用后马上再启用会创建新实例，旧实例在途结束后因「已不是当前实例」自行释放；`disposeAll()` 供插件卸载时释放当前及所有在途旧实例。`dispose` 抛错只记日志不抛出。
- **`lib/index.js` 运行时重构**：
  - 三个 provider（`lingxi` / `lingxi-http` / `lingxi-rpc`）与三个 profile **始终注册**；`createHttpProviderBundle` 与 RPC 一样支持 `isEnabled()`（现读 `cfgRef.current.httpEnabled !== false`），关闭时 `getModels()` 返回 `[]`，热启用后下一次调用立即发布模型。`registerAdapter` 的路由列表固定为三条。
  - 新增 `applyChannelPatch(patch)`：更新 `cfgRef.current` → `channels.apply(完整开关状态)` 创建/释放客户端 → 新启用时异步 `httpCatalog.refresh()` / `rpcCatalog.refresh()`（RPC 刷新前 `resetStatus()` 清掉旧诊断，/status 显示「正在握手」而非误报）→ `broadcastCatalogChanged(ctx, logger)` 让模型选择器立即重读。RPC 构造本身不启动子进程，仍由 catalog refresh / 首次请求懒握手；HTTP 与 RPC 的 catalog 仍相互独立。
  - `POST /channels`：先 `writeChannelSettings(patch)` 原子落盘，再调用 `applyChannelPatch(patch)`；正常返回 `{ ok:true, saved, restartRequired:false, applied:{httpEnabled,rpcEnabled,httpCreated,rpcCreated,httpDisposed,rpcDisposed,httpDeferred,rpcDeferred} }`；仅在运行时切换抛错的极端情况返回 500 + `restartRequired:true`（设置已保存，提示重启兜底）。两条都关仍 400 拒绝且不写盘、不广播。
  - `createShim` 不再捕获固定 `rpc` / `httpClient`：改为 `getRpc()` / `getHttpClient()` 每次请求现取；`/v1-http/chat/completions` 与 `/v1-rpc/chat/completions` 都用 `trackUse(kind, client)` 包裹整段请求（含流式），`finally` release；RPC 关时 `/v1-rpc` 转发 HTTP 的原有行为保留，并新增对称回退：**HTTP 关但 RPC 开时 `/v1-http` 自动转发到 RPC**，两条都关才报错；顺带修正 `/v1-http/models` 之前误引用未定义 `rpcCatalog` 的问题（改用 `httpCatalog`）。
  - 动态读取开关的其他位置：`getChannelState()`（含 `!!httpNow` 实例判断）、`getHttpClient()`、`getModelCatalog()`、`getRpcDiagnostics()`、`/status` 的 `desktop.rpcEnabled`（routeDeps 里改为 getter，不再用启动时快照）；`runExpertChatNow` 与自动专家任务 `startAutoCheckIn` 改传 `getHttpEnabled()` 现读（热切 HTTP 后专家任务立即按新状态选通道）；`getRpcOptions()` 与 RPC 构造改读 `cfgRef.current.rpcRoot/rpcExePath/rpcClientVersion`。
  - 卸载清理改用 `channels.disposeAll()`（当前 HTTP/RPC 实例 + 在途旧实例 + HTTP 智点计量器）。
- **`lib/lingxi-http.js`**：返回对象新增 `dispose()`（停掉后台智点延迟对账定时器；账本文件已落盘保留），供通道热关闭和插件卸载使用。
- **前端 `lib/client.js`**：`ChannelSwitches` 保存成功的提示改为「已保存通道开关，立即生效（无需重启 DSH）。」（后端若明确 `restartRequired:true` 仍如实提示需重启）；开关 title、底部说明、通道对比表里的「想开备用通道」说明同步改为保存即生效；保存成功后调用 `onChanged` —— `LingxiCard` 传 `refreshAfterChannelChange`：重读 `/status`（桌面诊断横幅、账号面板对话探测 HTTP/RPC 标识立即更新）+ 递增 `refreshToken`（模型启用、智点、自动化面板重新加载），并在 800ms / 2500ms 后各补刷一次状态让 RPC 异步握手结果及时落定。
- **测试**：新增 `test/channel-hot.test.mjs` 14 条（控制器：默认只建 HTTP、重复 apply 幂等、热启用 RPC、停用空闲释放、在途延迟释放与多请求计数、release 幂等、停用又启用新旧隔离、null 安全、dispose 抛错吞掉、disposeAll 后旧 release 不重复释放；路由层：合法 patch 先写盘再 apply、两条都关 400 不写盘、缺字段 400、apply 抛错 500+saved+restartRequired:true、GET 与旧 deps 兜底）。`npm test` 179 → **193/193**；`npm run check` 增加 `node --check lib/channel-hot.js`。`E:\work\_lx_probe\keep\test-channel-hotswitch.mjs`（真实 apply 源码变换 + 假 ctx/webServer，临时 USERPROFILE 隔离真实设置、不启动客户端不联网）32 项全过：三条路由/三个 profile 始终存在、初始双关时 http/rpc 均不发布模型、部分 patch 热开 HTTP/RPC 后模型立即出现并广播、/status 动态反映、热关 HTTP 后 `/tps` 立即 409、两条都关 400 不变更、交换开关、设置文件落盘正确等；新增 `test-channel-switch-ui.mjs` 9 项（title/底部文案、POST 载荷、重读 GET、toast 立即生效、onChanged 被调、刷新后状态、旧后端 restartRequired 兜底）；`test-settings-tabs-ui.mjs` 62 项（+1 断言 ChannelSwitches 收到 onChanged）、`test-account-probe-ui.mjs` 59 项、`test-milestone-claim-ui.mjs` 51 项等全部探针通过。均为离线测试：未在真实会话中做「边生成边关通道」的实机流量验证，也未用真实 RPC 客户端握手验证热启用（需要本机 lingxi.exe 与登录态）。
- **注意**：真实账号上的热切换行为待用户重启 DSH 加载本版本后实机确认；此前 `apply()` 启动路径与旧版一致（按设置文件里的开关初始化客户端）。

### 通道标识 + 对话探测 RPC 分支（2026-12-31 晚）

- **通道标识（只读体检 / 订阅与成长计划显示 / 标签页）**：这几块本来就不经过模型通道 —— 只读体检与订阅档位/成长计划走云端 HTTP 公开接口（cookie GET），分区标签页是纯前端。本次只补可见标识，不改变它们的数据来源：
  - 账户面板静态提示行新增标签：`HTTP` 只读体检 / 成长计划显示走 HTTP 接口；同时显示当前对话探测走哪条通道（`HTTP` 默认；`RPC` 当 RPC 已启用）。「体检」「全部体检」「对话探测」按钮的 title 同步写明通道。
  - 每条只读体检结果标题加「HTTP 接口」小标签，运行文案与末行改为「……走 HTTP 接口」「只读体检，不消耗智点 · 走 HTTP 接口 · 检查于 …」。
  - 智点面板标题下新增「HTTP 接口」标签与说明「订阅档位与成长计划显示来自 HTTP 接口（不经 RPC 通道）」，余额 / 订阅档位 / 成长计划都来自 HTTP 接口，不受通道开关影响。
  - 设置卡片顶部描述行加「设置页数据 · HTTP」标签（title 说明各分区数据走 HTTP，标签页切换本身是纯前端）。
- **对话探测新增 RPC 分支（`lib/rpc-probe.js` → `probeChatWithRpc(cred, opts)`）**：只用传入的那一个账号凭据懒启动**临时** `lingxi.exe --stdin` app-server 实例（不读全局当前账号、不碰主 RPC 实例状态）→ `ensureReady`（initialize / initialized / account/login/start）→ `openSession`（`cowork_timer_client`，session/start + subscribe）→ `rpc.run(sid, { text:'Reply with exactly: OK', model:{provider:'lingxi', model_name:'hy4-flash'}, signal })` → 读取 `text` 增量（不计 reasoning）、`usage`、`end`（`creditConsumed` / `runId`）→ 尽力 `session/delete` → `dispose` 临时子进程。握手 / 建会话 / 对话共享 60 秒总预算，清理临时会话另最多等 8 秒，超时后 `dispose` 临时子进程；不重试、不做自动/定时/批量，任何失败返回结果对象不抛。结果形状与 HTTP 探测对齐并带 `via:'rpc'`、`creditConsumed`：`kind` 为 `auth`（凭据不可用）、`unavailable`（客户端/配置缺失、握手或登录失败）、`timeout`、`upstream`（RpcError）、`stream_error`、`empty`、`bad_body`、`error`；`cleaned` 取 `dropSession` 的真实返回值。`lib/appserver-rpc.js` 的 `dropSession(sid)` 改为返回布尔值（true=已删/false=清理失败，仍不抛错），兼容既有调用方。如实保留差异：对话探测的 RPC 分支不传 `max_tokens`（app-server 用自身默认；普通 RPC 对话通道的默认输出上限另按模型真实能力传，见上方「默认输出上限按模型真实能力」小节），RPC 探测分支不限额、`finishReason` 为 `null`（协议无此字段），`firstTokenMs/totalMs` 按第一个/最后一个正文增量到达时刻计算。
- **路由 `POST /accounts/chat-probe` 选路（`lib/index.js`）**：请求体新增可选 `via`：`http` / `rpc` / `auto`（缺省等同 `auto`）。**只有 `getChannelState().rpcEnabled === true` 才可能走 RPC**：`auto`/缺省在启用时选 `rpc`，未启用时选 `http`（默认 HTTP；旧调用不带 `via` 也一样）。未启用时显式传 `via:'rpc'` → 400 `RPC 通道未启用…`，不调用任何探测、不启动子进程；`via:'http'` 任何时候都允许（RPC 启用时也可显式强制测 HTTP）；非法 `via` → 400。RPC 分支用 `deps.getRpcOptions()`（`cfgRef.current.rpcRoot || defaultAppServerRoot()`、`rpcExePath || resolveAppServerExe()`、`clientVersion || '1.3.47'`）；HTTP 分支不变。响应每行带 `via:'http' | 'rpc'`。
- **前端 RPC 分支与显示**：`LingxiCard` 把 `status.desktop.rpcEnabled === true` 作为 `rpcEnabled` prop 传给 `AccountsPanel`；面板静态标识与按钮 title 据此显示当前通道。`doChatProbe` 在 `rpcEnabled === true` 时确认框改为「通过本机 RPC 通道发一条真实的测试对话？」并写明 RPC 提示（约 1 智点、hy4-flash、不支持限制 max_tokens、临时 RPC 会话完成后尝试删除并关闭临时探测进程），POST 带 `via:'rpc'`；否则保持原 HTTP 确认文案与 `via:'http'`。运行中文案区分「RPC 对话探测中…（本机 RPC 通道，真实对话：hy4-flash，会扣约 1 智点）」与 HTTP 原文案。结果显示「✓ 对话连通 / ✗ 对话不通」+「通道 HTTP / RPC」小标签 + 摘要；详情行加「通道 X · 模型 …」，RPC 额外显示 `run.end` 上报的「扣 N 智点」；RPC 清理失败显示「临时会话清理失败（临时探测进程已关闭）」。只在 RPC 启用时才会请求 RPC 分支，其它时候仍只发 HTTP，不启动客户端。
- **测试**：新增 `test/rpc-probe.test.mjs` 23 条（`probeChatWithRpc`：成功路径顺序/请求形状/凭据隔离/只用传入账号凭据、自定义 model 与 prompt、usage 两种字段名、凭据无效 auth、握手失败 unavailable、握手超时、openSession 抛错与空 session_id、RpcError → upstream 仍清理、流内 error 事件 → stream_error、只有 run/end 空正文、无事件 empty、运行超时 abort、dropSession false/抛错与 dispose 抛错、构造实例抛错不抛出；路由选路：未启用默认 HTTP 不调 RPC、无 getChannelState 视为未启用、未启用显式 rpc → 400 不探测、非法 via → 400、启用默认走 RPC 带配置不调 HTTP、启用时 auto → RPC 与显式 http 仍可强制 HTTP、RPC 失败仍 200+ok:false+via:rpc、缺 id 400 / 账号不存在 404、RPC 抛错 500）。已加入 `npm test`（156 → **179/179**）、`npm run check` 增加 `node --check lib/rpc-probe.js`。`E:\work\_lx_probe\keep\test-account-probe-ui.mjs` 46 → **59 项**（新增 HTTP 请求带 via、HTTP/RPC 静态标识与结果标签、RPC 启用后确认框/取消不发请求/进行中文案/POST 带 via:rpc/结果含通道 RPC、实际扣 N 智点与清理提示/不出现 HTTP 专属 finish/max_tokens、toast）；`test-settings-tabs-ui.mjs` 61 项（+1 描述行 HTTP 标识）、`test-milestone-claim-ui.mjs` 51 项（+1 智点面板 HTTP 接口标识）全部通过。均为离线 mock 测试，未在真实账号上调用 RPC 分支、未消耗智点。

### 账号真实对话探测（第 2 层：可选、会扣约 1 智点）（2026-12-31）

- **背景**：第 1 层只读体检只能证明「凭据有效 + 余额/成长计划接口通」，不能证明「对话推理」这一层真的可用（例如被风控 403000001 时，余额接口正常但 chat 返回 403）。第 2 层按用户手动确认补上真实对话探测，对照 WorkBuddy 的逐账号测试思路。
- **新增模块函数** `lib/lingxi-http.js` → `export async function probeChatWithCredential(cred, opts)`：用指定凭据走一遍真实 HTTP 对话链路 —— 建临时会话 `POST /api/aioffice/v1/cowork/sessions` → 领 run `POST /api/public/v1/credits/runs` → `POST /api/public/v1/agent-runtime/chat/completions`（`stream:true`，`messages:[{role:'user',content:'Reply with exactly: OK'}]`，`max_tokens:8`（上限 32））→ 解析 SSE（`choices[].text` / `usage` / `finish_reason`，正文与思考分开）→ 无论成功失败都尽力 `DELETE /api/public/v1/sessions/{id}` 清理临时会话。默认模型 `hy4-flash`（目录里倍率最低约 0.04x）。不重试、不碰 `runCache`、不写计量文件、只用传入凭据。任何失败返回结果对象不抛：`ok:false, kind: auth | risk（403 风控：无权限/PermissionDenied/暂无使用权限 或 x-waf 头）| rate_limited(429) | upstream(5xx) | bad_request(4xx) | bad_body | stream_error（流内错误帧）| empty（200 但无正文无结束帧）| timeout | network | error`；成功 `ok:true` 带 `model / reply / firstTokenMs / totalMs / outputTokens / inputTokens / finishReason / chunks / sessionId / runId / cleaned`。
- **新增路由** `POST /plugins/dsh-plugin-lingxi/accounts/chat-probe`：`{ id, model?, maxTokens? }` —— 缺 id → 400、账号不存在 → 404；否则用该账号凭据调用 `probeChatWithCredential`，返回 `{ ok:true, count:1, results:[{ id, uid, nickname, note, ...probeResult, checkedAt }] }`（探测本身失败仍 HTTP 200 + results[0].ok=false，前端照常展示归类原因）；内部异常 → 500。
- **前端**（账户标签页的账号面板）：每个账号行在「体检」旁新增「**对话探测**」按钮（warn 色文字）。点击先弹 `window.confirm` 确认框：写明会真实扣约 1 智点（模型 hy4-flash，max_tokens 8）并临时新建一个会话（完成后自动尝试删除），只探测这一个账号。取消 → 不发请求。确认 → 该行按钮变「探测中…」并禁用（同一时刻只允许一个探测，其它行的按钮也禁用），行内显示「对话探测中…（真实对话：hy4-flash，max_tokens 8，会扣约 1 智点）」；完成后在该行下方（与只读体检结果分开的虚线区）显示 `✓ 对话连通 / ✗ 对话不通 + summary`、`模型 hy4-flash · 首字 N ms · 总耗时 N ms · 输出 N tokens · finish=stop`、以及灰字「⚠ 真实调用，已按上游规则扣费（约 1 智点，以账单为准）· 临时会话已清理 / 临时会话清理失败（可在灵犀客户端里手动删除）· 探测于 YYYY-MM-DD HH:MM」；同时发 ok/err toast。接口 ok:false 或抛错 → 行内「对话探测请求失败：…」+ err toast。**只做单账号手动触发：不做「全部对话探测」、不做定时/自动**；第 1 层只读体检与原有按钮均未改动。
- **测试**：新增 `test/chat-probe.test.mjs`（22 条，已入 `npm test` → 156/156）：成功路径（会话→run→chat→SSE 解析→DELETE 顺序与请求体/头/模型/极小额）、自定义 model/maxTokens 上限、建会话 401/网络错/无 session_id、领 run 429/5xx（会话仍清理）、chat 403 风控 vs 普通 403、401/429/400/503 归类、流内错误帧、200 空流、只有 finish_reason、读流中断、超时、DELETE 失败不影响成功结果、只用传入凭据、`createLingxiHttp` 回归；以及路由层（缺 id 400 / 404 不探测 / 默认模型与 maxTokens / 失败结果仍 200 / 抛错 500）。`E:\work\_lx_probe\keep\test-account-probe-ui.mjs` 增到 46 项（新增 17 项：按钮存在、确认框文案、取消不发请求、进行中按钮与行内提示、另一账号按钮禁用、请求体、成功结果各行、toast、只发 chat-probe、失败结果、接口失败/抛错、第 1 层回归）。
- **注意**：真实调用按上游真实扣费（约 1 智点以内，以账单为准），且即使探测失败只要请求到了推理层也可能已扣费；临时会话会尽力删除，删不掉时界面会写明。离线测试只覆盖 mock 上游；2026-12-31 用户已在实机（DSH 0.3.0-rc.5）点击「对话探测」并确认功能正常。

### 账号连通性体检（第 1 层：只读，不消耗智点）（2026-12-31）

- **新增后端**：`probeAccountHealth(cred, opts)`（`lib/index.js` 顶层）+ 路由 `POST /plugins/dsh-plugin-lingxi/accounts/probe`：`{ id }` 体检指定账号，不带 id 则按凭据存储顺序逐个串行体检全部账号（账号间隔约 300ms）。每个账号依次打两个**只读 GET**：`/api/public/v1/credits/balance`（凭据/网络/上游 + 余额）与 `/api/public/v1/growth_plan`（成长计划接口是否正常 + 档位 / 可领数 / 连续天数）。全程不领奖、不改凭据、不刷昵称、不新建会话、**不消耗智点**。
- **错误归类**：`classifyProbeHttpStatus`（401 expired / 403 forbidden / 429 rate_limited / 5xx upstream / 其它 4xx http）与 `classifyProbeException`（TimeoutError·Abort → timeout；fetch failed / ENOTFOUND / ECONNREFUSED 等 → network；其它 error）；余额接口返回 401/403 时不再继续打成长计划（那一步记 `skipped · 凭据不可用，未继续检查`）。返回形状 `{ ok, kind, summary, totalMs, checkedAt, checks:[{id:'balance'|'growth', label, ok, ms, kind, message, status?}], balance, tier, claimable, consecutiveDays }`。
- **可领数口径** `summarizeGrowthPlanProbe`：同官方 `pendingClaimCount`（login_reward + tasks 里 claimable 的 + 各里程碑 `nodes ∪ pending_rewards` 中 claimable 且带 `period_key` 按 period_key 去重）；档位取 `current_reward_tier`（free/subscriber）。
- **新增前端**（账户标签页的账号面板）：每个账号行加「体检」按钮，标题行加「全部体检」按钮；结果直接显示在该账号行下方（整行宽、虚线分隔）：第一行 `✓ 连通 / ✗ 异常 + summary`（绿色/红色），之后逐条 `✓/✗ 余额接口 N ms · 失败原因` 与 `✓/✗ 成长计划 N ms · 失败原因`，末行灰字「只读体检，不消耗智点 · 检查于 YYYY-MM-DD HH:MM」。单个体检期间按钮显示「体检中…」且该行显示「体检中…（只读 GET：余额接口 + 成长计划接口）」；「全部体检」期间按钮显示「体检中…」并禁用，前端按顺序逐个 POST 并逐个更新行，结束后 toast 汇总（全好 → ok「体检完成：N 个账号全部连通」；有异常 → err「体检完成：X 个正常，Y 个异常（看账号行下方的结果）」）。`/accounts/probe` 返回 ok:false 或抛错 → 行内「体检请求失败：…」+ err toast。原有「验证 / 刷新名 / 备注 / 移除」按钮和 `/accounts/verify` 行为未动。
- **测试**：新增 `test/account-probe.test.mjs`（14 条，已入 `npm test` → 134/134）：错误归类、可领数口径、全好/401/403/部分成功/result!=ok/缺字段/网络断/超时/订阅摘要、路由层（按 id、404 不体检、全部按存储顺序且串行 ~300ms、空存储 200、probe 抛错 500）、只打只读 GET 的断言；新增 `E:\work\_lx_probe\keep\test-account-probe-ui.mjs`（29 项：按钮存在、单账号体检请求体/行内结果/检查项/时间/toast、异常账号、全部体检串行/进行中态/汇总 toast、失败路径、既有「验证」回归）。
- **第 2 层（可选，会扣费）**：真实对话探测已于 2026-12-31 同日补上，见本版本的「账号真实对话探测（第 2 层）」小节；后续又补了 RPC 分支、通道选择器、输出上限等改动，均包含在 v4.5.1 内。

### 订阅用户档位适配（2026-12-29）

- **背景**：上游成长计划按账号档位返回不同数值——每日登录奖励体验版 100/天、订阅 200/天（无月度上限，或按 `subscriber_monthly_reward_limit`）；连续活跃节点按发奖时锁定的档位（`reward_tier: free | subscriber`）给 `reward_amount`（订阅为 2 倍，`base_reward_amount + subscription_bonus_amount`）；「体验版每月免费权益 800」是官方客户端**免费套餐卡片**上的独立入口。核对官方成长计划页（`lingxi.wps.cn/activity/growth-plan/` 的 `growth-plan-*.js`）与桌面端 2.0 渲染层后，把插件的订阅档显示补齐。
- **每日登录奖励（签到）**：按上游 `current_reward_tier === 'subscriber'` 显示「订阅用户」标签；规则行不再写死「无月度上限」，改为 `subscriber_monthly_reward_limit === null` → 无月度上限，否则「每月最多 N 智点」；体验版账号额外显示「订阅后可领 X 智点/天」预览（官方登录卡同款提示）。签到按钮金额继续用上游 `reward_amount`（订阅档即 200），请求仍走 `kind: 'login'`。
- **体验版每月免费权益区块**：账号是订阅用户且上游状态不是可领（`manual_claim` / `auto_claim`）时不再显示该区块（官方只在免费套餐上放这个入口）；上游若明确返回可领状态仍照常显示并领取。
- **连续活跃奖励（里程碑）**：节点与 `pending_rewards` 透传 `reward_tier` / `base_reward_amount` / `subscription_bonus_amount` / `free_reward_amount` / `subscriber_reward_amount`（`lib/growth-plan.js` 补 `tier: reward_tier`，`lib/index.js` 的 `growthToTasks` 透传）。界面提示对齐官方：订阅账号且节点为订阅档、`base + subscription_bonus === reward_amount`、非已领 → 「含订阅加赠 X 智点」；订阅账号但节点档位还是 `free` 且非 locked → 「订阅奖励未激活」（仍可按免费档领取）；体验版账号 → 「订阅可领 X 智点」。显示的 +金额 始终用上游 `reward_amount`，不自行换算。
- **自动签到文案**：`runAutoCheckIn` 遇到 `limit_reached` 时，订阅账号提示「本月签到额度已领满」，体验版才写「体验版每月上限（取 `free_monthly_reward_limit`）」。
- **测试**：`test/growth-plan-mapping.test.mjs` 7 → 10 条（订阅字段透传、节点 `reward_tier` 归一化、free 档原额透传）；`E:\work\_lx_probe\keep\test-milestone-claim-ui.mjs` 23 → 37 项（订阅账号登录块、订阅月上限、每月权益区块隐藏/保留、节点加赠/未激活/预览提示、pending 行提示）。

### 设置页改为分区标签页（2026-12-29，方案 A）

- **2026-12-29 晚微调**：顶部描述行改为只保留「把 WPS 灵犀接入 DeepSeek Harness」——原来尾部的「，三条通道：」是给紧随其后的通道开关做引子，开关已搬进标签页后那句成了断头话，删掉。第二个标签曾一度改名「模型与能力」，**同日按用户要求改回「通道与模型」**；它的内容不变：`ChannelSwitches` 上方加了「三条通道」小标题，下面接 `ChannelCompare` 折叠表格和 `ModelPicker`（模型启用）。「三条通道」的开关本来就只在该标签里渲染（未访问该标签不挂载、不请求），现在语义和文案一致了。

- **问题**：插件只有一个设置页 `LingxiCard`，把通道开关/对比表、登录状态、多账号、账号迁移、智点与成长计划、自动签到、自动专家对话、贴士样式、侧边栏开关、模型启用 10 块全平铺在一页。
- **方案**：保留 DSH 设置里单个「灵犀 (WPS)」入口（也沿用侧边栏的灵犀页），页内加 5 个标签：**账户 / 通道与模型 / 智点 / 自动化 / 偏好**（只改 `lib/client.js` 的 `LingxiCard` 与新增 CSS，子面板组件逻辑一行未动；后端零改动）。
  - 默认「智点」；未登录且用户没亲手选过标签时自动落到「账户」；上次标签存 `localStorage['dsm-lx.settings-tab']`（读写异常吞掉，非法值回落）。
  - **按需首次加载**：未访问过的标签不渲染（不挂子面板 → 不发请求）；访问过的用 `display:none` 保留，切回不重新加载、编辑态不丢。
  - ARIA：`role=tablist/tab/tabpanel`、`aria-selected`、`aria-controls/labelledby`；键盘 ←/→/Home/End 切换并移焦点。
  - 全局描述行、桌面通道诊断横幅、无 `shell.overlay` 时的兜底 `CardToasts` 留在标签栏上方。
  - 跨标签修复：`AccountsPanel.onImportRequest` 现在先切回「账户」标签再滚动到 `#dsm-lx-transfer-panel`（原来直接 scrollIntoView，迁移面板可能不在当前标签里）。
  - **智点标签角标**：`CreditsPanel` 计算可领数（口径同官方 `pendingClaimCount`：登录/每日/一次性 claimable + 里程碑 `nodes∪pendingRewards` 中 claimable 且带 periodKey 的按 periodKey 去重 + 体验版月权益可领时 +1），通过新 prop `onClaimableChange` 上报，>0 时「智点」标签显示数字徽标。
  - 输入框贴士弹层的「详细设置」通过模块级 `requestSettingsTab('credits')` 直达「智点」标签（未挂载时记为待处理，挂载时消费一次）。
- **测试**：新增 `E:\work\_lx_probe\keep\test-settings-tabs-ui.mjs`（提取真实 `LingxiCard`/标签/通道代码 + 迷你 React，60 项断言：标签顺序/默认/懒挂载/保留/键盘/localStorage/异常/兜底 toast/导入跳转/角标/未登录回落/贴士跳转）；`test-milestone-claim-ui.mjs` 增加 `onClaimableChange` 4 项（含订阅账号 monthly 口径）。`npm test` 120/120、`precheck`、`dsml-fallback` 11/11 及全部旧探针通过。
- **事故与修正（2026-12-29 实机）**：首次交付后用户重启 DSH 打不开灵犀设置页。根因：给「智点」标签加角标时，把两个新 hook（`useRef` + `useEffect`）追加写在了 `CreditsPanel` 末尾的 `if (!signedIn) return null` **之后**——登录前渲染 8 个 hook、登录后 / 数据刷新后走到它们变成 10 个，React 直接抛 "Rendered more hooks than during the previous render"，整个 `LingxiCard` 渲染树崩掉。**修法**：把这两个 hook（连同 `claimableCount` 计算）移到组件顶部所有 hook 之后、`if (!signedIn) return null` 之前，逻辑不变。**为什么离线测试没抓到**：两个迷你 React 探针的 `useState/useEffect/useRef/useCallback` 都是按索引取数组槽、不校验每次渲染的 hook 数量/种类，也没有跑「未登录 → 已登录」的切换；已给两个探针都加上「每次渲染 hook 种类序列必须一致，否则抛 HOOKS_ORDER_VIOLATION」的校验，并在 `test-milestone-claim-ui.mjs` 增加真实 `CreditsPanel` 的未登录→已登录→未登录切换回归（4 项）。教训：以后给任何组件加 hook 一律加在组件最顶部 hooks 区，绝不写在 early return 之后。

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
