# 参与贡献

先说明两件会限制贡献方式的事，省得你白忙：

1. **端到端测试跑不了** —— 这个插件依赖真实的 WPS 登录态和本机灵犀客户端，
   CI 只能做语法和结构检查。改动涉及协议的地方，需要你自己在本机验证。
2. **协议可能随灵犀升级漂移** —— `protocol_version: 2026-08-13` 是硬编码的。
   如果你本机灵犀版本不同，可能遇到 `InvalidArgument`。

---

## 环境准备

```powershell
# 1. 放到插件目录
git clone https://github.com/mzhz666/dsh-plugin-lingxi.git `
  "$env:USERPROFILE\.dsh\plugins\dsh-connect-lingxi"

# 2. 同步到 profile（DSH 从 profiles 加载，不会自动跟随源码）
$src = "$env:USERPROFILE\.dsh\plugins\dsh-connect-lingxi"
$dst = "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-connect-lingxi"
Copy-Item $src $dst -Recurse -Force

# 3. 改完之后每次都要重新同步 + 重启 DSH
```

**这一步最容易忘**：改 `~/.dsh/plugins/` 下的代码，DSH 不会自动生效。
它是从 `profiles/desktop/node_modules/` 加载的，需要手动复制。

---

## 改之前先做语法检查

```powershell
node --check lib/index.js
node --check lib/client.js
node --check lib/appserver-rpc.js
```

但**只做语法检查不够**。我们踩过这个坑：

> 删一段代码时用行号范围删除，误删了紧邻的另一个函数。
> `node --check` 只查语法，查不出「函数不存在」这类运行时错误。
> 结果插件加载后报 `createProviderBundle is not defined`。

改完至少要真调一次 `apply()`，看有没有运行时报错。

---

## 提 PR 前自查

- [ ] `node --check` 全部通过
- [ ] **没有**提交任何凭据文件（`lingxi-cred.json` / `*.settings.json` / `*.autocheckin.json`）
- [ ] 没有硬编码个人路径（`C:\Users\<你的名字>` / `E:\你的目录`）
- [ ] 改动了协议相关代码 → 在自己机器上真机验证过
- [ ] 改动了 UI → 截图贴进 PR

CI 会自动跑语法检查、`package.json` 结构检查、敏感信息扫描、文档链接检查。

---

## 代码风格

没有强制 lint，但有几条是踩坑换来的：

**1. 注释解释「为什么」，不解释「做了什么」**

```js
// 差：遍历工具列表
for (const t of tools) { ... }

// 好：为什么要排序 —— 超限时常用工具必须进得了提示词
for (const t of ranked) { ... }
```

**2. 踩过的坑要留证据**

代码里那些长注释（"实测 3/3"、"2026-11-26 实测"）不是啰嗦，是防止后人再把 bug 改回去。

**3. 不要假装有数据**

拿不到的就明确报 `cache_data_available: false`，不估算后当真实值。

---

## 报告问题

请带上这些信息，否则很难定位：

| 项 | 从哪拿 |
|---|---|
| 灵犀客户端版本 | 客户端「关于」页 |
| 报错全文 | DSH 日志 / 设置卡片里的 `lastError` |
| 用的哪个 provider | `lingxi-rpc` 还是 `lingxi` |
| 用的哪个模型 | 模型选择器里看到的 |
| 系统卡片顶部的提示 | 关于客户端检测的那条 |

**不要贴你的 `lingxi-cred.json`** —— 里面是登录态。
如果必须说明凭据问题，只说 `captured_at` 时间和是否 401，不要贴 cookie 内容。

---

## 相关文档

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) —— 协议、5 个必踩的坑
- [`docs/TOOL-CALLING.md`](docs/TOOL-CALLING.md) —— 工具调用为什么是模拟的
- [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) —— 历史 bug 与根因
