window.__ModuleLoader__.load({
  id: 'dsh-plugin-lingxi',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    let react = require('react')
    let react_dom = require('react-dom')

    const SETTINGS_SECTION_ID = 'dsh-plugin-lingxi'
    const API_BASE = '/plugins/dsh-plugin-lingxi'

    /**
     * 插件 ctx 的模块级引用。
     *
     * 为什么需要它：贴士组件要跳转设置，而跳转要读 `ctx.slots.entries(
     * 'sidebar.settings')` 拿 settings store。组件是纯函数、拿不到 ctx
     * （slot 只注入 sessionId 之类的 props），所以在 `apply` 里把 ctx
     * 存到模块变量，组件通过它访问。
     *
     * 只存引用、不做任何副作用，卸载后组件也一起没了，不存在泄漏。
     */
    let ctxRef = null

    const h = react.createElement

    // ── 样式：模块加载时注入一次 ──
    //
    // 全部使用 DSH 的设计令牌 `--dsw-alias-*`，不写死颜色。
    // 之前用 `--dsw-fg-primary` / `--dsw-border` 这类**不存在的变量名**，
    // 浏览器取不到值就退回我写的浅色兜底（#1f2328 等），
    // 在深色主题下变成黑字黑底，几乎不可读。
    //
    // 令牌语义（对照 dsh-client-ui-theme）：
    //   label-primary / secondary / tertiary  正文 / 次要 / 辅助文字
    //   bg-layer-1/2/3                        逐渐抬升的卡片底色
    //   border-l1 / l2                        细分隔线 / 常规边框
    //   brand-primary                         品牌色（主按钮）
    //   state-success-primary / state-error-primary  状态点
    //   interactive-bg-hover                  悬停底色
    const STYLE_ID = 'dsm-lingxi-card-style'
    function ensureStyle() {
      if (typeof document === 'undefined') return
      if (document.getElementById(STYLE_ID)) return
      const el = document.createElement('style')
      el.id = STYLE_ID
      el.textContent = `
.dsm-lx{font-size:13px;line-height:1.55;color:var(--dsw-alias-label-primary);
  font-family:inherit}
.dsm-lx-desc{color:var(--dsw-alias-label-secondary);margin-bottom:4px}
.dsm-lx-row{display:flex;align-items:center;gap:8px;padding:10px 0}
.dsm-lx-row+.dsm-lx-row{border-top:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-dot{width:8px;height:8px;border-radius:50%;flex:0 0 auto}
.dsm-lx-dot.on{background:var(--dsw-alias-state-success-primary)}
.dsm-lx-dot.off{background:var(--dsw-alias-state-warn-primary)}
.dsm-lx-dot.err{background:var(--dsw-alias-state-error-primary)}
.dsm-lx-k{flex:0 0 88px;color:var(--dsw-alias-label-tertiary)}
.dsm-lx-v{flex:1 1 auto;min-width:0;word-break:break-all;color:var(--dsw-alias-label-primary)}
.dsm-lx-mono{font-family:var(--ds-font-family-code,ui-monospace,monospace)}
.dsm-lx-actions{display:flex;gap:8px;flex-wrap:wrap;padding-top:14px}
.dsm-lx-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);
  border-radius:6px;padding:5px 12px;font-size:12px;cursor:pointer;line-height:1.4;
  font-family:inherit;transition:background .15s ease}
.dsm-lx-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dsm-lx-btn:disabled{opacity:.5;cursor:default}
.dsm-lx-btn.primary{background:var(--dsw-alias-brand-primary);
  border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground)}
.dsm-lx-btn.primary:hover:not(:disabled){background:var(--dsw-alias-brand-primary);filter:brightness(1.08)}
.dsm-lx-btn.danger{color:var(--dsw-alias-state-error-primary);
  border-color:var(--dsw-alias-state-error-primary)}
.dsm-lx-msg{padding:8px 10px;border-radius:6px;margin-top:10px;font-size:12px;line-height:1.5}
.dsm-lx-msg.ok{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-success-primary);
  border:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-msg.err{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary);
  border:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-msg.info{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);
  border:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-msg.warn{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-warn-primary);
  border:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-hint{font-size:12px;color:var(--dsw-alias-label-tertiary);
  margin-top:12px;line-height:1.6}

/* ── 模型启用选择 ── */
.dsm-lx-panel{margin-top:14px;padding-top:14px;
  border-top:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-panel-head{display:flex;align-items:center;justify-content:space-between;
  margin-bottom:4px}
.dsm-lx-panel-title{font-size:13px;font-weight:600;
  color:var(--dsw-alias-label-primary)}
.dsm-lx-panel-actions{display:flex;gap:6px}
.dsm-lx-mini{font-size:11px;padding:2px 8px;border-radius:5px;cursor:pointer;
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);
  border:1px solid var(--dsw-alias-border-l1);line-height:1.6}
.dsm-lx-mini:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dsm-lx-mini:disabled{opacity:.5;cursor:not-allowed}
.dsm-lx-models{margin-top:10px;max-height:260px;overflow-y:auto;
  border:1px solid var(--dsw-alias-border-l1);border-radius:7px;
  background:var(--dsw-alias-bg-layer-1)}
.dsm-lx-model-row{display:flex;align-items:center;gap:8px;padding:7px 10px;
  cursor:pointer;font-size:12px;color:var(--dsw-alias-label-primary);
  border-bottom:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-model-row:last-child{border-bottom:none}
.dsm-lx-model-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsm-lx-model-row input[type=checkbox]{cursor:pointer;flex:none;margin:0}
.dsm-lx-model-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-lx-model-meta{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary);
  font-family:var(--ds-font-family-code)}
.dsm-lx-tag{flex:none;font-size:10px;line-height:1.5;padding:0 5px;border-radius:4px;
  border:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-tag.free{color:var(--dsw-alias-state-success-primary)}
.dsm-lx-tag.warn{color:var(--dsw-alias-state-warn-primary)}
/* 「模式」标签：Pro / Max 是模式不是模型，用不同颜色区分 */
.dsm-lx-tag.plan{color:var(--dsw-alias-brand-primary)}
/* 智点倍率：等宽 + 次要色，不抢模型名的视觉重心 */
.dsm-lx-model-mult{flex:none;font-size:10px;
  font-family:var(--ds-font-family-code,ui-monospace,monospace);
  color:var(--dsw-alias-label-tertiary)}

/* ── 三条通道对比表 ── */
/* ── 通道开关 ── */
.dsm-lx-ch{margin-top:6px;margin-bottom:10px;
  border:1px solid var(--dsw-alias-border-l1);border-radius:7px;
  background:var(--dsw-alias-bg-layer-1);overflow:hidden}
.dsm-lx-ch-row{display:flex;align-items:center;gap:8px;padding:8px 10px;
  font-size:12px;line-height:1.5}
.dsm-lx-ch-row+.dsm-lx-ch-row{border-top:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-ch-main{flex:1 1 auto;min-width:0}
.dsm-lx-ch-title{display:flex;align-items:baseline;gap:5px;flex-wrap:wrap;
  color:var(--dsw-alias-label-primary)}
.dsm-lx-ch-hint{font-size:11px;color:var(--dsw-alias-label-tertiary);margin-top:2px}
.dsm-lx-ch-state{flex:none;font-size:11px;
  font-family:var(--ds-font-family-code,ui-monospace,monospace)}
.dsm-lx-ch-state.on{color:var(--dsw-alias-state-success-primary)}
.dsm-lx-ch-state.warn{color:var(--dsw-alias-state-warn-primary)}
.dsm-lx-ch-state.off{color:var(--dsw-alias-label-tertiary)}
.dsm-lx-ch-fixed{flex:none;font-size:10px;color:var(--dsw-alias-label-tertiary);
  padding:0 5px;border:1px dashed var(--dsw-alias-border-l1);border-radius:4px}
.dsm-lx-ch-row input[type=checkbox]{flex:none;cursor:pointer;margin:0}

/* ── 三条通道对比表 ── */
.dsm-lx-cmp{margin-top:8px}.dsm-lx-cmp-scroll{overflow-x:auto;border:1px solid var(--dsw-alias-border-l1);
  border-radius:7px;background:var(--dsw-alias-bg-layer-1)}
.dsm-lx-cmp table{border-collapse:collapse;width:100%;font-size:11px;line-height:1.5}
.dsm-lx-cmp th,.dsm-lx-cmp td{padding:5px 8px;text-align:left;white-space:nowrap;
  border-bottom:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-cmp th{font-weight:600;color:var(--dsw-alias-label-primary);
  background:var(--dsw-alias-bg-layer-2);position:sticky;top:0}
.dsm-lx-cmp td:first-child,.dsm-lx-cmp th:first-child{
  color:var(--dsw-alias-label-tertiary);font-weight:400}
.dsm-lx-cmp td{color:var(--dsw-alias-label-secondary)}
.dsm-lx-cmp tbody tr:last-child td{border-bottom:none}
.dsm-lx-cmp tbody tr:hover td{background:var(--dsw-alias-interactive-bg-hover)}

/* ── 积分 / 签到 ── */
.dsm-lx-credits{margin-top:14px;padding-top:14px;
  border-top:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-credits-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.dsm-lx-credits-num{font-size:22px;font-weight:600;line-height:1.2;
  font-family:var(--ds-font-family-code,ui-monospace,monospace);
  color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.dsm-lx-credits-unit{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dsm-lx-credits-sub{font-size:12px;color:var(--dsw-alias-label-tertiary);
  margin-top:2px;line-height:1.5}

/* ── 自动签到 ── */
.dsm-lx-auto{margin-top:14px;padding-top:14px;
  border-top:1px solid var(--dsw-alias-border-l1)}
/* 自动签到开关：看起来像开关，不是标签 */
.dsm-lx-switch{display:inline-flex;align-items:center;gap:5px;cursor:pointer;
  flex:none;user-select:none}
.dsm-lx-switch input[type=checkbox]{cursor:pointer;margin:0}
.dsm-lx-switch-text{font-size:11px;line-height:1.5;
  font-family:var(--ds-font-family-code,ui-monospace,monospace)}
.dsm-lx-switch-text.on{color:var(--dsw-alias-state-success-primary)}
.dsm-lx-switch-text.off{color:var(--dsw-alias-label-tertiary)}
/* 签到时间选择 */
.dsm-lx-time{display:flex;align-items:center;gap:5px;margin-top:8px;
  font-size:12px;color:var(--dsw-alias-label-secondary)}
.dsm-lx-time-label{color:var(--dsw-alias-label-tertiary)}
.dsm-lx-time-suffix{color:var(--dsw-alias-label-tertiary);margin-left:2px}
.dsm-lx-select{appearance:none;background:var(--dsw-alias-bg-layer-2);
  color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);
  border-radius:5px;padding:2px 6px;font-size:12px;cursor:pointer;
  font-family:var(--ds-font-family-code,ui-monospace,monospace)}
.dsm-lx-select:disabled{opacity:.5;cursor:default}
.dsm-lx-auto-days{display:flex;gap:5px;margin-top:10px;flex-wrap:wrap;align-items:center}
.dsm-lx-auto-day{width:26px;height:26px;border-radius:6px;display:inline-flex;
  align-items:center;justify-content:center;font-size:11px;line-height:1;
  font-family:var(--ds-font-family-code,ui-monospace,monospace);
  border:1px solid var(--dsw-alias-border-l1);
  color:var(--dsw-alias-label-tertiary)}
/* 已签：实心绿底，最醒目 */
.dsm-lx-auto-day.ok{color:var(--dsw-alias-state-success-primary);
  background:var(--dsw-alias-bg-layer-2)}
/* 失败：红字 */
.dsm-lx-auto-day.err{color:var(--dsw-alias-state-error-primary);
  background:var(--dsw-alias-bg-layer-2)}
/* 今天未签：黄框提示 */
.dsm-lx-auto-day.pending{color:var(--dsw-alias-state-warn-primary)}
/* 无记录：淡虚线，和「有记录但失败」区分开 */
.dsm-lx-auto-day.unknown{border-style:dashed;opacity:.62}
/* 今天：加粗边框定位 */
.dsm-lx-auto-day.today{box-shadow:0 0 0 1px var(--dsw-alias-brand-primary) inset}
.dsm-lx-auto-legend{margin-left:auto;font-size:11px;
  color:var(--dsw-alias-label-tertiary)}
.dsm-lx-grants{margin-top:10px;display:flex;flex-direction:column;gap:4px}
.dsm-lx-grant{display:flex;align-items:center;gap:8px;font-size:12px;
  color:var(--dsw-alias-label-secondary);line-height:1.5}
.dsm-lx-grant-num{min-width:52px;text-align:right;
  font-family:var(--ds-font-family-code,ui-monospace,monospace);
  color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.dsm-lx-grant-exp{margin-left:auto;color:var(--dsw-alias-label-tertiary);
  font-variant-numeric:tabular-nums}
.dsm-lx-grant-exp.warn{color:var(--dsw-alias-state-warn-primary)}

/* 7 天签到格 */
.dsm-lx-days{display:flex;gap:5px;margin-top:12px;flex-wrap:wrap}
.dsm-lx-day{flex:1 1 0;min-width:34px;border-radius:6px;padding:6px 2px;
  text-align:center;font-size:11px;line-height:1.35;
  border:1px solid var(--dsw-alias-border-l1);
  background:var(--dsw-alias-bg-layer-2);
  color:var(--dsw-alias-label-tertiary)}
.dsm-lx-day .d{display:block;font-weight:600;font-size:11px;
  color:var(--dsw-alias-label-secondary)}
.dsm-lx-day .r{display:block;font-variant-numeric:tabular-nums}
.dsm-lx-day.claimed{border-color:var(--dsw-alias-state-success-primary);
  color:var(--dsw-alias-state-success-primary)}
.dsm-lx-day.claimed .d{color:var(--dsw-alias-state-success-primary)}
.dsm-lx-day.today{outline:1px solid var(--dsw-alias-brand-primary);
  outline-offset:0}
.dsm-lx-day.available{border-color:var(--dsw-alias-brand-primary);
  color:var(--dsw-alias-label-primary)}
.dsm-lx-day.available .d{color:var(--dsw-alias-label-primary)}

.dsm-lx-tasks{margin-top:10px;display:flex;flex-direction:column;gap:0}
.dsm-lx-task{display:flex;align-items:center;gap:8px;padding:8px 0;font-size:12px}
.dsm-lx-task+.dsm-lx-task{border-top:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-task-name{flex:1 1 auto;min-width:0;color:var(--dsw-alias-label-secondary);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-lx-task-rw{flex:0 0 auto;
  font-family:var(--ds-font-family-code,ui-monospace,monospace);
  color:var(--dsw-alias-state-success-primary);font-variant-numeric:tabular-nums}
.dsm-lx-task-st{flex:0 0 auto;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dsm-lx-task-st.done{color:var(--dsw-alias-state-success-primary)}

/* ── cowork 会话（真实 token / 思考过程）── */
.dsm-lx-cw{margin-top:14px;padding-top:14px;
  border-top:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-cw-title{font-size:12px;font-weight:600;
  color:var(--dsw-alias-label-secondary);margin-bottom:2px}
.dsm-lx-cw-sub{font-size:11px;color:var(--dsw-alias-label-tertiary);
  line-height:1.5;margin-bottom:8px}
.dsm-lx-cw-item{border:1px solid var(--dsw-alias-border-l1);
  border-radius:8px;padding:9px 10px;margin-top:8px;
  background:var(--dsw-alias-bg-layer-2)}
.dsm-lx-cw-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.dsm-lx-cw-user{flex:1 1 auto;min-width:0;font-size:12px;
  color:var(--dsw-alias-label-primary);overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap}
.dsm-lx-cw-time{flex:0 0 auto;font-size:11px;
  color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dsm-lx-cw-meta{display:flex;gap:10px;flex-wrap:wrap;margin-top:5px;
  font-size:11px;color:var(--dsw-alias-label-tertiary);
  font-variant-numeric:tabular-nums}
.dsm-lx-cw-meta b{font-weight:600;color:var(--dsw-alias-label-secondary)}
.dsm-lx-cw-bar{height:3px;border-radius:2px;margin-top:7px;
  background:var(--dsw-alias-border-l1);overflow:hidden}
.dsm-lx-cw-bar i{display:block;height:100%;
  background:var(--dsw-alias-brand-primary)}
.dsm-lx-cw-toggle{margin-top:7px;appearance:none;border:0;padding:0;
  background:none;cursor:pointer;font-size:11px;font-family:inherit;
  color:var(--dsw-alias-brand-primary)}
.dsm-lx-cw-toggle:hover{text-decoration:underline}
.dsm-lx-cw-reason{margin-top:7px;padding:8px 9px;border-radius:6px;
  background:var(--dsw-alias-bg-layer-3);
  font-size:11px;line-height:1.6;
  color:var(--dsw-alias-label-secondary);
  white-space:pre-wrap;word-break:break-word;
  max-height:240px;overflow:auto;
  font-family:var(--ds-font-family-code,ui-monospace,monospace)}

/* ── 输入框积分贴士 ──
 *
 * 挂在 conversation.input.left，紧挨着「完全权限 / 计划模式」。
 * 尺寸与形态照抄输入栏那排模式按钮：同样高度、同样圆角、同样字号，
 * 让它看起来是原生控件而不是外挂。颜色全部走 --dsw-alias-* 令牌。
 */
.dsm-lx-chip{display:inline-flex;align-items:center;gap:4px;
  height:24px;padding:0 8px;border-radius:6px;
  font-size:12px;line-height:1;white-space:nowrap;
  font-family:inherit;cursor:default;
  border:1px solid var(--dsw-alias-border-l1);
  background:var(--dsw-alias-bg-layer-2);
  color:var(--dsw-alias-label-secondary);
  font-variant-numeric:tabular-nums;
  transition:background .15s ease,color .15s ease}
.dsm-lx-chip:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsm-lx-chip-num{font-weight:600;
  font-family:var(--ds-font-family-code,ui-monospace,monospace);
  color:var(--dsw-alias-label-primary)}
.dsm-lx-chip.warn{border-color:var(--dsw-alias-state-warn-primary);
  color:var(--dsw-alias-state-warn-primary)}
.dsm-lx-chip.warn .dsm-lx-chip-num{color:var(--dsw-alias-state-warn-primary)}
.dsm-lx-chip.err{border-color:var(--dsw-alias-border-l1);
  color:var(--dsw-alias-label-tertiary)}
/* 贴士内的极简圆环：表示余额正在刷新 */
.dsm-lx-chip-spin{width:9px;height:9px;border-radius:50%;
  border:1.5px solid var(--dsw-alias-border-l2);
  border-top-color:var(--dsw-alias-brand-primary);
  animation:dsm-lx-spin .7s linear infinite}
@keyframes dsm-lx-spin{to{transform:rotate(360deg)}}

/* ── 积分弹层 ──
 *
 * 点贴士时弹出的浮层。用 fixed 定位 + 手动算坐标：贴士在输入栏底部，
 * 浮层要向上展开，用 CSS 的 bottom 定位反而更难对齐（输入栏高度会变）。
 */
.dsm-lx-pop{position:fixed;z-index:2147483000;
  min-width:260px;max-width:320px;
  border-radius:10px;padding:12px 14px;
  border:1px solid var(--dsw-alias-border-l2);
  background:var(--dsw-alias-bg-layer-1);
  box-shadow:0 8px 28px rgba(0,0,0,.18);
  font-size:12px;line-height:1.55;
  color:var(--dsw-alias-label-primary);
  font-family:inherit}
.dsm-lx-pop-title{display:flex;align-items:center;gap:6px;
  font-size:12px;font-weight:600;margin-bottom:10px;
  color:var(--dsw-alias-label-secondary)}
.dsm-lx-pop-row{display:flex;align-items:baseline;gap:8px;padding:4px 0}
.dsm-lx-pop-k{flex:0 0 56px;color:var(--dsw-alias-label-tertiary);font-size:11px}
.dsm-lx-pop-v{flex:1 1 auto;min-width:0;word-break:break-all;
  color:var(--dsw-alias-label-primary)}
.dsm-lx-pop-v.mono{font-family:var(--ds-font-family-code,ui-monospace,monospace);
  font-variant-numeric:tabular-nums}
.dsm-lx-pop-bal{font-size:20px;font-weight:600;line-height:1.2;
  font-family:var(--ds-font-family-code,ui-monospace,monospace);
  color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.dsm-lx-pop-unit{font-size:11px;color:var(--dsw-alias-label-tertiary);
  margin-left:4px}
.dsm-lx-pop-sep{height:1px;margin:9px 0;
  background:var(--dsw-alias-border-l1)}
.dsm-lx-pop-actions{display:flex;gap:8px;margin-top:11px}
.dsm-lx-pop-actions .dsm-lx-btn{flex:1 1 0;justify-content:center;
  padding:5px 10px;font-size:12px}
.dsm-lx-pop-err{margin-top:8px;font-size:11px;
  color:var(--dsw-alias-state-error-primary);line-height:1.5}
`
      document.head.appendChild(el)
    }

    async function api(path, method = 'GET', payload) {
      const init = {
        method,
        headers: { 'Content-Type': 'application/json' },
      }
      // 只有真的有载荷才带 body：GET 带 body 会被某些代理拒掉
      if (payload !== undefined) init.body = JSON.stringify(payload)
      const res = await fetch(`${API_BASE}${path}`, init)
      const text = await res.text()
      let body
      try {
        body = text ? JSON.parse(text) : {}
      } catch {
        body = { error: text }
      }
      if (!res.ok && !body.error) body.error = `HTTP ${res.status}`
      return body
    }

    /**
     * 侧边栏入口开关。
     *
     * ## 为什么默认关
     *
     * `sidebar.panellist` 占的是全局侧边栏座位 —— 所有插件共享那一列。
     * 默认往里塞一行有强加感，所以让用户自己决定。
     *
     * ## 为什么要重启
     *
     * 注册 slot 发生在 `apply()`，只在插件加载时跑一次。运行时动态注册
     * 需要一整套 dispose 状态机（trae 就是这么做的，代价不小）。
     *
     * 这里选简单路线：改完提示重启。侧边栏是低频开关，不值得为它引入
     * 一层可能在宿主版本间漂移的运行时注册逻辑。
     */
    function SidebarPanelToggle({ onNotice }) {
      const [state, setState] = react.useState({ kind: 'loading' })
      const [busy, setBusy] = react.useState(false)
      const alive = react.useRef(true)

      react.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const load = react.useCallback(async () => {
        try {
          const r = await api('/sidebar')
          if (!alive.current) return
          if (r.ok) setState({ kind: 'ready', enabled: r.sidebarPanel === true })
          else setState({ kind: 'error', error: r.error ?? '读取失败' })
        } catch (e) {
          if (alive.current) setState({ kind: 'error', error: String(e.message ?? e) })
        }
      }, [])

      react.useEffect(() => {
        load()
      }, [load])

      const toggle = async (next) => {
        setBusy(true)
        try {
          const r = await api('/sidebar', 'POST', { sidebarPanel: next })
          if (r.ok) {
            setState({ kind: 'ready', enabled: next })
            /**
             * 立即让侧边栏跟着变 —— 不用重启。
             *
             * sidebarToggleRef 是 apply() 里挂上来的 setSidebarWanted，
             * 它触发 syncPanelRegistration：拆掉旧的 slot 注册，按新状态
             * 重新注册。
             *
             * 放在服务端确认写入成功之后调，而不是乐观地先改 UI ——
             * 写失败时界面不该假装已生效。
             */
            try {
              sidebarToggleRef?.(next)
            } catch (e) {
              console.error('[dsh-connect-lingxi] 同步侧边栏失败:', e)
            }
            onNotice?.({
              kind: 'ok',
              text: next ? '侧边栏入口已开启，左侧已出现「灵犀 (WPS)」' : '侧边栏入口已关闭',
            })
          } else {
            onNotice?.({ kind: 'err', text: r.error ?? '保存失败' })
          }
        } catch (e) {
          onNotice?.({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          setBusy(false)
        }
      }

      if (state.kind === 'loading') {
        return h('div', { className: 'dsm-lx-panel' }, h('div', { className: 'dsm-lx-hint' }, '正在读取侧边栏设置…'))
      }
      if (state.kind === 'error') {
        return h(
          'div',
          { className: 'dsm-lx-panel' },
          h('div', { className: 'dsm-lx-panel-title' }, '侧边栏入口'),
          h('div', { className: 'dsm-lx-msg err' }, state.error),
          h('button', { className: 'dsm-lx-btn', onClick: load, style: { marginTop: '8px' } }, '重试'),
        )
      }

      return h(
        'div',
        { className: 'dsm-lx-panel' },
        h('div', { className: 'dsm-lx-panel-title' }, '侧边栏入口'),
        h(
          'div',
          { className: 'dsm-lx-hint', style: { marginTop: '4px', marginBottom: '2px' } },
          '开启后，左侧边栏会出现「灵犀 (WPS)」入口，点开即可看账户、智点、模型，不用进设置页。',
          h('br'),
          '侧边栏是所有插件共享的位置，所以默认关闭。',
        ),
        h(
          'label',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              marginTop: '10px',
              cursor: busy ? 'default' : 'pointer',
              fontSize: '13px',
            },
          },
          h('input', {
            type: 'checkbox',
            checked: state.enabled === true,
            disabled: busy,
            onChange: (e) => toggle(e.target.checked),
            style: { cursor: busy ? 'default' : 'pointer' },
          }),
          h('span', null, busy ? '保存中…' : '在侧边栏显示灵犀入口'),
        ),
        h(
          'div',
          { className: 'dsm-lx-hint', style: { marginTop: '8px', opacity: 0.75 } },
          '修改后立即生效，不需要重启。',
        ),
      )
    }

    /**
     * 账号迁移：导出 / 导入凭据。
     *
     * ## 为什么需要
     *
     * 扫码登录依赖本机有 Edge/Chrome（走 CDP 读 Cookie），这条路径只在
     * Windows 上成立。在手机（DSH Go 的 Ubuntu 环境）或任何 Linux 机器上，
     * `findBrowser()` 返回 null，登录直接失败。
     *
     * 有了这个面板，可以：
     *   Windows 登录 → 导出 → 把 JSON 拿到手机 → 导入
     *
     * ## 交互
     *
     * 导出：点一下，下面的文本框出现 JSON，全选复制。
     * 导入：粘贴 JSON → 点「校验」→ 看到有哪几个账号、字段全不全 → 再点「确认导入」。
     *
     * 两步是刻意的：凭据粘贴进来时人往往不看内容，直接覆盖会让他莫名其妙掉登录。
     */
    function TransferPanel({ signedIn, onNotice, onSignedIn }) {
      const [mode, setMode] = react.useState(null) // null | 'export' | 'import'
      const [text, setText] = react.useState('')
      const [preview, setPreview] = react.useState(null)
      const [busy, setBusy] = react.useState(false)

      const doExport = async () => {
        setBusy(true)
        setPreview(null)
        try {
          const r = await api('/transfer?action=export', 'POST')
          if (r.ok && Array.isArray(r.accounts)) {
            const pretty = JSON.stringify(r.accounts, null, 2)
            setText(pretty)
            setMode('export')
            onNotice?.({ kind: 'ok', text: '已导出，点文本框全选复制' })
          } else {
            onNotice?.({ kind: 'err', text: r.error ?? '导出失败' })
          }
        } catch (e) {
          onNotice?.({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          setBusy(false)
        }
      }

      const doPreview = async () => {
        if (!text.trim()) {
          onNotice?.({ kind: 'err', text: '先把导出的 JSON 贴进来' })
          return
        }
        setBusy(true)
        try {
          const r = await api('/transfer?action=preview', 'POST', { text })
          if (r.ok) {
            setPreview(r)
            const bad = r.total - r.usable
            onNotice?.({
              kind: bad > 0 ? 'info' : 'ok',
              text: `共 ${r.total} 条，可用 ${r.usable} 条${bad > 0 ? `，${bad} 条字段不全` : ''}`,
            })
          } else {
            setPreview(null)
            onNotice?.({ kind: 'err', text: r.error ?? '校验失败' })
          }
        } catch (e) {
          onNotice?.({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          setBusy(false)
        }
      }

      const doImport = async () => {
        setBusy(true)
        try {
          const r = await api('/transfer?action=import', 'POST', { text })
          if (r.ok) {
            onNotice?.({
              kind: 'ok',
              text: `导入成功：${r.nickname ?? ''}（uid ${r.uid}）${r.warning ? ' — ' + r.warning : ''}`,
            })
            setMode(null)
            setText('')
            setPreview(null)
            /**
             * 通知父卡片重读 /status。
             *
             * 不刷的话，导入完卡片上还是「未登录」的样子 —— 状态、智点、
             * 模型启用列表都是导入前的快照，用户得手动重进设置页才看得到。
             * 这一步在 DSH Go 里尤其明显，因为它的设置页不像桌面那样容易重开。
             */
            await onSignedIn?.()
          } else {
            onNotice?.({ kind: 'err', text: r.error ?? '导入失败' })
          }
        } catch (e) {
          onNotice?.({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          setBusy(false)
        }
      }

      const btn = (key, label, onClick, cls, dis) =>
        h(
          'button',
          { className: `dsm-lx-btn${cls ? ' ' + cls : ''}`, onClick, disabled: dis, key },
          label,
        )

      return h(
        'div',
        { className: 'dsm-lx-panel' },
        h('div', { className: 'dsm-lx-panel-title' }, '账号迁移'),
        h(
          'div',
          { className: 'dsm-lx-hint', style: { marginTop: '4px', marginBottom: '2px' } },
          '换设备时用：在电脑上导出，把内容贴到新设备导入。',
          h('br'),
          '扫码登录需要本机有 Edge/Chrome —— 手机上装不了，所以用这个。',
        ),
        h(
          'div',
          { className: 'dsm-lx-actions', style: { paddingTop: '10px' } },
          signedIn ? btn('exp', busy ? '导出中…' : '导出账号', doExport, '', busy) : null,
          btn('imp', '导入账号', () => {
            setMode('import')
            setText('')
            setPreview(null)
          }, '', busy),
        ),
        mode
          ? h(
              'div',
              { style: { marginTop: '12px' } },
              h('textarea', {
                className: 'dsm-lx-input',
                style: {
                  width: '100%',
                  minHeight: '110px',
                  fontFamily: 'var(--ds-font-family-code, monospace)',
                  fontSize: '11px',
                  resize: 'vertical',
                  boxSizing: 'border-box',
                },
                placeholder:
                  mode === 'export'
                    ? '（导出的 JSON 会出现在这里）'
                    : '把在电脑上导出的 JSON 整段贴进来',
                value: text,
                readOnly: mode === 'export',
                onChange: (e) => {
                  setText(e.target.value)
                  setPreview(null)
                },
              }),
              mode === 'import'
                ? h(
                    'div',
                    { className: 'dsm-lx-actions', style: { marginTop: '8px' } },
                    btn('chk', busy ? '校验中…' : '校验', doPreview, '', busy),
                    preview && preview.usable > 0
                      ? btn('ok', busy ? '导入中…' : `确认导入（${preview.usable} 条）`, doImport, 'primary', busy)
                      : null,
                    btn('cancel', '取消', () => {
                      setMode(null)
                      setText('')
                      setPreview(null)
                    }, '', false),
                  )
                : null,
              preview
                ? h(
                    'div',
                    { className: 'dsm-lx-hint', style: { marginTop: '8px' } },
                    ...preview.accounts.map((a, i) =>
                      h(
                        'div',
                        { key: `pa-${i}` },
                        `#${a.index + 1} uid=${a.uid}${a.nickname ? ' / ' + a.nickname : ''} — ` +
                          (a.complete ? '完整' : `缺 ${!a.hasKsoSid ? 'kso_sid ' : ''}${!a.hasWpsSid ? 'wps_sid' : ''}`),
                      ),
                    ),
                  )
                : null,
            )
          : null,
      )
    }

    /** 主卡片 */
    function LingxiCard() {
      ensureStyle()

      const [status, setStatus] = react.useState(null)
      const [busy, setBusy] = react.useState(null) // 'login' | 'verify' | 'logout' | null
      const [notice, setNotice] = react.useState(null) // {kind, text}
      /**
       * 刷新令牌：每次导入账号后 +1，强迫子面板重新拉数据。
       *
       * ## 为什么需要它
       *
       * 子面板（积分、签到、模型启用）都是 `useEffect` 依赖 `signedIn` 触发的。
       * 「从没登录变成已登录」会触发刷新，但**「已登录状态下换了个账号」
       * 不会** —— signedIn 一直是 true，依赖没变。
       *
       * 导入功能恰恰两种都会遇到：新装插件第一次导入（false → true），
       * 以及换账号重新导入（true → true）。
       *
       * 所以除了 `refreshStatus()` 之外，再递增这个令牌当依赖。
       */
      const [refreshToken, setRefreshToken] = react.useState(0)
      const alive = react.useRef(true)

      react.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const refreshStatus = react.useCallback(async () => {
        try {
          const s = await api('/status')
          if (alive.current) setStatus(s)
        } catch (e) {
          if (alive.current) setStatus({ signedIn: false, message: String(e.message ?? e) })
        }
      }, [])

      react.useEffect(() => {
        refreshStatus()
      }, [refreshStatus])

      /**
       * 导入账号后的完整刷新：重读 /status + 递增令牌。
       *
       * 两步都要：
       * - `refreshStatus()` 更新顶层状态（是否登录、uid、昵称）
       * - `setRefreshToken` 让积分 / 签到 / 模型面板重新拉数据
       *
       * 只做第一步的话，卡片头部会变成「已登录」，但下面的智点还是
       * 上一个账号的数字 —— 那比完全不刷新更糟，因为看起来像是对的。
       */
      const refreshAfterImport = react.useCallback(async () => {
        await refreshStatus()
        setRefreshToken((n) => n + 1)
      }, [refreshStatus])

      const doLogin = async () => {
        setBusy('login')
        setNotice({ kind: 'info', text: '已打开登录窗口，请在弹出的浏览器里扫码或输入账号密码……' })
        try {
          const r = await api('/login', 'POST')
          if (r.ok) {
            setNotice({ kind: 'ok', text: `登录成功${r.nickname ? `：${r.nickname}` : ''}（uid ${r.uid}）` })
            await refreshStatus()
          } else {
            setNotice({ kind: 'err', text: r.error ?? '登录失败' })
          }
        } catch (e) {
          setNotice({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          setBusy(null)
        }
      }

      const doVerify = async () => {
        setBusy('verify')
        try {
          const r = await api('/verify', 'POST')
          setNotice(
            r.ok
              ? { kind: 'ok', text: '凭据有效' }
              : { kind: 'err', text: r.error ?? '凭据无效' },
          )
          await refreshStatus()
        } catch (e) {
          setNotice({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          setBusy(null)
        }
      }

      const doLogout = async () => {
        setBusy('logout')
        try {
          await api('/logout', 'POST')
          setNotice({ kind: 'info', text: '已清除本地凭据（不影响灵犀客户端自己的登录）' })
          await refreshStatus()
        } catch (e) {
          setNotice({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          setBusy(null)
        }
      }

      const signedIn = status?.signedIn === true
      const dotClass = status === null ? 'off' : signedIn ? 'on' : 'err'
      const stateText = status === null ? '读取中…' : signedIn ? '已登录' : '未登录'

      const rows = [
        h(
          'div',
          { className: 'dsm-lx-row', key: 'state' },
          h('span', { className: `dsm-lx-dot ${dotClass}` }),
          h('span', { className: 'dsm-lx-k' }, '状态'),
          h('span', { className: 'dsm-lx-v' }, stateText),
        ),
      ]

      if (signedIn) {
        rows.push(
          h(
            'div',
            { className: 'dsm-lx-row', key: 'uid' },
            h('span', { className: 'dsm-lx-k' }, '账号'),
            h(
              'span',
              { className: 'dsm-lx-v' },
              status.nickname ? `${status.nickname}（uid ${status.uid}）` : `uid ${status.uid}`,
            ),
          ),
          h(
            'div',
            { className: 'dsm-lx-row', key: 'time' },
            h('span', { className: 'dsm-lx-k' }, '凭据时间'),
            h('span', { className: 'dsm-lx-v dsm-lx-mono' }, formatTime(status.capturedAt)),
          ),
          h(
            'div',
            { className: 'dsm-lx-row', key: 'src' },
            h('span', { className: 'dsm-lx-k' }, '来源'),
            h('span', { className: 'dsm-lx-v' }, sourceText(status.source)),
          ),
        )
      } else if (status?.message) {
        rows.push(
          h(
            'div',
            { className: 'dsm-lx-msg info', key: 'msg' },
            status.message,
          ),
        )
      }

      /**
       * 桌面客户端状态：决定「专家模式」这条通道是否可用。
       *
       * 后端 `/status` 的 `desktop` 字段：
       * - `installed`  → 本机有没有 `lingxi.exe`
       * - `rpcUp`      → 通道是否真的握手成功（装了也可能起不来）
       *
       * 三种情况分开提示，不要含糊成一句「不可用」：
       * 1. 没装      → 给下载引导，并说明「还能用免费通道 + 自动签到」
       * 2. 装了但没起 → 给排查方向（版本、登录态）
       * 3. 正常       → 不显示任何提示
       */
      const desktop = status?.desktop ?? null
      const rpcReady = desktop?.rpcUp === true
      const exeInstalled = desktop?.installed === true
      const rpcOffByConfig = desktop?.rpcEnabled === false

      /**
       * 客户端与通道状态提示。
       *
       * ## 3.0.0 起的语义变化
       *
       * 以前「没装客户端」是**警告**（专家模式用不了）。现在 HTTP 通道不需要
       * 客户端，所以那不再是问题 —— 只有用户**主动开了 RPC 备用通道**但客户端
       * 不可用时，才值得提示。
       *
       * 三种情况：
       * 1. 没开 RPC（默认）→ 不提示任何东西。HTTP 通道自己会工作
       * 2. 开了 RPC 但没装客户端 → 温和提示「备用通道不可用」，不报警
       * 3. 开了 RPC 且装了但起不来 → 给排查方向
       */
      const desktopBanner = (() => {
        if (!desktop) return null

        // 没开 RPC 备用通道 → 什么都不用说
        if (rpcOffByConfig) return null

        if (!exeInstalled) {
          return {
            tone: 'info',
            title: '备用通道（专家 RPC）未就绪 — 没装灵犀客户端',
            lines: [
              '这条通道需要本机装有 WPS 灵犀客户端，没装就用不了。',
              '**不影响日常使用**：推荐的「灵犀 Agent HTTP」通道不需要客户端，照常工作。',
              '想要单次智点消耗反馈时才需要它 —— 装上客户端并启动一次即可。',
            ],
          }
        }
        if (!rpcReady) {
          // 还没尝试过握手（刚装完/刚重启）→ 不报警，只说在检测。
          if (desktop.attempted !== true) {
            return {
              tone: 'info',
              title: '备用通道（专家 RPC）正在握手…',
              lines: [
                desktop.exePath ? `客户端路径：${desktop.exePath}` : null,
                '这不影响主通道。若一直停在这里，点「刷新」或重开设置页。',
              ].filter(Boolean),
            }
          }
          return {
            tone: 'warn',
            title: '备用通道（专家 RPC）没起来',
            lines: [
              desktop.exePath ? `客户端路径：${desktop.exePath}` : null,
              desktop.lastError ? `最近错误：${desktop.lastError}` : null,
              '主通道（Agent HTTP）不受影响，可以照常使用。',
              '要修它：退出并重启灵犀客户端 → 点「验证凭据」→ 仍不行就重新扫码登录。',
            ].filter(Boolean),
          }
        }
        return null // 一切正常，不打扰
      })()

      return h(
        'div',
        { className: 'dsm-lx' },
        h('div', { className: 'dsm-lx-desc' }, '把 WPS 灵犀接入 DeepSeek Harness，三条通道：'),
        // 通道开关 + 实际状态（替代原来那段静态说明文字）
        h(ChannelSwitches, { signedIn, onNotice: setNotice }),
        // 三条通道的详细对比（默认折叠）
        h(ChannelCompare),
        desktopBanner
          ? h(
              'div',
              { className: `dsm-lx-msg ${desktopBanner.tone}`, style: { marginBottom: '10px' } },
              h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, desktopBanner.title),
              ...desktopBanner.lines.map((t, i) =>
                h('div', { key: `dl-${i}`, style: { marginTop: i === 0 ? '2px' : '3px', opacity: 0.9 } }, t),
              ),
            )
          : null,
        ...rows,
        h(
          'div',
          { className: 'dsm-lx-actions' },
          h(
            'button',
            {
              className: 'dsm-lx-btn primary',
              onClick: doLogin,
              disabled: busy !== null,
              key: 'login',
            },
            busy === 'login' ? '等待登录…' : signedIn ? '重新扫码登录' : '扫码登录',
          ),
          signedIn
            ? h(
                'button',
                { className: 'dsm-lx-btn', onClick: doVerify, disabled: busy !== null, key: 'verify' },
                busy === 'verify' ? '验证中…' : '验证凭据',
              )
            : null,
          signedIn
            ? h(
                'button',
                { className: 'dsm-lx-btn danger', onClick: doLogout, disabled: busy !== null, key: 'logout' },
                '清除凭据',
              )
            : null,
        ),
        notice ? h('div', { className: `dsm-lx-msg ${notice.kind}` }, notice.text) : null,
        // 顺序：智点（账号资产，先看）/ 模型选择（配置项，后调）
        h(CreditsPanel, { signedIn, onNotice: setNotice, refreshToken }),
        // 自动签到紧跟积分面板：它是「签到」这件事的机制说明，放在现状之后最顺
        h(AutoCheckInPanel, { signedIn, onNotice: setNotice, refreshToken }),
        // 账号迁移放最后：它是低频操作，不该占前面的黄金位置
        h(TransferPanel, { signedIn, onNotice: setNotice, onSignedIn: refreshAfterImport }),
        // 侧边栏开关放最后：纯偏好设置，不影响主流程
        h(SidebarPanelToggle, { onNotice: setNotice }),
        h(ModelPicker, { onNotice: setNotice, refreshToken }),
        // CoworkPanel 不再挂到卡片上（2026-11-25，用户选择「保留代码、移除入口」）。
        //
        // 原因：它读的是 `rollout.jsonl`，而那批数据里**已经包含 RPC 通道自己的对话**
        // ——实测跑几十轮 RPC 测试后，同一目录下多出 95 个会话，就是那些轮次。
        // 所以它展示的是「RPC 已经实时给过你的东西」，但：
        //
        //   1. 时机更晚（要等 app-server 写盘）
        //   2. 信息更少（`user.input` 里没记 `expect_model`，模型名一栏全空）
        //   3. 会无限膨胀（每个 DSH 会话在那边都留一个目录）
        //
        // 它唯一还能提供、而 DSH 看不到的，是「用户在灵犀客户端里直接聊的内容」。
        // 但本插件的定位是在 DSH 里用灵犀，不是当客户端历史查看器。
        //
        // 路由 `/cowork` 保留：想查客户端历史时可以手动访问。组件与解析器也留着，
        // 将来若真需要「看客户端聊了什么」再挂回来即可。
        h(
          'div',
          { className: 'dsm-lx-hint' },
          '登录会打开一个独立窗口访问 account.wps.cn，支持扫码或账号密码。该窗口使用临时配置，不读取你日常浏览器的数据。',
        ),
      )
    }

    /**
     * 模型启用选择。
     *
     * ## 为什么需要它
     *
     * `lingxi-rpc` 会把 `model/list` 返回的 14 个模型**全部**发布到 DSH 的模型
     * 选择器里。多数人只用其中一两个，剩下 12 个纯属干扰 —— 而且每次选模型都
     * 要在长列表里找。
     *
     * 勾选后只发布的被选中的那些，列表立刻干净。保存写进插件自己的设置文件
     * （宿主 `settings.mutate` 对本插件不可靠，见 host 侧 settingsFilePath 注释）。
     *
     * ## 「未配置」与「全不选」的区别
     *
     * 后端把空数组归一化成 `undefined` = 全部启用。这是有意的：首次安装若读成
     * 「用户一个都没勾」，模型列表会空掉，看起来像 bug。所以这里也照此呈现 ——
     * `enabledIds === null` 时全部勾上。
     */
    /**
     * 三条通道的详细对比，默认折叠。
     *
     * ## 为什么做成可展开而不是直接铺开
     *
     * 这张表有 8 行 × 4 列 —— 直接显示会把「扫码登录」和「模型启用」挤到屏幕外，
     * 而用户日常根本不需要看这些。但「为什么有两个 provider 挂着同样的模型名」
     * 是真实困惑，必须能查到。
     *
     * 折中：默认只显示一行「三条通道有什么区别？」的按钮，点了才展开。
     */
    /**
     * 三条通道的开关与实时状态。
     *
     * ## 为什么需要它（3.1.3）
     *
     * 3.1.0 起 `lingxi-rpc` 降为备用通道、默认关闭。但设置卡片里**没有任何地方
     * 能看到或改这个开关** —— 用户的原话是「我有两条通道，但不知道启用了哪条」。
     *
     * 只能去改 `cordis.patch.yml` 并重启，而那个文件根本不面向用户。
     *
     * ## 设计要点
     *
     * 1. **开关与实际状态分开显示**：`rpcEnabled=true` 但没装客户端时，
     *    “开着”和“能用”是两件事，混为一谈会让用户以为坏了
     * 2. **免费通道没有开关**：它只要登录就在，关掉没意义
     * 3. **保存后要提示重启**：通道涉及子进程与连接，做不到热切换
     */
    function ChannelSwitches(props) {
      ensureStyle()
      const { signedIn, onNotice } = props
      const [state, setState] = react.useState(null)
      const [busy, setBusy] = react.useState(false)
      const alive = react.useRef(true)

      react.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const load = react.useCallback(async () => {
        try {
          const r = await api('/channels')
          if (alive.current && r.ok) setState(r)
        } catch {
          /* 静默：这只是状态展示 */
        }
      }, [])

      react.useEffect(() => {
        load()
      }, [load])

      const save = async (patch) => {
        setBusy(true)
        try {
          const r = await api('/channels', 'POST', patch)
          if (r.ok) {
            onNotice?.({ kind: 'ok', text: '已保存通道开关。**重启 DSH 后生效**（通道需要重连）。' })
            await load()
          } else {
            onNotice?.({ kind: 'err', text: r.error ?? '保存失败' })
          }
        } catch (e) {
          onNotice?.({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          if (alive.current) setBusy(false)
        }
      }

      if (!state) {
        return h('div', { className: 'dsm-lx-ch' }, h('div', { className: 'dsm-lx-hint' }, '读取通道状态…'))
      }

      // 一行 = 名称 + 标签 + 开关 + 实时状态
      const row = (opts) => {
        const { key, name, tags, enabled, available, availableText, canToggle, onToggle, hint } = opts
        return h(
          'div',
          { className: 'dsm-lx-ch-row', key },
          h('span', { className: `dsm-lx-dot ${available ? 'on' : enabled ? 'err' : 'off'}` }),
          h(
            'div',
            { className: 'dsm-lx-ch-main' },
            h(
              'div',
              { className: 'dsm-lx-ch-title' },
              h('span', null, name),
              ...(tags ?? []).map((t, i) => h('span', { key: `t${i}`, className: `dsm-lx-tag ${t.cls ?? ''}` }, t.text)),
            ),
            hint ? h('div', { className: 'dsm-lx-ch-hint' }, hint) : null,
          ),
          h(
            'span',
            { className: `dsm-lx-ch-state ${available ? 'on' : enabled ? 'warn' : 'off'}` },
            availableText,
          ),
          canToggle
            ? h('input', {
                type: 'checkbox',
                checked: enabled === true,
                disabled: busy,
                onChange: (e) => onToggle(e.target.checked),
                title: '改动后需重启 DSH 生效',
              })
            : h('span', { className: 'dsm-lx-ch-fixed', title: '只要登录就可用，无需开关' }, '固定'),
        )
      }

      return h(
        'div',
        { className: 'dsm-lx-ch' },
        row({
          key: 'http',
          name: '灵犀 Agent HTTP',
          tags: [
            { text: '推荐', cls: 'free' },
            { text: '原生工具调用', cls: '' },
          ],
          enabled: state.httpEnabled,
          available: state.httpAvailable,
          availableText: state.httpAvailable ? '运行中' : state.httpEnabled ? '未就绪' : '已关闭',
          canToggle: true,
          onToggle: (v) => save({ httpEnabled: v }),
          hint: '不需要本机客户端，只要登录态。',
        }),
        row({
          key: 'rpc',
          name: '灵犀专家 RPC',
          tags: [{ text: '备用', cls: 'warn' }],
          enabled: state.rpcEnabled,
          available: state.rpcAvailable,
          availableText: state.rpcAvailable ? '运行中' : state.rpcEnabled ? '客户端未就绪' : '已关闭',
          canToggle: true,
          onToggle: (v) => save({ rpcEnabled: v }),
          hint: '需要本机 WPS 灵犀客户端。关着时旧会话的 lingxi-rpc 选择会自动转发到 HTTP。',
        }),
        row({
          key: 'free',
          name: '灵犀 免费通道',
          tags: [{ text: '降级', cls: '' }],
          enabled: true,
          available: state.freeAvailable && signedIn,
          availableText: state.freeAvailable && signedIn ? '可用' : '需登录',
          canToggle: false,
          hint: '仅对话、不能调工具。',
        }),
        h(
          'div',
          { className: 'dsm-lx-hint', style: { marginTop: '6px', fontSize: '11px' } },
          '开关改动需重启 DSH 生效（通道涉及连接重建，做不到热切换）。',
        ),
      )
    }

    function ChannelCompare() {
      ensureStyle()
      const [open, setOpen] = react.useState(false)

      const rows = [
        ['', 'Agent HTTP', '专家 RPC', '免费通道'],
        ['provider', 'lingxi-http', 'lingxi-rpc', 'lingxi'],
        ['模型数', '16 个真模型', '16 个（同一批）', '1 个（model-s）'],
        ['工具调用', '✅ 原生 tool_calls', '⚠️ 提示词模拟', '❌ 上游已砍'],
        ['需要本机客户端', '❌ 不需要', '✅ 需要', '❌ 不需要'],
        ['真实 token', '✅', '✅', '❌ 本地估算'],
        ['缓存 token', '✅ 真实值', '✅', '❌ 拿不到'],
        ['单次智点消耗', '❌ 拿不到', '✅ credit_consumed', '❌（免费）'],
        ['协议风险', '4 个未公开请求头', 'protocol_version', '最低'],
      ]

      return h(
        'div',
        { style: { marginBottom: '10px' } },
        h(
          'button',
          {
            className: 'dsm-lx-btn',
            style: { fontSize: '11px', padding: '3px 10px' },
            onClick: () => setOpen((v) => !v),
          },
          open ? '▾ 收起通道对比' : '▸ 三条通道有什么区别？',
        ),
        open
          ? h(
              'div',
              { className: 'dsm-lx-cmp' },
              h(
                'div',
                { className: 'dsm-lx-cmp-scroll' },
                h(
                  'table',
                  null,
                  h(
                    'thead',
                    null,
                    h(
                      'tr',
                      null,
                      ...rows[0].map((c, i) => h('th', { key: `h${i}` }, c)),
                    ),
                  ),
                  h(
                    'tbody',
                    null,
                    ...rows.slice(1).map((r, ri) =>
                      h('tr', { key: `r${ri}` }, ...r.map((c, ci) => h('td', { key: `c${ci}` }, c))),
                    ),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'dsm-lx-hint', style: { marginTop: '8px' } },
                h('div', null, '「备用通道」的意义：两条通道失效原因不同，互为备份。'),
                h(
                  'div',
                  null,
                  '· HTTP 依赖 4 个未公开请求头 + 两步握手 → 灵犀改一次就废',
                ),
                h(
                  'div',
                  null,
                  '· RPC 依赖 clients 自己的 app-server → 客户端升级可能影响',
                ),
                h(
                  'div',
                  { style: { marginTop: '6px' } },
                  '想开备用通道：在插件配置里把 rpcEnabled 改成 true，然后重启 DSH。',
                ),
              ),
            )
          : null,
      )
    }

    function ModelPicker({ onNotice, refreshToken }) {
      ensureStyle()

      const [state, setState] = react.useState({ kind: 'loading' })
      const [draft, setDraft] = react.useState(null) // Set<string> | null
      const [saving, setSaving] = react.useState(false)
      const alive = react.useRef(true)

      react.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const load = react.useCallback(async () => {
        try {
          /**
           * 带上 `refresh=1`：强制让后端重新拉上游目录。
           *
           * 不带的话，后端读到「还没同步过」也会自己刷一次；但用户点
           * 「重新读取」的意图是「我怀疑现在是旧的，再拉一遍」——
           * 即使目录已经同步过也要重拉，所以显式要求强制刷新。
           */
          const r = await api('/models?refresh=1')
          if (!alive.current) return
          if (!r.ok) {
            setState({ kind: 'unavailable', error: r.error ?? '暂无可选模型' })
            return
          }
          const models = Array.isArray(r.models) ? r.models : []
          // catalogSynced=false 表示目录还是兜底表（没跟上游同步过）
          setState({ kind: 'ready', models, lastError: r.lastError ?? null, catalogSynced: r.catalogSynced !== false })
          // enabledIds 为 null 表示「未配置」→ 全部勾上
          const saved = Array.isArray(r.enabledIds) ? r.enabledIds : null
          setDraft(new Set(saved ?? models.map((m) => m.id)))
        } catch (e) {
          if (alive.current) setState({ kind: 'error', error: String(e.message ?? e) })
        }
        // refreshToken 变化 → 重建回调 → 重新拉目录（换账号后模型池可能不同）
      }, [refreshToken])

      react.useEffect(() => {
        load()
      }, [load])

      if (state.kind === 'loading') {
        return h('div', { className: 'dsm-lx-panel' }, h('div', { className: 'dsm-lx-hint' }, '正在读取模型目录…'))
      }
      if (state.kind === 'unavailable') {
        return h(
          'div',
          { className: 'dsm-lx-panel' },
          h('div', { className: 'dsm-lx-panel-title' }, '模型启用'),
          h('div', { className: 'dsm-lx-hint' }, state.error),
        )
      }
      if (state.kind === 'error') {
        return h(
          'div',
          { className: 'dsm-lx-panel' },
          h('div', { className: 'dsm-lx-panel-title' }, '模型启用'),
          h('div', { className: 'dsm-lx-msg err' }, state.error),
          h('button', { className: 'dsm-lx-btn', onClick: load }, '重试'),
        )
      }

      const models = state.models
      const selected = draft ?? new Set()
      const dirty = (() => {
        // 与「当前已保存」对比：全选 = 未配置状态
        const allIds = models.map((m) => m.id)
        const cur = selected.size === allIds.length && allIds.every((id) => selected.has(id))
        return !cur && selected.size !== 0 ? true : false
      })()

      const toggle = (id) => {
        const next = new Set(selected)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        setDraft(next)
      }

      const selectAll = () => setDraft(new Set(models.map((m) => m.id)))
      const selectNone = () => setDraft(new Set())

      const save = async () => {
        const ids = [...selected]
        // 全选时写空数组 → 后端归一化成「全部启用」，语义清晰
        const payload = ids.length === models.length ? [] : ids
        setSaving(true)
        try {
          const r = await api('/models/enabled', 'POST', { enabledIds: payload })
          if (r.ok) {
            // 保存成功后宿主会收到 llm/adapters-updated 广播，模型选择器立即重读，
            // 不需要重启 DSH。
            onNotice?.({ kind: 'ok', text: '已保存。模型选择器会立即刷新，无需重启。' })
            await load()
          } else {
            onNotice?.({ kind: 'err', text: r.error ?? '保存失败' })
          }
        } catch (e) {
          onNotice?.({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          if (alive.current) setSaving(false)
        }
      }

      return h(
        'div',
        { className: 'dsm-lx-panel' },
        h(
          'div',
          { className: 'dsm-lx-panel-head' },
          h('div', { className: 'dsm-lx-panel-title' }, `模型启用（${selected.size}/${models.length}）`),
          h(
            'div',
            { className: 'dsm-lx-panel-actions' },
            h('button', { className: 'dsm-lx-mini', onClick: selectAll, disabled: saving }, '全选'),
            h('button', { className: 'dsm-lx-mini', onClick: selectNone, disabled: saving }, '全不选'),
          ),
        ),
        h(
          'div',
          { className: 'dsm-lx-hint' },
          '勾选的模型才会出现在 DSH 的模型选择器里。全选等于不限制。',
          h('br'),
          h(
            'span',
            { style: { opacity: 0.8 } },
            '「对话模式」是免费通道，仅对话、不能调工具；其余模型走 app-server，能调工具。',
          ),
        ),
        // 目录没同步成功时说明「现在看到的是内置兜底表」，避免用户以为模型少了
        state.catalogSynced === false
          ? h(
              'div',
              { className: 'dsm-lx-msg warn', style: { marginTop: '8px' } },
              '模型目录还没和上游同步，下面是内置的兜底列表。',
              h('br'),
              h(
                'span',
                { style: { opacity: 0.85 } },
                '点「重新读取」再试一次。若一直同步不上，可能是登录态过期或网络不通 —— 见卡片顶部的提示。',
              ),
            )
          : null,
        selected.size === 0
          ? h('div', { className: 'dsm-lx-msg warn' }, '一个都没勾：保存后模型列表会退回全部（空选择等于不限制）。')
          : null,
        h(
          'div',
          { className: 'dsm-lx-models' },
          ...models.map((m) =>
            h(
              'label',
              { className: 'dsm-lx-model-row', key: m.id },
              h('input', {
                type: 'checkbox',
                checked: selected.has(m.id),
                onChange: () => toggle(m.id),
                disabled: saving,
              }),
              h('span', { className: 'dsm-lx-model-name' }, m.name),
              // 标记：免费 / 仅对话 / 模式（Pro·Max 是「模式」不是「模型」）
              m.channel === 'free' ? h('span', { className: 'dsm-lx-tag free' }, '免费') : null,
              m.channel === 'free' ? h('span', { className: 'dsm-lx-tag warn' }, '仅对话') : null,
              m.kind === 'plan' ? h('span', { className: 'dsm-lx-tag plan' }, '模式') : null,
              // 智点倍率（只有 HTTP 目录给）
              m.multiplier
                ? h('span', { className: 'dsm-lx-model-mult', title: '相对基准的智点倍率' }, m.multiplier)
                : null,
              m.contextTokens
                ? h(
                    'span',
                    { className: 'dsm-lx-model-meta' },
                    `${Math.round(m.contextTokens / 1000)}K`,
                  )
                : null,
            ),
          ),
        ),
        state.lastError ? h('div', { className: 'dsm-lx-hint' }, `目录刷新告警：${state.lastError}`) : null,
        h(
          'div',
          { className: 'dsm-lx-actions' },
          h(
            'button',
            { className: 'dsm-lx-btn primary', onClick: save, disabled: saving },
            saving ? '保存中…' : '保存选择',
          ),
          h('button', { className: 'dsm-lx-btn', onClick: load, disabled: saving }, '重新读取'),
        ),
      )
    }


    /**
     * 积分余额 + 每日签到卡片。
     *
     * 数据全来自宿主的两条路由：
     *   GET  /plugins/dsh-connect-lingxi/credits   余额 + 任务
     *   POST /plugins/dsh-connect-lingxi/claim     签到 / 领取
     *
     * 为什么要抽成独立组件：它自己有加载态、错误态和一次「领取」的中间态，
     * 混在主卡片里会让主卡片的 state 变成四五个字段互相纠缠。
     */
    function CreditsPanel(props) {
      const { signedIn, onNotice, refreshToken } = props
      const [data, setData] = react.useState(null) // {credits, tasks}
      const [loading, setLoading] = react.useState(false)
      const [claiming, setClaiming] = react.useState(null) // taskKey | null
      const [error, setError] = react.useState(null)
      const alive = react.useRef(true)

      react.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const load = react.useCallback(async () => {
        if (!signedIn) return
        setLoading(true)
        setError(null)
        try {
          const r = await api('/credits')
          if (!alive.current) return
          if (r.ok) setData({ credits: r.credits, tasks: r.tasks })
          else setError(r.error ?? '读取失败')
        } catch (e) {
          if (alive.current) setError(String(e.message ?? e))
        } finally {
          if (alive.current) setLoading(false)
        }
        // refreshToken 变化时要重建这个回调，否则换了账号还拿旧数据
      }, [signedIn, refreshToken])

      react.useEffect(() => {
        if (signedIn) load()
      }, [signedIn, load])

      async function doClaim(taskKey) {
        setClaiming(taskKey)
        try {
          const r = await api('/claim', 'POST', { taskKey })
          if (!alive.current) return
          if (r.ok) {
            // 领取后宿主已经把最新的余额与任务一起回来了，直接用
            if (r.credits || r.tasks) setData({ credits: r.credits ?? data?.credits, tasks: r.tasks ?? data?.tasks })
            const rw = r.result?.rewardAmount ?? 0
            onNotice?.({ kind: 'ok', text: `签到成功，+${rw} 智点` })
          } else {
            onNotice?.({ kind: 'err', text: r.error ?? '领取失败' })
          }
        } catch (e) {
          if (alive.current) onNotice?.({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          if (alive.current) setClaiming(null)
        }
      }

      if (!signedIn) return null

      const credits = data?.credits
      const tasks = data?.tasks
      const ci = tasks?.checkIn

      // ── 头部：总量 ──
      const head = h(
        'div',
        { key: 'head' },
        h(
          'div',
          { className: 'dsm-lx-credits-head' },
          h('span', { className: 'dsm-lx-credits-num' }, credits ? String(credits.totalBalance) : loading ? '…' : '—'),
          h('span', { className: 'dsm-lx-credits-unit' }, '智点'),
          tasks
            ? h(
                'span',
                { className: 'dsm-lx-credits-unit', style: { marginLeft: 'auto' } },
                `累计已领 ${tasks.totalClaimedCredits}`,
              )
            : null,
        ),
        credits && credits.grants.length > 0
          ? h(
              'div',
              { className: 'dsm-lx-credits-sub' },
              `${credits.grants.length} 笔额度，最近一笔 ${credits.grants[0].expiresInDays ?? '?'} 天后过期`,
            )
          : credits
            ? h('div', { className: 'dsm-lx-credits-sub' }, '暂无可用额度')
            : null,
      )

      // ── 额度明细 ──
      const grantList =
        credits && credits.grants.length > 0
          ? h(
              'div',
              { className: 'dsm-lx-grants', key: 'grants' },
              ...credits.grants.slice(0, 6).map((g, i) =>
                h(
                  'div',
                  { className: 'dsm-lx-grant', key: i },
                  h('span', { className: 'dsm-lx-grant-num' }, String(g.balance)),
                  h(
                    'span',
                    null,
                    g.consumed > 0 ? `已用 ${g.consumed} / ${g.value}` : `共 ${g.value}`,
                  ),
                  h(
                    'span',
                    {
                      className: `dsm-lx-grant-exp${g.expiresInDays !== null && g.expiresInDays <= 7 ? ' warn' : ''}`,
                    },
                    g.expiresInDays === null
                      ? ''
                      : g.expiresInDays <= 0
                        ? '已过期'
                        : `${g.expiresInDays} 天后过期`,
                  ),
                ),
              ),
            )
          : null

      // ── 7 天签到格 ──
      const dayCells =
        ci && ci.days.length > 0
          ? h(
              'div',
              { className: 'dsm-lx-days', key: 'days' },
              ...ci.days.map((d) =>
                h(
                  'div',
                  {
                    key: d.day,
                    className: [
                      'dsm-lx-day',
                      d.status === 'claimed' ? 'claimed' : '',
                      d.status === 'available' ? 'available' : '',
                      d.day === ci.todayDay ? 'today' : '',
                    ]
                      .filter(Boolean)
                      .join(' '),
                    title: d.date,
                  },
                  h('span', { className: 'd' }, `D${d.day}`),
                  h('span', { className: 'r' }, `+${d.reward}`),
                ),
              ),
            )
          : null

      // ── 签到按钮 ──
      const signBtn = ci
        ? h(
            'button',
            {
              className: 'dsm-lx-btn primary',
              onClick: () => doClaim(ci.taskKey),
              disabled: !ci.canSignInToday || claiming !== null,
              title: ci.todaySigned ? '今天已签到，明天再来' : '',
            },
            claiming === ci.taskKey
              ? '签到中…'
              : ci.todaySigned
                ? `今天已签到（连续 ${ci.consecutiveDays} 天）`
                : ci.canSignInToday
                  ? `立即签到 +${ci.todayReward}`
                  : '签到状态未知',
          )
        : null

      // ── 其它任务 ──
      const TASK_LABELS = {
        try_group_chat: '体验群聊',
        vip_365_bonus: 'VIP 365 奖励',
        try_expert_mode: '体验专家模式',
        use_lingxi_client: '使用灵犀客户端',
      }
      const otherTasks =
        tasks && tasks.oneTime.length > 0
          ? h(
              'div',
              { className: 'dsm-lx-tasks', key: 'tasks' },
              ...tasks.oneTime.map((t) =>
                h(
                  'div',
                  { className: 'dsm-lx-task', key: t.taskKey },
                  h('span', { className: 'dsm-lx-task-name' }, TASK_LABELS[t.taskKey] ?? t.taskKey),
                  h('span', { className: 'dsm-lx-task-rw' }, `+${t.reward}`),
                  t.status === 'claimed'
                    ? h('span', { className: 'dsm-lx-task-st done' }, '已领取')
                    : t.status === 'claimable'
                      ? h(
                          'button',
                          {
                            className: 'dsm-lx-btn',
                            style: { padding: '2px 8px', fontSize: '11px' },
                            onClick: () => doClaim(t.taskKey),
                            disabled: claiming !== null,
                          },
                          claiming === t.taskKey ? '领取中…' : '领取',
                        )
                      : h('span', { className: 'dsm-lx-task-st' }, '未完成'),
                ),
              ),
            )
          : null

      return h(
        'div',
        { className: 'dsm-lx-credits' },
        head,
        error
          ? h(
              'div',
              { className: 'dsm-lx-msg err' },
              error,
              h(
                'button',
                {
                  className: 'dsm-lx-btn',
                  style: { marginLeft: '8px', padding: '2px 8px', fontSize: '11px' },
                  onClick: load,
                },
                '重试',
              ),
            )
          : null,
        grantList,
        dayCells,
        signBtn
          ? h('div', { className: 'dsm-lx-actions', style: { paddingTop: '10px' } }, signBtn, h(
              'button',
              { className: 'dsm-lx-btn', onClick: load, disabled: loading || claiming !== null },
              loading ? '刷新中…' : '刷新',
            ))
          : null,
        otherTasks,
      )
    }

    /**
     * 每日自动签到面板。
     *
     * ## 为什么单独一块而不是混进积分面板
     *
     * 积分面板回答的是「我现在有多少智点、今天签了没」——那是**现状**。
     * 这块回答的是「它会不会自己签、几点签、上次成没成」——那是**机制**。
     * 两件事混在一起，用户会分不清那个「签到」按钮和他设的自动签到是什么关系。
     *
     * ## 数据源
     *
     * `GET /autocheckin` 一次拿全：配置、今天记录、最近 7 天、下次触发时刻。
     * 手动触发走 `POST /autocheckin?force=1`（force 会绕过「今天已签」的本地记录，
     * 这样用户点「立即签到」时看到的是上游的真实结果，而不是本地缓存）。
     */
    function AutoCheckInPanel(props) {
      const { signedIn, onNotice, refreshToken } = props
      const [state, setState] = react.useState({ kind: 'loading' })
      const [busy, setBusy] = react.useState(false)
      const alive = react.useRef(true)

      react.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const load = react.useCallback(async () => {
        try {
          const r = await api('/autocheckin')
          if (!alive.current) return
          if (r.ok) setState({ kind: 'ready', data: r })
          else setState({ kind: 'error', error: r.error ?? '读取失败' })
        } catch (e) {
          if (alive.current) setState({ kind: 'error', error: String(e.message ?? e) })
        }
        // refreshToken 变化 → 重建回调 → 下面的 effect 重新拉一次
      }, [refreshToken])

      react.useEffect(() => {
        if (signedIn) load()
      }, [signedIn, load])

      const runNow = async () => {
        setBusy(true)
        try {
          const r = await api('/autocheckin?force=1', 'POST')
          if (!alive.current) return
          if (r.ok && r.claimed) {
            onNotice?.({ kind: 'ok', text: `签到成功，+${r.reward} 智点（累计 ${r.total}）` })
          } else if (r.ok && r.skipped) {
            onNotice?.({ kind: 'info', text: '今天已经签过了（上游确认），没有重复领取' })
          } else {
            onNotice?.({ kind: 'err', text: r.error ?? '签到失败' })
          }
          await load()
        } catch (e) {
          if (alive.current) onNotice?.({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          if (alive.current) setBusy(false)
        }
      }

      /**
       * 保存自动签到开关 / 时间。
       *
       * 后端走 PATCH `/autocheckin`，写进插件自己的设置文件并立刻更新内存快照，
       * 所以**不用重启 DSH**（定时器每 60 秒重新读一次配置）。
       */
      const saveConfig = async (patch) => {
        setBusy(true)
        try {
          const r = await api('/autocheckin', 'PATCH', patch)
          if (!alive.current) return
          if (r.ok) {
            onNotice?.({
              kind: 'ok',
              text:
                typeof patch.enabled === 'boolean'
                  ? patch.enabled
                    ? '自动签到已开启，每天到点自动领智点。'
                    : '自动签到已关闭。「立即签到」仍然可以手动领。'
                  : '签到时间已更新。',
            })
            await load()
          } else {
            onNotice?.({ kind: 'err', text: r.error ?? '保存失败' })
          }
        } catch (e) {
          if (alive.current) onNotice?.({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          if (alive.current) setBusy(false)
        }
      }

      if (state.kind === 'loading') {
        return h('div', { className: 'dsm-lx-auto' }, h('div', { className: 'dsm-lx-hint' }, '正在读取签到状态…'))
      }
      if (state.kind === 'error') {
        return h(
          'div',
          { className: 'dsm-lx-auto' },
          h('div', { className: 'dsm-lx-panel-title' }, '自动签到'),
          h('div', { className: 'dsm-lx-msg err' }, state.error),
          h('button', { className: 'dsm-lx-btn', onClick: load }, '重试'),
        )
      }

      const d = state.data ?? {}
      const cfg = d.config ?? {}
      const todayRec = d.todayRecord ?? null
      const recent = Array.isArray(d.recent) ? d.recent : []

      /**
       * 今日状态：一条明确的结论，不要让用户自己从记录里推。
       *
       * 三个状态要分清：
       * - `already` = 上游确认今天已签，但**不是这次领的**（可能是插件启动前
       *   在客户端里手动签的，或者上一轮自动签到已经领过）
       * - 有 reward 正常成功 = 这次领到了，把数额写出来
       * - 失败 = 把原因写出来，否则用户只看到「没签成」不知道该怎么办
       */
      const todayLine = (() => {
        if (todayRec?.ok && todayRec.already) {
          const rw = Number(todayRec.reward ?? 0)
          return {
            text: rw > 0 ? `今天已签，+${rw} 智点（此前已领）` : '今天已签（此前已领）',
            tone: 'ok',
          }
        }
        if (todayRec?.ok) {
          const rw = Number(todayRec.reward ?? 0)
          return {
            text: rw > 0 ? `今天已签，+${rw} 智点` : '今天已签',
            tone: 'ok',
          }
        }
        if (todayRec && todayRec.ok === false) {
          return { text: `今天没签成：${todayRec.error ?? '未知原因'}`, tone: 'err' }
        }
        return { text: '今天还没签', tone: 'warn' }
      })()

      const timeText = `${String(cfg.hour ?? 0).padStart(2, '0')}:${String(cfg.minute ?? 5).padStart(2, '0')}`

      // 下次触发：转成本地可读
      const nextText = (() => {
        if (!cfg.enabled) return '已关闭'
        if (!d.nextAt) return '—'
        try {
          const t = new Date(d.nextAt)
          const now = new Date()
          const sameDay = t.toDateString() === now.toDateString()
          const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
          return sameDay ? `今天 ${hm}` : `明天 ${hm}`
        } catch {
          return '—'
        }
      })()

      return h(
        'div',
        { className: 'dsm-lx-auto' },
        h(
          'div',
          { className: 'dsm-lx-panel-head' },
          h('div', { className: 'dsm-lx-panel-title' }, '自动签到'),
          /**
           * 这里是**开关**，不是标签。
           *
           * 原来只显示一个「已启用」的静态标签，用户点不了，想关掉只能去改
           * `cordis.patch.yml` 重启 —— 那对普通用户等于没法关。
           */
          h(
            'label',
            { className: 'dsm-lx-switch', title: '关闭后不再自动领，但「立即签到」仍可手动用' },
            h('input', {
              type: 'checkbox',
              checked: cfg.enabled === true,
              disabled: busy,
              onChange: (e) => saveConfig({ enabled: e.target.checked }),
            }),
            h('span', { className: `dsm-lx-switch-text ${cfg.enabled ? 'on' : 'off'}` }, cfg.enabled ? '已启用' : '已关闭'),
          ),
        ),
        h(
          'div',
          { className: 'dsm-lx-hint', style: { marginTop: '6px' } },
          cfg.enabled
            ? `每天 ${timeText} 自动领智点，不消耗任何模型 token。下次：${nextText}`
            : '自动签到已关闭。想立刻领可以点下面的「立即签到」。',
        ),
        /**
         * 时间设置。
         *
         * 只在开启时显示 —— 关着的时候改时间没有意义，摆在那里只是噪音。
         * 用两个 `select` 而不是 `<input type="time">`：后者在 Electron 里的
         * 原生控件样式和卡片差太远，而且用户多数只是想选个整点。
         */
        cfg.enabled
          ? h(
              'div',
              { className: 'dsm-lx-time' },
              h('span', { className: 'dsm-lx-time-label' }, '每天'),
              h(
                'select',
                {
                  className: 'dsm-lx-select',
                  value: String(cfg.hour ?? 0),
                  disabled: busy,
                  onChange: (e) => saveConfig({ hour: Number(e.target.value) }),
                },
                ...Array.from({ length: 24 }, (_, i) =>
                  h('option', { key: `h${i}`, value: String(i) }, String(i).padStart(2, '0')),
                ),
              ),
              h('span', null, ':'),
              h(
                'select',
                {
                  className: 'dsm-lx-select',
                  value: String(cfg.minute ?? 5),
                  disabled: busy,
                  onChange: (e) => saveConfig({ minute: Number(e.target.value) }),
                },
                ...[0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map((m) =>
                  h('option', { key: `m${m}`, value: String(m) }, String(m).padStart(2, '0')),
                ),
              ),
              h('span', { className: 'dsm-lx-time-suffix' }, '领智点'),
            )
          : null,
        h(
          'div',
          { className: `dsm-lx-msg ${todayLine.tone}`, style: { marginTop: '10px' } },
          todayLine.text,
        ),
        /**
         * 最近 7 天网格。
         *
         * ⚠️ **必须补齐成固定 7 格，不能只渲染有记录的日子。**
         *
         * 第一版就是 `recent.map(...)`，结果状态文件里只有今天一条记录时，
         * 界面上只出现一个孤零零的「29」—— 看起来像 bug，用户也读不出
         * 「前几天到底签没签」。
         *
         * 现在按「今天往前数 7 天」生成完整网格，没记录的日子显示 `·`（未知），
         * 有记录的成功显示日期数字，失败显示 `×`。这样一眼能看出连续签到情况。
         */
        (() => {
          const byDate = new Map(recent.map((r) => [String(r.date ?? ''), r]))
          const todayDate = d.today ? new Date(`${d.today}T00:00:00`) : new Date()
          const cells = []
          for (let back = 6; back >= 0; back--) {
            const dt = new Date(todayDate)
            dt.setDate(dt.getDate() - back)
            const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
            const rec = byDate.get(key)
            const isToday = key === d.today
            let cls = 'unknown'
            let label = String(dt.getDate())
            let title = `${key} 无记录`
            if (rec) {
              if (rec.ok) {
                cls = 'ok'
                label = String(dt.getDate())
                title = `${key} 已签${rec.reward ? ` +${rec.reward} 智点` : ''}`
              } else {
                cls = 'err'
                label = '×'
                title = `${key} 失败：${rec.error ?? '未知原因'}`
              }
            } else if (isToday) {
              cls = 'pending'
              title = `${key} 今天还没签`
            }
            cells.push(
              h(
                'span',
                {
                  key,
                  className: `dsm-lx-auto-day ${cls}${isToday ? ' today' : ''}`,
                  title,
                },
                label,
              ),
            )
          }
          return h(
            'div',
            { className: 'dsm-lx-auto-days' },
            ...cells,
            h('span', { className: 'dsm-lx-auto-legend' }, '近 7 天'),
          )
        })(),
        h(
          'div',
          { className: 'dsm-lx-actions' },
          /**
           * 手动签到。
           *
           * 和上面的自动签到**不是重复功能**，两件事：
           * - 自动：到点自己领（关闭后就不领了）
           * - 手动：现在立刻领一次（错过定时、或想确认今天到底签没签）
           *
           * 两者调的是同一个上游接口，重复领会被上游拒绝（回 `skipped`），
           * 所以不会多领也不会白扣。按钮文字点明「手动」是为了让用户一眼看出
           * 它和上面的开关各管什么。
           */
          h(
            'button',
            { className: 'dsm-lx-btn', onClick: runNow, disabled: busy, title: '立刻领一次（不是开关，不影响自动签到）' },
            busy ? '签到中…' : '立即手动签到',
          ),
          h('button', { className: 'dsm-lx-btn', onClick: load, disabled: busy }, '刷新'),
        ),
      )
    }

    /**
     * 灵犀客户端会话（cowork）的历史记录查看器。
     *
     * ## ⚠️ 当前**未挂载**到设置卡片（2026-11-25 起）
     *
     * 保留代码是因为它还有唯一一个不可替代的用途：查看**用户在灵犀客户端 App 里
     * 直接聊过的内容**——那部分 DSH 完全看不到。
     *
     * 但它不再挂在卡片上，原因见 `LingxiCard` 里移除挂载处的注释。简要说：
     * `rollout.jsonl` 里**也包含 RPC 通道自己的对话**（实测跑几十轮 RPC 测试后，
     * 同一目录多出 95 个会话），而它比 RPC 实时数据更晚、更少（模型名全空）、
     * 还会无限膨胀。
     *
     * ## 数据来源与已知缺陷
     *
     * 读本机 `rollout.jsonl`。注意 `user.input` 事件里**没有** `expect_model`
     * 字段，所以这里拿不到模型名（RPC 通道从 `run.start` 事件拿，那边是有的）。
     *
     * @deprecated 不挂载。要在设置页恢复展示，把 `LingxiCard` 里的
     *   `h(CoworkPanel, { signedIn })` 加回去即可。
     */
    function CoworkPanel(props) {
      const { signedIn } = props
      const [data, setData] = react.useState(null)
      const [open, setOpen] = react.useState({}) // sessionId -> bool
      const alive = react.useRef(true)

      react.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      react.useEffect(() => {
        if (!signedIn) return
        let cancelled = false
        ;(async () => {
          try {
            const r = await api('/cowork?limit=20')
            if (!cancelled && alive.current) setData(r)
          } catch (e) {
            if (!cancelled && alive.current) setData({ ok: false, error: String(e.message ?? e) })
          }
        })()
        return () => {
          cancelled = true
        }
      }, [signedIn])

      if (!signedIn || !data) return null
      const sessions = data.sessions ?? []
      if (!data.ok || sessions.length === 0) {
        return h(
          'div',
          { className: 'dsm-lx-cw' },
          h('div', { className: 'dsm-lx-cw-title' }, '客户端会话用量'),
          h('div', { className: 'dsm-lx-cw-sub' }, data.note ?? data.error ?? '暂无记录'),
        )
      }

      const withUsage = sessions.filter((s) => s.usage)
      const totalTokens = withUsage.reduce((n, s) => n + (s.usage?.totalTokens ?? 0), 0)

      const items = sessions.map((s) => {
        const u = s.usage
        const ctxPct = u?.context ? Math.min(100, u.context.usagePercent) : 0
        const isOpen = open[s.sessionId] === true
        return h(
          'div',
          { className: 'dsm-lx-cw-item', key: s.sessionId },
          h(
            'div',
            { className: 'dsm-lx-cw-head' },
            h('span', { className: 'dsm-lx-cw-user' }, s.userText || '(无输入文本)'),
            h('span', { className: 'dsm-lx-cw-time' }, timeAgo(s.mtime)),
          ),
          h(
            'div',
            { className: 'dsm-lx-cw-meta' },
            u
              ? h('span', null, h('b', null, String(u.totalTokens)), ' tokens')
              : h('span', null, '无 token 记录'),
            u ? h('span', null, `in ${u.inputTokens}`) : null,
            u ? h('span', null, `out ${u.outputTokens}`) : null,
            s.model ? h('span', null, s.model) : null,
            s.effort ? h('span', null, s.effort) : null,
            s.reasoningLength > 0 ? h('span', null, `思考 ${s.reasoningLength} 字`) : null,
          ),
          u && u.context
            ? h(
                'div',
                { className: 'dsm-lx-cw-bar', title: `上下文 ${ctxPct.toFixed(2)}%` },
                h('i', { style: { width: `${Math.max(1, ctxPct)}%` } }),
              )
            : null,
          s.reasoningLength > 0
            ? h(
                'button',
                {
                  className: 'dsm-lx-cw-toggle',
                  onClick: () => setOpen((prev) => ({ ...prev, [s.sessionId]: !isOpen })),
                },
                isOpen ? '收起思考过程' : `展开思考过程（${s.reasoningLength} 字）`,
              )
            : null,
          isOpen && s.reasoning ? h('div', { className: 'dsm-lx-cw-reason' }, s.reasoning) : null,
        )
      })

      return h(
        'div',
        { className: 'dsm-lx-cw' },
        h('div', { className: 'dsm-lx-cw-title' }, '客户端会话用量'),
        h(
          'div',
          { className: 'dsm-lx-cw-sub' },
          `从本机灵犀客户端读出的 ${sessions.length} 条会话，合计 ${totalTokens} tokens。` +
            '这是客户端自己跑的对话；本插件经 HTTP 发起的对话上游不返回用量。',
        ),
        ...items,
      )
    }

    /** 相对时间：10 秒前 / 5 分钟前 / 3 小时前 / 2 天前 */
    function timeAgo(ms) {
      if (!ms) return ''
      const d = Date.now() - ms
      const s = Math.floor(d / 1000)
      if (s < 60) return `${s} 秒前`
      const m = Math.floor(s / 60)
      if (m < 60) return `${m} 分钟前`
      const hh = Math.floor(m / 60)
      if (hh < 24) return `${hh} 小时前`
      return `${Math.floor(hh / 24)} 天前`
    }

    function formatTime(iso) {
      try {
        const d = new Date(iso)
        if (Number.isNaN(d.getTime())) return String(iso)
        const pad = (n) => String(n).padStart(2, '0')
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
      } catch {
        return String(iso)
      }
    }

    function sourceText(s) {
      switch (s) {
        case 'browser-login':
          return '扫码登录'
        case 'file':
          return '凭据文件'
        default:
          return s ?? '未知'
      }
    }

    /** 侧栏图标：绿底圆形 + 灵 */
    /**
     * 侧栏图标：与 PNG 图标同一设计（渐变圆角方块 + L 白 / X 薄荷）。
     *
     * 为什么要手写 SVG 而不是 `<img src>`：槽位把 size 传进来，SVG 能无损缩放；
     * 而且导航图标通常是单色/双色矢量，位图在 16px 下会糊。
     *
     * 颜色用固定品牌绿而非主题 token：这是**品牌标识**，不是 UI 语义色，
     * 深浅主题都应保持同一识别度（PNG 图标同理）。
     */
    function LingxiIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      const gid = 'dsm-lx-g'
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 32 32',
          style: { display: 'block', opacity: props?.active === false ? 0.72 : 1 },
          'aria-hidden': 'true',
        },
        // 渐变定义（同尺寸下 id 冲突无碍，各自作用域独立）
        h(
          'defs',
          null,
          h(
            'linearGradient',
            { id: gid, x1: '0', y1: '0', x2: '1', y2: '1' },
            h('stop', { offset: '0%', stopColor: '#3ad28c' }),
            h('stop', { offset: '100%', stopColor: '#0a4e34' }),
          ),
        ),
        // 圆角方块底
        h('rect', {
          x: 0,
          y: 0,
          width: 32,
          height: 32,
          rx: 7.5,
          fill: `url(#${gid})`,
        }),
        // 顶部高光
        h('path', {
          d: 'M0 7.5 A7.5 7.5 0 0 1 7.5 0 H24.5 A7.5 7.5 0 0 1 32 7.5 V12 C32 5 24 2 14 2 C6 2 0 5 0 12 Z',
          fill: '#ffffff',
          opacity: 0.14,
        }),
        /**
         * LX 文字。
         *
         * ## 为什么用 <text> 而不是手写 path
         *
         * 原来这里是两条手工 path：
         *
         * ```
         * L: M8.6 9.2 h3.1 v11.4 h6.1 v2.9 h-9.2 z          ← x 范围 8.6–17.8
         * X: M18.5 9.2 h3.5 l2.2 3.9 …                     ← x 范围 18.5–34.3
         * ```
         *
         * 三个问题：
         *
         * 1. **整体偏右 5.45px**：墨迹 x=[8.6, 34.3]，中心 21.45，画布中心 16。
         * 2. **X 超出画布**：x 到 34.3，而 viewBox 只有 32 —— 右侧被裁掉一角。
         * 3. **L 高 14.3、X 高 7.8**：高度差近一倍，X 显得又小又飘。
         *
         * ## ⚠️ 必须是**一个** `<text>` 画整串，不能用两个
         *
         * 我第一版修成了两个独立 `<text>`（L 在 x=16、X 在 x=24.4，
         * 各自 `text-anchor="middle"`），结果**仍然偏右 4.2px**：
         *
         * ```
         * 两个字符各自按自身墨迹中心对齐 → 整体中心 = (16 + 24.4)/2 = 20.2
         * 画布中心 16 → 偏右 4.2px
         * ```
         *
         * 而且 Georgia 的 L 与 X 墨迹宽度比是 0.686 : 0.811（差 18%），
         * 简单取中点是错的。
         *
         * 正确做法：**一个 `<text>` 放 "LX" 整串**，`text-anchor="middle"`
         * 会按整串的真实墨迹居中；颜色用 `<tspan>` 分段上色即可。
         *
         * 实测 Georgia Bold 度量（size=1000）：L 宽 686、X 宽 811、整串 1497，
         * 所以 fontSize ≈ 11.1 时整串墨迹宽 16.6px（画布 32 的 52%，边距合适）。
         */
        h(
          'text',
          {
            x: 16,
            y: 16,
            textAnchor: 'middle',
            dominantBaseline: 'central',
            fontFamily: "Georgia, 'Times New Roman', 'Songti SC', serif",
            fontSize: 11.1,
            fontWeight: 700,
            fill: '#ffffff',
            style: { userSelect: 'none' },
          },
          h('tspan', { fill: '#ffffff' }, 'L'),
          h('tspan', { fill: '#acf8d4' }, 'X'),
        ),
      )
    }

    // ── 注册 ──
    //
    // ⚠️ `inject` 必须导出：客户端插件同样走 Cordis 的服务闸门，
    // 未声明的服务（这里就是 `slots`）在 `apply` 里访问会直接抛错，
    // 而抛错位置在 `ctx.slots.inject(...)` 内部 —— 表现为「卡片静默不出现」。
    exports.inject = ['slots']

    /**
     * 输入框里的积分贴士 + 点击展开的浮层。
     *
     * 挂在 `conversation.input.left` —— DSH 输入栏 `modes` 那一排里紧跟
     * 「完全权限」与「计划模式」之后的 **list 型** slot。选它而不是
     * `conversation.input.dock`：dock 在输入框上方单独一行，是另一块区域。
     *
     * 数据源 `/plugins/dsh-connect-lingxi/balance`：只打一次
     * `credits/balance`，不碰 tasks，够轻，可以反复拉。
     */
    /**
     * 侧边栏整页：把设置卡片原样搬到中间栏。
     *
     * ## 为什么复用 LingxiCard 而不是重写一份
     *
     * 卡片里已经有登录、智点、签到、模型启用、账号迁移五块。侧边栏要的是
     * 「不打开设置也能快速看/操作」，内容本来就该一致 —— 写两份 UI 意味着
     * 以后每加一个功能都要改两处，迟早会漂移。
     *
     * ## 为什么包一层外壳
     *
     * LingxiCard 是给设置页写的：它假设外层已有标题栏和内边距。直接塞进
     * main 会贴着屏幕边缘，且没有「返回对话」的出口。所以这里补一个
     * 页头（图标 + 标题 + 返回）和一个有最大宽度的内容列。
     *
     * 最大宽度用 860px：DSH 自己的设置页也是这个量级，宽屏上不会把
     * 表单拉成一行几百字。
     *
     * ## 返回按钮是软探测
     *
     * `layout` 服务不一定存在（老版本 DSH）。拿不到就隐藏按钮，而不是
     * 让整页渲染失败 —— 页面本身不依赖它。
     */
    function LingxiSidebarPage(props) {
      ensureStyle()
      const softGet = props?.softGet
      const backToConversation = () => {
        const layout = softGet?.('layout')
        if (layout && typeof layout.selectPanel === 'function') layout.selectPanel(null)
      }
      const canBack = (() => {
        const layout = softGet?.('layout')
        return Boolean(layout && typeof layout.selectPanel === 'function')
      })()

      return h(
        'div',
        {
          className: 'dsm-lx-page',
          style: {
            boxSizing: 'border-box',
            height: '100%',
            overflow: 'auto',
            padding: '24px clamp(16px, 4vw, 40px) 40px',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '18px',
          },
        },
        h(
          'div',
          { style: { width: '100%', maxWidth: '860px', display: 'flex', flexDirection: 'column', gap: '10px' } },
          canBack
            ? h(
                'button',
                {
                  className: 'dsm-lx-btn',
                  onClick: backToConversation,
                  style: { alignSelf: 'flex-start' },
                },
                '← 返回对话',
              )
            : null,
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
            h(LingxiIcon, { size: 28 }),
            h('div', { style: { fontSize: '18px', fontWeight: 600 } }, 'WPS 灵犀'),
          ),
        ),
        h('div', { style: { width: '100%', maxWidth: '860px' } }, h(LingxiCard)),
      )
    }

    function CreditsChip() {
      ensureStyle()
      const [state, setState] = react.useState({ kind: 'loading' })
      const [open, setOpen] = react.useState(false)
      const [pos, setPos] = react.useState({ left: 0, bottom: 0 })
      const [busy, setBusy] = react.useState(false)
      const anchorRef = react.useRef(null)
      const popRef = react.useRef(null)
      const alive = react.useRef(true)

      react.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const load = react.useCallback(async () => {
        setBusy(true)
        try {
          const r = await api('/balance')
          if (!alive.current) return
          if (r.ok) {
            setState({
              kind: 'ok',
              total: r.totalBalance,
              expiry: r.nearestExpiryDays,
              uid: r.uid,
              nickname: r.nickname,
              at: r.at,
            })
          } else {
            setState({ kind: 'off', reason: r.error || '未登录', at: Date.now() })
          }
        } catch (e) {
          if (alive.current) setState({ kind: 'off', reason: String(e.message ?? e), at: Date.now() })
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [])

      react.useEffect(() => {
        load()
        // 每 3 分钟刷一次：积分变化慢，但用户签完到希望看到数字动
        const timer = setInterval(load, 180000)
        return () => clearInterval(timer)
      }, [load])

      // 浮层打开时：算位置 + 点外面 / 按 Esc 关闭
      react.useEffect(() => {
        if (!open) return undefined
        const place = () => {
          const el = anchorRef.current
          if (!el || typeof el.getBoundingClientRect !== 'function') return
          const r = el.getBoundingClientRect()
          // ⚠️⚠️ 位置计算的两个坑（2026-11-24 本机实测修正）：
          //
          // 坑 1：浮层用 `position: fixed`，但只要任一祖先带 transform/filter/
          //   perspective/will-change，fixed 会**改为相对那个祖先定位**而不是视口。
          //   DSH 输入栏有展开动画 ⇒ 命中这个陷阱 ⇒ 浮层整体偏移数百像素（实测偏右
          //   约 480px）。修法见渲染处的 `react_dom.createPortal(..., document.body)`：
          //   挂到 body 后脱离所有祖先，fixed 才真正相对视口。
          //
          // 坑 2：原先 `left: Math.max(8, r.left)` 只做左钳制、且以**左边缘**对齐。
          //   浮层宽 260–320px（CSS 的 min/max-width），chip 靠右时会溢出视口。
          //   改为「水平居中于 chip + 两侧钳制」：先用 chip 中心减去半宽，再夹到
          //   [8, innerWidth - popW - 8]。
          //
          // ⚠️ popRef.current 在**首次** place() 时还是 null（浮层尚未挂载），
          //   故 offsetWidth 拿不到，用 280 作为兜底（CSS min 260 / max 320 的中值）。
          //   浮层挂载后 resize/scroll 会再算一次，届时用真实宽度。
          const pop = popRef.current
          const popW = pop && pop.offsetWidth ? pop.offsetWidth : 280
          const centered = r.left + r.width / 2 - popW / 2
          const left = Math.max(8, Math.min(centered, window.innerWidth - popW - 8))
          // 向上展开：浮层底边贴在贴士上沿再留 8px
          setPos({ left, bottom: window.innerHeight - r.top + 8 })
        }
        place()
        // 浮层刚挂载时 popRef 才有值 ⇒ 下一帧再算一次，用真实 offsetWidth 校正
        const raf = typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame(place)
          : null
        const onDown = (ev) => {
          const p = popRef.current
          const a = anchorRef.current
          if (p && p.contains(ev.target)) return
          if (a && a.contains(ev.target)) return
          setOpen(false)
        }
        const onKey = (ev) => {
          if (ev.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onDown, true)
        document.addEventListener('keydown', onKey)
        window.addEventListener('resize', place)
        window.addEventListener('scroll', place, true)
        return () => {
          if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
          document.removeEventListener('mousedown', onDown, true)
          document.removeEventListener('keydown', onKey)
          window.removeEventListener('resize', place)
          window.removeEventListener('scroll', place, true)
        }
      }, [open])

      /**
       * 打开插件详细设置。
       *
       * DSH 的 settings store 注册在 `sidebar.settings` 这个 slot 的 `store`
       * 选项上（见 dsh-client-ui-settings-general）：
       *   register({ name:'sidebar.settings', store: shellStore, ... })
       * StoredEntry 带 `store` 字段，所以能从 slots 服务取到那个 StoreHandle，
       * 再 `create().actions.openSection(id)` 直接跳到本插件设置分区。
       *
       * 取不到时静默失败：不能因为一个跳转按钮把整个贴士搞崩。
       */
      function openSettings() {
        setOpen(false)
        try {
          const slots = ctxRef.slots
          const entries = slots.entries('sidebar.settings') || []
          for (const e of entries) {
            const store = e && e.store
            if (!store || typeof store.create !== 'function') continue
            const inst = store.create()
            const actions = inst && inst.actions
            if (actions && typeof actions.openSection === 'function') {
              actions.openSection(SETTINGS_SECTION_ID)
              return
            }
            if (actions && typeof actions.open === 'function') {
              actions.open()
              return
            }
          }
          console.error('[dsh-connect-lingxi] 找不到 settings store，无法跳转设置')
        } catch (e) {
          console.error('[dsh-connect-lingxi] openSettings failed:', e)
        }
      }

      function fmtTime(ms) {
        if (!ms) return '—'
        try {
          const d = new Date(ms)
          const p = (n) => String(n).padStart(2, '0')
          return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
        } catch {
          return '—'
        }
      }

      const expiringSoon =
        state.kind === 'ok' && typeof state.expiry === 'number' && state.expiry >= 0 && state.expiry <= 7
      const accountLabel =
        state.kind === 'ok' && (state.nickname || state.uid)
          ? state.nickname
            ? state.nickname + '（uid ' + state.uid + '）'
            : 'uid ' + state.uid
          : null

      let chipChildren
      if (state.kind === 'loading') {
        chipChildren = [h('span', { className: 'dsm-lx-chip-spin', key: 's' }), h('span', { key: 't' }, '智点')]
      } else if (state.kind === 'off') {
        chipChildren = [
          h('span', { key: 't' }, '智点'),
          h('span', { className: 'dsm-lx-chip-num', key: 'n' }, '—'),
        ]
      } else {
        chipChildren = [
          h('span', { key: 't' }, '智点'),
          h('span', { className: 'dsm-lx-chip-num', key: 'n' }, String(state.total)),
        ]
      }

      const chip = h(
        'span',
        {
          ref: anchorRef,
          className: 'dsm-lx-chip' + (expiringSoon ? ' warn' : '') + (state.kind === 'off' ? ' err' : ''),
          title:
            state.kind === 'ok'
              ? '灵犀智点 ' + state.total + '，点击查看详情'
              : state.kind === 'off'
                ? '智点余额读取失败（' + (state.reason || '未知') + '），点击查看'
                : '正在读取智点余额…',
          onClick: () => setOpen((v) => !v),
          style: { cursor: 'pointer' },
        },
        ...chipChildren,
      )

      if (!open) return chip

      const rows = []
      rows.push(
        h(
          'div',
          { className: 'dsm-lx-pop-row', key: 'acct' },
          h('span', { className: 'dsm-lx-pop-k' }, '账号'),
          h('span', { className: 'dsm-lx-pop-v' }, accountLabel ?? (state.kind === 'off' ? '未登录' : '读取中…')),
        ),
      )
      rows.push(
        h(
          'div',
          { className: 'dsm-lx-pop-row', key: 'bal' },
          h('span', { className: 'dsm-lx-pop-k' }, '积分'),
          h(
            'span',
            { className: 'dsm-lx-pop-v' },
            state.kind === 'ok'
              ? h(
                  'span',
                  null,
                  h('span', { className: 'dsm-lx-pop-bal' }, String(state.total)),
                  h('span', { className: 'dsm-lx-pop-unit' }, '智点'),
                )
              : '—',
          ),
        ),
      )
      if (state.kind === 'ok' && typeof state.expiry === 'number') {
        rows.push(
          h(
            'div',
            { className: 'dsm-lx-pop-row', key: 'exp' },
            h('span', { className: 'dsm-lx-pop-k' }, '最近过期'),
            h('span', { className: 'dsm-lx-pop-v' }, state.expiry <= 0 ? '今天' : state.expiry + ' 天后'),
          ),
        )
      }
      rows.push(
        h(
          'div',
          { className: 'dsm-lx-pop-row', key: 'at' },
          h('span', { className: 'dsm-lx-pop-k' }, '刷新于'),
          h('span', { className: 'dsm-lx-pop-v mono' }, fmtTime(state.at) + (busy ? ' · 刷新中…' : '')),
        ),
      )

      // ⚠️⚠️ 浮层必须用 createPortal 挂到 document.body（2026-11-24 本机实测修正）。
      //
      // 原因：`.dsm-lx-pop` 是 `position: fixed`，但只要**任一祖先**带
      // transform / filter / perspective / will-change，fixed 的包含块就从
      // 视口变成那个祖先。DSH 输入栏有展开/收起动画（用了 transform），
      // ⇒ place() 里用视口坐标算出的 left/bottom 被应用到了另一个坐标系
      // ⇒ 浮层整体偏移（实测偏右约 480px、跑到 chip 右上方）。
      //
      // portal 到 body 后，祖先链被切断，fixed 才真正相对视口，
      // place() 里 getBoundingClientRect()（也是视口坐标）与 style 才同源。
      //
      // ⚠️ 点外面关闭的 onDown 判断里有 `popRef.current.contains(ev.target)`：
      // 挂到 body 后浮层不再是 chip 的子节点，但 mousedown 监听挂在 document
      // 上且用 contains 判定，仍然正确。不要改成依赖 DOM 父子关系。
      return h(
        'span',
        null,
        chip,
        react_dom.createPortal(
          h(
            'div',
            {
              ref: popRef,
              className: 'dsm-lx-pop',
            style: { left: pos.left + 'px', bottom: pos.bottom + 'px' },
          },
          h('div', { className: 'dsm-lx-pop-title' }, '灵犀智点'),
          ...rows,
          state.kind === 'off' && state.reason
            ? h('div', { className: 'dsm-lx-pop-err' }, String(state.reason))
            : null,
          h('div', { className: 'dsm-lx-pop-sep' }),
          h(
            'div',
            { className: 'dsm-lx-pop-actions' },
            h(
              'button',
              { className: 'dsm-lx-btn', onClick: load, disabled: busy, key: 'r' },
              busy ? '刷新中…' : '刷新',
            ),
            h('button', { className: 'dsm-lx-btn primary', onClick: openSettings, key: 'o' }, '详细设置'),
          ),
          ),
          document.body,
        ),
      )
    }

    exports.apply = function apply(ctx) {
      const disposers = []
      ctxRef = ctx
      try {
        const registerSection = () => {
          try {
            return ctx.slots.inject('settings.section', () => {
              const d = []
              d.push(
                ctx.slots.register(
                  {
                    name: 'settings.section',
                    id: SETTINGS_SECTION_ID,
                    order: 36,
                    label: () => '灵犀 (WPS)',
                  },
                  LingxiCard,
                ),
              )
              try {
                const iconInject = ctx.slots.inject('settings.section.icon', () => {
                  const iconDisposer = ctx.slots.register(
                    { name: 'settings.section.icon', id: SETTINGS_SECTION_ID },
                    LingxiIcon,
                  )
                  d.push(iconDisposer)
                })
                d.push(iconInject)
              } catch (e) {
                console.error('[dsh-connect-lingxi] section icon slot failed:', e)
              }
              return () => {
                for (const x of d) {
                  try {
                    x?.()
                  } catch {}
                }
              }
            })
          } catch (e) {
            console.error('[dsh-connect-lingxi] settings section registration failed:', e)
            return
          }
        }
        disposers.push(registerSection())

        /**
         * 输入框积分贴士。
         *
         * 单独 try/catch：宿主版本若没有这个 slot（老版本 DSH），失败不能
         * 连带把设置卡片一起拖掉 —— 那是两个互不相干的功能。
         */
        try {
          disposers.push(
            ctx.slots.inject('conversation.input.left', () =>
              ctx.slots.register(
                { name: 'conversation.input.left', id: 'lingxi-credits-chip', order: 10 },
                CreditsChip,
              ),
            ),
          )
        } catch (e) {
          console.error('[dsh-connect-lingxi] credits chip slot failed:', e)
        }

        /**
         * 侧边栏常驻入口。
         *
         * ## 两个 slot 各管一半
         *
         * | slot | 管什么 |
         * |---|---|
         * | `sidebar.panellist` | 侧边栏里那一行（图标 + 标签），决定「有没有入口」 |
         * | `main` | 点开之后中间栏显示的整页 |
         *
         * 两个都用同一个 `PANEL_ID` 作 key/id —— 宿主靠这个把「点了哪一行」
         * 和「显示哪一页」对上。key 不一致的话，点图标会打开空白页。
         *
         * ## 为什么不用开关
         *
         * trae / workbuddy 做成 opt-in，是因为它们会在侧边栏占一个**全局座位**
         * （所有插件共享那一列），默认塞进去有强加感。
         *
         * 这个插件的情况不同：侧边栏是用户主动想固定的，而且灵犀的核心信息
         * （智点余额、登录状态）值得一眼看到。所以常驻。
         *
         * ## 为什么分成两个 try
         *
         * 两个独立注册的失败互不牵连，排查时更容易定位到是入口还是页面。
         */
        /**
         * 侧边栏入口（**条件注册**）。
         *
         * ## 为什么要条件注册而不是组件返回 null
         *
         * 宿主的侧边栏是从 slot 的**入口元数据**生成导航行的：标签来自
         * `options.label`，图标来自 `renderSlot(...)`。所以组件返回 null
         * 不会隐藏这一行 —— 它会渲染成一个**空白但仍可点击**的按钮。
         *
         * 必须让 slot 根本不存在，行才会消失。
         *
         * ## 开关从哪读
         *
         * `apply()` 是同步的，读不了异步的 HTTP 路由。这里直接读设置文件
         * （和宿主无关，纯本地 fs），拿不到就当关闭。
         *
         * 读文件而不是查路由的原因：`apply()` 阶段还没有可用的 HTTP 上下文，
         * 而且这个值只在启动时用一次 —— 用户改完开关本来就要重启。
         *
         * ## 重启才生效
         *
         * 因为注册发生在 `apply()`。运行时增删 slot 需要 dispose 状态机
         * （trae 有，代价不小）。侧边栏是低频开关，不值得。
         */
        const PANEL_ID = 'dsh-plugin-lingxi'

        /**
         * ⚠️ 读开关是**异步**的（要走 HTTP），而 `apply()` 是同步的。
         *
         * 所以这里不能「先读再决定注册」—— 只能先注册，再根据异步结果
         * **撤销**。
         *
         * 更干净的做法是让 apply 返回一个 Promise，但 DSH 的插件协议里
         * `apply` 是同步的（返回 disposer 函数）。所以用「先注册、查到
         * 关闭就立即 dispose」这个顺序。
         *
         * 为什么不读本地文件：这是浏览器端代码，没有 `node:fs`。
         * `require` 是 factory 注入的模块加载器，只认已注册的前端模块。
         */
        /**
         * 侧边栏入口：**运行时可变注册**。
         *
         * ## 为什么不能只在 apply 时注册一次
         *
         * `apply()` 只在插件加载时跑一次。如果注册写死在这里，用户改开关
         * 就必须重启 DSH —— 而侧边栏是「想立刻看到效果」的东西，重启
         * 体验很差。
         *
         * ## 怎么做
         *
         * 三个部分：
         *
         * 1. `syncPanelRegistration()` —— 先 dispose 旧的，再按当前开关决定
         *    是否重新注册。**必须先 dispose 再 register**：slot 的 id/key 是
         *    唯一的，重复注册会抛错，而那个错会被吞成「一行都没有」。
         *
         * 2. `subscribeSidebarWanted()` —— 一个模块级的订阅点。设置卡片
         *    改完开关（且服务端确认写入成功）后调用它，这里收到通知就
         *    重新同步。
         *
         * 3. 启动时异步读一次设置作为初始状态。读失败按关闭处理 ——
         *    侧边栏是全局座位，读不到就不占。
         *
         * ## 关掉时如果正停在该页
         *
         * 宿主会自动把 `activePanelId` 清掉（因为 `main` 的 key 不存在了），
         * 中间栏自己回到对话。这里额外主动调一次 `selectPanel(null)`，
         * 避免宿主版本差异导致停在空白页。
         */
        let sidebarDisposers = []

        /** 当前是否应该显示（由订阅和初始读取共同维护） */
        let sidebarWanted = false

        /** 订阅者：卡片改完开关后通知这里 */
        const sidebarListeners = new Set()
        const subscribeSidebarWanted = (fn) => {
          sidebarListeners.add(fn)
          return () => sidebarListeners.delete(fn)
        }
        const setSidebarWanted = (next) => {
          if (sidebarWanted === next) return
          sidebarWanted = next
          for (const fn of [...sidebarListeners]) {
            try {
              fn()
            } catch {}
          }
        }

        const registerSidebar = () => {
          const d = []

          try {
            d.push(
              ctx.slots.inject('sidebar.panellist', () =>
                ctx.slots.register(
                  {
                    name: 'sidebar.panellist',
                    id: PANEL_ID,
                    order: 20,
                    label: () => '灵犀 (WPS)',
                  },
                  LingxiIcon,
                ),
              ),
            )
          } catch (e) {
            console.error('[dsh-connect-lingxi] sidebar panellist slot failed:', e)
          }

          try {
            /**
             * `main` 的 inject 回调里给出页面需要的依赖。
             *
             * 传 `softGet` 而不是直接把 `layout` 塞进去：layout 服务可能不存在，
             * 组件要判断「有没有」才能决定显不显示返回按钮。
             */
            const softGet = (name) => {
              try {
                return ctx.get?.(name)
              } catch {
                return undefined
              }
            }
            d.push(
              ctx.slots.inject('main', () =>
                ctx.slots.register(
                  {
                    name: 'main',
                    key: PANEL_ID,
                    inject: () => ({ softGet }),
                  },
                  LingxiSidebarPage,
                ),
              ),
            )
          } catch (e) {
            console.error('[dsh-connect-lingxi] sidebar main page slot failed:', e)
          }

          return d
        }

        /** 让注册状态和 `sidebarWanted` 对齐 */
        const syncPanelRegistration = () => {
          // 关掉时如果正停在这一页，先退回对话
          if (sidebarDisposers.length > 0 && !sidebarWanted) {
            try {
              const layout = ctx.get?.('layout')
              if (layout?.selectPanel) {
                const active = layout.panelInfo?.getSnapshot?.()?.activePanelId
                if (active === PANEL_ID) layout.selectPanel(null)
              }
            } catch {}
          }

          // 先拆后建：id/key 唯一，重复注册会抛错
          for (const d of sidebarDisposers) {
            try {
              d?.()
            } catch {}
          }
          sidebarDisposers = []

          if (!sidebarWanted) return
          sidebarDisposers = registerSidebar()
        }

        // 订阅：卡片改完开关 → 重新同步
        ctx.effect(() => subscribeSidebarWanted(syncPanelRegistration), 'dsh-connect-lingxi: sidebar toggle')

        // 初始同步（此时 wanted=false，所以是空操作，真正的注册在下面异步读取后）
        syncPanelRegistration()

        // 启动时读一次设置作为初始状态
        void (async () => {
          try {
            const r = await fetch(`${API_BASE}/sidebar`, { headers: { Accept: 'application/json' } })
            const j = await r.json().catch(() => null)
            setSidebarWanted(j?.sidebarPanel === true)
          } catch {
            // 读不到 → 保持关闭（不占用户侧边栏）
          }
        })()

        // 卸载时清理
        disposers.push(() => {
          for (const d of sidebarDisposers) {
            try {
              d?.()
            } catch {}
          }
          sidebarDisposers = []
        })

        /**
         * 把 `setSidebarWanted` 暴露给设置卡片。
         *
         * 卡片是模块内的另一个函数，拿不到 apply 的闭包，所以挂到模块级变量上。
         */
        sidebarToggleRef = setSidebarWanted
      } catch (e) {
        console.error('[dsh-connect-lingxi] client apply failed:', e)
      }

      return () => {
        for (const d of disposers) {
          try {
            d?.()
          } catch {}
        }
      }
    }

    return module.exports
  },
})
