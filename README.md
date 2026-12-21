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

**不需要。** 默认的 `lingxi-http` 通道只要登录态，**每轮智点消耗也照常显示**
（流结束后只读查一次官方账单接口，按本轮 `session_id` 对账）。只有你主动打开备用通道
`lingxi-rpc` 时才需要客户端。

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
