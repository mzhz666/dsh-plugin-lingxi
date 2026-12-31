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

    /**
     * 侧边栏开关的「设为某状态」函数。
     *
     * 由 apply() 写入（setSidebarWanted），设置卡片调用它来即时增删
     * 侧边栏入口 —— 不用重启 DSH。
     *
     * 为什么是模块级变量：卡片是模块内的函数，拿不到 apply 的闭包。
     * 和 ctxRef 同一个理由。
     */
    let sidebarToggleRef = null

    /**
     * 智点贴士模式的广播函数。
     *
     * 设置卡片改完模式后调用它，所有已挂载的贴士实例重新读一次设置 ——
     * 不用重启也不用刷新页面，贴士立刻按新规则显隐。
     */
    let chipModeRef = null

    /** 贴士实例订阅模式变化的监听器集合 */
    const chipModeListeners = new Set()

    /**
     * 分区标签页（2026-12-29）：想把设置页直接切到某个 tab 的地方（如贴士弹层的
     * 「详细设置」）调用 requestSettingsTab(id)，LingxiCard 挂载时/已挂载时都能收到。
     * 记住「最后一次请求的 tab」，卡片挂载时若尚未消费则直接采用。
     */
    let settingsTabRef = null
    let pendingSettingsTab = null
    const requestSettingsTab = (id) => {
      // 卡片已挂载：直接切（并消费掉 pending，避免下次重新挂载时又抢回这个 tab）
      // 卡片没挂载：留给它挂载时的初始 tab
      if (settingsTabRef) {
        pendingSettingsTab = null
        try {
          settingsTabRef(id)
        } catch {}
      } else {
        pendingSettingsTab = id
      }
    }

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
.dsm-lx-tabs{display:flex;gap:2px;flex-wrap:wrap;margin:8px 0 12px;
  border-bottom:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-tab{appearance:none;background:transparent;border:0;cursor:pointer;
  padding:6px 10px;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-secondary);
  border-bottom:2px solid transparent;margin-bottom:-1px;border-radius:6px 6px 0 0;
  font-family:inherit}
.dsm-lx-tab:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.dsm-lx-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary);font-weight:600;
  border-bottom-color:var(--dsw-alias-brand-primary)}
.dsm-lx-tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.dsm-lx-tab-badge{display:inline-block;margin-left:4px;padding:0 5px;border-radius:8px;
  font-size:10px;font-weight:600;line-height:16px;vertical-align:1px;
  background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-inverse, #fff)}
.dsm-lx-tabpane{outline:none}
.dsm-lx-section-title{margin:2px 0 2px;font-size:12px;font-weight:600;
  color:var(--dsw-alias-label-secondary)}
.dsm-lx-section-title{margin-top:4px}
.dsm-lx-ch{margin-top:6px}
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
/* ── 测速 ──
 *
 * 放在模型行右侧、勾选框之外。整块 stopPropagation，因为这一行是 <label>，
 * 点按钮不该顺带切换勾选状态。
 *
 * 速度用等宽字体：数字对齐才好横向比较，比例字体里 142 和 87 宽度差很多，
 * 扫一眼看不出谁快。
 */
.dsm-lx-tps{flex:none;display:flex;align-items:center;gap:4px;margin-left:4px}
.dsm-lx-tps-btn{appearance:none;font-size:10px;line-height:1.5;padding:1px 6px;
  border-radius:4px;cursor:pointer;font-family:inherit;
  border:1px solid var(--dsw-alias-border-l2);
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.dsm-lx-tps-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);
  color:var(--dsw-alias-label-primary)}
.dsm-lx-tps-btn:disabled{opacity:.5;cursor:default}
.dsm-lx-tps-val{font-size:10px;font-family:var(--ds-font-family-code,ui-monospace,monospace);
  color:var(--dsw-alias-state-success-primary);white-space:normal;line-height:1.5;text-align:right}
.dsm-lx-tps-val.err{color:var(--dsw-alias-state-error-primary)}
.dsm-lx-tps-val.warn{color:var(--dsw-alias-state-warn-primary)}
.dsm-lx-tps-note{margin-top:6px;font-size:11px;line-height:1.6;opacity:.9}

.dsm-lx-tag.free{color:var(--dsw-alias-state-success-primary)}
.dsm-lx-tag.warn{color:var(--dsw-alias-state-warn-primary)}
/* 通道标识：HTTP 接口（只读体检 / 订阅与成长计划 / 设置页数据）与 RPC 探测结果上显示的「HTTP / RPC」小标签 */
.dsm-lx-tag.http{color:var(--dsw-alias-label-secondary)}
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
/* 专家对话块紧跟在签到块下面，属于同一张「自动任务」卡片：去掉上方分割线，只留一点间距 */
.dsm-lx-expert{margin-top:12px;padding-top:0;border-top:none}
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
/* 排程行（2026-12-24）：签到时间 · 对话时间 · 随机浮动 并排一行 */
.dsm-lx-sched{display:flex;align-items:center;flex-wrap:wrap;gap:6px 12px;margin-top:8px;
  font-size:12px;color:var(--dsw-alias-label-secondary)}
.dsm-lx-sched-item{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
.dsm-lx-sched-label{color:var(--dsw-alias-label-tertiary);font-size:12px}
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

/* ── 灵犀 2.0 成长计划（每日登录奖励 / 连续活跃 / 每日任务）── */
.dsm-lx-grow{margin-top:12px;padding-top:12px;
  border-top:1px solid var(--dsw-alias-border-l1)}
.dsm-lx-grow-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.dsm-lx-grow-title{font-size:12px;font-weight:600;
  color:var(--dsw-alias-label-primary)}
.dsm-lx-grow-tier{font-size:11px;padding:0 6px;border-radius:4px;
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary)}
.dsm-lx-grow-exp{margin-left:auto;font-size:11px;
  color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dsm-lx-grow-rule{margin-top:5px;font-size:11px;line-height:1.5;
  color:var(--dsw-alias-label-tertiary)}
.dsm-lx-grow-note{margin-top:4px;font-size:11px;line-height:1.5;
  color:var(--dsw-alias-label-tertiary);opacity:.85}
.dsm-lx-milestones{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}
.dsm-lx-milestone{flex:1 1 0;min-width:60px;border-radius:7px;padding:6px 4px;
  text-align:center;font-size:11px;line-height:1.45;
  border:1px solid var(--dsw-alias-border-l1);
  background:var(--dsw-alias-bg-layer-2);
  color:var(--dsw-alias-label-tertiary)}
.dsm-lx-milestone .dsm-lx-ms-day{display:block;font-weight:600;
  color:var(--dsw-alias-label-secondary)}
.dsm-lx-milestone .dsm-lx-ms-rw{display:block;
  font-variant-numeric:tabular-nums}
.dsm-lx-milestone .dsm-lx-ms-st{display:block;font-size:10px}
.dsm-lx-milestone .dsm-lx-ms-sub{display:block;font-size:10px;line-height:1.35;opacity:.9}
.dsm-lx-milestone .dsm-lx-ms-sub.bonus{color:var(--dsw-alias-state-success-primary)}
.dsm-lx-milestone .dsm-lx-ms-claim{display:block;width:100%;margin-top:2px;padding:1px 0;
  font-size:10px;line-height:1.6;border-radius:4px}
.dsm-lx-milestone.claimed{border-color:var(--dsw-alias-state-success-primary)}
.dsm-lx-milestone.claimed .dsm-lx-ms-st{color:var(--dsw-alias-state-success-primary)}
.dsm-lx-milestone.claimable{border-color:var(--dsw-alias-brand-primary);
  color:var(--dsw-alias-label-primary)}
.dsm-lx-milestone.claimable .dsm-lx-ms-st{color:var(--dsw-alias-brand-primary)}
.dsm-lx-milestone.current{box-shadow:0 0 0 1px var(--dsw-alias-brand-primary) inset}
.dsm-lx-task-desc{font-weight:400;color:var(--dsw-alias-label-tertiary);
  font-size:11px}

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
.dsm-lx-turn-credits{white-space:nowrap;font-size:12px;
  color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;
  cursor:default}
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
     * 输入框智点贴士的显示模式。
     *
     * 三选一：
     * - 关闭
     * - 始终显示
     * - 只在选中灵犀模型时显示（默认）
     *
     * ## 为什么默认「仅灵犀」
     *
     * 贴士显示的是**灵犀智点余额**。用别的 provider 时那个数字毫无意义，
     * 反而占位置、制造噪音。只有选中灵犀模型时它才是「这次对话要花多少」
     * 的参考。
     *
     * ## 改完即时生效
     *
     * 不需要重启：贴士的显隐是组件内运行时判断（读设置 + 读当前模型），
     * 不涉及 slot 注册。所以这里改完直接调 setChipModeRef 通知所有已挂载的
     * 贴士实例重新判断。
     */
    function ChipModePanel({ onNotice }) {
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
          const r = await api('/credits-chip')
          if (!alive.current) return
          if (r.ok) setState({ kind: 'ready', mode: r.creditsChipMode })
          else setState({ kind: 'error', error: r.error ?? '读取失败' })
        } catch (e) {
          if (alive.current) setState({ kind: 'error', error: String(e.message ?? e) })
        }
      }, [])

      react.useEffect(() => {
        load()
      }, [load])

      const choose = async (mode) => {
        if (busy || state.kind !== 'ready' || state.mode === mode) return
        setBusy(true)
        try {
          const r = await api('/credits-chip', 'POST', { creditsChipMode: mode })
          if (r.ok) {
            setState({ kind: 'ready', mode })
            /**
             * 通知所有已挂载的贴士实例重新读模式。
             *
             * 贴士是自己 fetch /credits-chip 的，所以这里不能只改本地 state ——
             * 得让它们也重新拉一次。chipModeRef 是 apply() 挂上来的广播函数。
             */
            try {
              chipModeRef?.(mode)
            } catch (e) {
              console.error('[dsh-connect-lingxi] 同步贴士模式失败:', e)
            }
            onNotice?.({ kind: 'ok', text: '智点贴士显示方式已更新' })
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
        return h('div', { className: 'dsm-lx-panel' }, h('div', { className: 'dsm-lx-hint' }, '正在读取…'))
      }
      if (state.kind === 'error') {
        return h(
          'div',
          { className: 'dsm-lx-panel' },
          h('div', { className: 'dsm-lx-panel-title' }, '智点贴士'),
          h('div', { className: 'dsm-lx-msg err' }, state.error),
          h('button', { className: 'dsm-lx-btn', onClick: load, style: { marginTop: '8px' } }, '重试'),
        )
      }

      const OPTIONS = [
        { value: 'off', label: '关闭', desc: '不在输入框显示智点' },
        { value: 'always', label: '始终显示', desc: '不管用哪个模型都显示' },
        { value: 'lingxiOnly', label: '只在灵犀模型时显示', desc: '选其他 provider 时自动隐藏（推荐）' },
      ]

      return h(
        'div',
        { className: 'dsm-lx-panel' },
        h('div', { className: 'dsm-lx-panel-title' }, '智点贴士'),
        h(
          'div',
          { className: 'dsm-lx-hint', style: { marginTop: '4px', marginBottom: '2px' } },
          '输入框里那个「智点 xxx」的显示方式。',
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '10px' } },
          ...OPTIONS.map((opt, i) =>
            h(
              'label',
              {
                key: opt.value,
                style: {
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '8px',
                  cursor: busy ? 'default' : 'pointer',
                  fontSize: '13px',
                  lineHeight: '1.5',
                },
              },
              h('input', {
                type: 'radio',
                name: 'lingxi-chip-mode',
                checked: state.mode === opt.value,
                disabled: busy,
                onChange: () => choose(opt.value),
                style: { marginTop: '3px', cursor: busy ? 'default' : 'pointer' },
              }),
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
                h('span', null, opt.label),
                h('span', { style: { fontSize: '11px', opacity: 0.7 } }, opt.desc),
              ),
            ),
          ),
        ),
        h(
          'div',
          { className: 'dsm-lx-hint', style: { marginTop: '8px', opacity: 0.75 } },
          '修改后立即生效。',
        ),
      )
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
     * 多账号管理面板。
     *
     * ## 能力
     *
     * - 列出所有已保存的账号（当前账号打勾）
     * - 切换 / 改名 / 移除 / 逐个验证
     * - 「添加账号」走扫码登录（复用现有的 doLogin 路径）
     *
     * ## 为什么切换不需要重启
     *
     * 切换只改凭据文件里的 `activeId`，`currentCredential()` 会发现
     * `accountId` 变了并重读。所以这里切完立刻刷新状态即可，不用重启 DSH。
     *
     * ## 为什么移除要二次确认
     *
     * 凭据删了就找不回来（除非重新登录）。用 `window.confirm` 而不是自绘
     * 弹窗 —— 这是低频且危险的操作，原生确认框最不容易误点。
     */
    function AccountsPanel({ signedIn, onNotice, onChanged, onLogin, onImportRequest, rpcEnabled }) {
      const CHAT_PROBE_VIA_STORAGE_KEY = 'dsm-lx.chat-probe-via'
      /**
       * 用户手动选择的对话探测通道：'http' | 'rpc' | null。
       * null = 还没手动选过 → 沿用原有自动口径（RPC 启用时 RPC，否则 HTTP）。
       * 存在 localStorage 里，跨设置页重开 / DSH 重启保留；读写异常（隐私模式等）静默退回 auto。
       */
      const [probeViaPref, setProbeViaPref] = react.useState(() => {
        try {
          const v = window?.localStorage?.getItem(CHAT_PROBE_VIA_STORAGE_KEY)
          return v === 'http' || v === 'rpc' ? v : null
        } catch {
          return null
        }
      })
      const [state, setState] = react.useState({ kind: 'loading' })
      const [busy, setBusy] = react.useState(null) // 'select:111' | 'remove:111' | ...
      /**
       * 正在编辑备注的账号 id；null = 没有在编辑。
       *
       * 用内联编辑而不是 window.prompt —— Electron 不支持 prompt，
       * 调用会抛错并被吞掉，表现成「点按钮没反应」。
       */
      const [editingId, setEditingId] = react.useState(null)
      /** 编辑中的备注草稿 */
      const [draftNote, setDraftNote] = react.useState('')
      /**
       * 「添加账号」的方式选择面板是否展开。
       *
       * 两种方式：
       * - 扫码登录：走 /login，和第一次登录完全一样（会**追加**账号）
       * - 导入凭据：把别的设备导出的 JSON 贴进来
       *
       * 做成一个展开区而不是弹窗：Electron 里原生对话框不可靠，
       * 而且展开区能让用户在选之前看清两种方式的区别。
       */
      const [addOpen, setAddOpen] = react.useState(false)
      /**
       * 账号连通性体检结果（2026-12-31）：{ [accountId]: { status: 'running' } | { status: 'done', ...result } | { status: 'error', error } }。
       * 只读体检（余额接口 + 成长计划接口两个 GET），不领奖、不消耗智点、不改凭据。
       */
      const [probeMap, setProbeMap] = react.useState({})
      /** 正在手动「全部体检」：一轮串行跑完后才解除 */
      const [probingAll, setProbingAll] = react.useState(false)
      /**
       * 第 2 层「对话探测」结果（2026-12-31，可选、会真实扣约 1 智点）：
       * { [accountId]: { status: 'running' } | { status: 'done', ...result } | { status: 'error', error } }。
       * 只有用户点「对话探测」并在确认框里点确定才会发起；不做自动/定时/批量。
       */
      const [chatProbeMap, setChatProbeMap] = react.useState({})
      const [chatProbing, setChatProbing] = react.useState(null) // 正在探测的 account id（同一时刻只允许一个）
      const CHAT_PROBE_MODEL = 'hy4-flash'
      const CHAT_PROBE_COST_HINT = '会真实扣约 1 智点（模型 hy4-flash，max_tokens 8）并临时新建一个会话（完成后自动尝试删除）'
      // RPC 分支提示（只在选 RPC 且 rpcEnabled === true 时才会用到）：探测接口不支持限制 max_tokens，如实写明
      const CHAT_PROBE_RPC_HINT = '会真实扣约 1 智点（经本机 RPC 通道，模型 hy4-flash，不支持限制 max_tokens）并临时新建一个 RPC 会话（完成后自动尝试删除并关闭临时探测进程）'
      /**
       * 当前对话探测走哪条通道（HTTP/RPC 选择器）：
       * - 用户手动选过 http / rpc → 按选择；
       * - 还没选过 → 保持原行为：RPC 启用时 RPC，否则 HTTP；
       * - RPC 未启用时选了 rpc（比如之前保存过偏好）→ 本次实际回落到 HTTP，选择器里 RPC 按钮禁用并说明原因。
       */
      const rpcAllowed = rpcEnabled === true
      const chatProbeVia = probeViaPref === 'http'
        ? 'http'
        : probeViaPref === 'rpc'
          ? rpcAllowed ? 'rpc' : 'http'
          : rpcAllowed ? 'rpc' : 'http'
      const chatProbeViaFromPref = probeViaPref === 'http' || (probeViaPref === 'rpc' && rpcAllowed)
      const chooseChatProbeVia = (via) => {
        if (via !== 'http' && via !== 'rpc') return
        if (via === 'rpc' && !rpcAllowed) return
        if (chatProbing !== null) return
        setProbeViaPref(via)
        try {
          window?.localStorage?.setItem(CHAT_PROBE_VIA_STORAGE_KEY, via)
        } catch {
          /* 存不了偏好只在本次会话有效，不影响探测 */
        }
      }
      const probeViaBtnStyle = (active, disabled) => ({
        appearance: 'none',
        padding: '1px 9px',
        fontSize: '11px',
        lineHeight: 1.55,
        borderRadius: '5px',
        border: active ? '1px solid var(--dsw-alias-brand-primary)' : '1px solid var(--dsw-alias-border-l2)',
        background: active ? 'var(--dsw-alias-brand-primary)' : 'transparent',
        // 必须用主题的前景色变量：暗色主题下 --dsw-alias-brand-primary 是近白色，写死 #fff 会白底白字看不清
        color: active ? 'var(--dsw-alias-label-primary-foreground)' : 'var(--dsw-alias-label-secondary)',
        fontWeight: active ? 600 : 400,
        opacity: disabled ? 0.45 : 1,
        cursor: disabled ? 'not-allowed' : 'pointer',
        fontFamily: 'inherit',
      })
      const alive = react.useRef(true)

      react.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const load = react.useCallback(async () => {
        try {
          const r = await api('/accounts')
          if (!alive.current) return
          if (r.ok) setState({ kind: 'ready', accounts: r.accounts ?? [], activeId: r.activeId })
          else setState({ kind: 'error', error: r.error ?? '读取失败' })
        } catch (e) {
          if (alive.current) setState({ kind: 'error', error: String(e.message ?? e) })
        }
      }, [])

      react.useEffect(() => {
        load()
      }, [load, signedIn])

      const act = async (key, fn) => {
        if (busy) return
        setBusy(key)
        try {
          await fn()
        } finally {
          setBusy(null)
        }
      }

      const doSelect = (id) =>
        act(`select:${id}`, async () => {
          try {
            const r = await api('/accounts/select', 'POST', { id })
            if (r.ok) {
              onNotice?.({ kind: 'ok', text: '已切换账号，下次请求即生效' })
              await load()
              await onChanged?.()
            } else {
              onNotice?.({ kind: 'err', text: r.error ?? '切换失败' })
            }
          } catch (e) {
            onNotice?.({ kind: 'err', text: String(e.message ?? e) })
          }
        })

      /**
       * 开始编辑某个账号的备注。
       *
       * ## 为什么不用 window.prompt
       *
       * **Electron 不支持 `window.prompt`** —— 调用会抛
       * `prompt() is and will not be supported`，而这个错被 try/catch
       * 吞掉，表现就是「点备注按钮什么都不发生」。
       *
       * 3.9.x 时之所以没暴露，是因为那时只有单账号、也没人真去改名字。
       *
       * 改成内联编辑：点「备注」把这一行切成输入框 + 保存/取消，
       * 用 React 状态驱动，不依赖任何浏览器原生对话框。
       */
      const beginEditNote = (acc) => {
        setEditingId(acc.id)
        setDraftNote(acc.note || '')
      }

      const cancelEditNote = () => {
        setEditingId(null)
        setDraftNote('')
      }

      /**
       * 保存备注。
       *
       * 空字符串是合法的 —— 表示「清掉备注」，显示名会退回 WPS 昵称或 uid。
       * 这和「取消」不同：取消是什么都不改。
       */
      const saveNote = (acc) =>
        act(`rename:${acc.id}`, async () => {
          try {
            const r = await api('/accounts/rename', 'POST', {
              id: acc.id,
              note: draftNote,
              // 兼容 3.9.x 的旧字段名（服务端两个都认）
              nickname: draftNote,
            })
            if (r.ok) {
              onNotice?.({ kind: 'ok', text: draftNote.trim() ? '备注已保存' : '备注已清空' })
              cancelEditNote()
              await load()
            } else {
              onNotice?.({ kind: 'err', text: r.error ?? '保存失败' })
            }
          } catch (e) {
            onNotice?.({ kind: 'err', text: String(e.message ?? e) })
          }
        })

      /**
       * 一个账号的「显示名」。
       *
       * 三层优先：
       * 1. `note` —— 用户自己写的备注（最有用，比如「小号-测试用」）
       * 2. `nickname` —— 从 WPS 账号中心自动拿到的显示名
       * 3. `uid` —— 都没有时兜底
       *
       * 分开的原因是它们的**归属不同**：note 是用户资产，nickname 归上游。
       * 自动流程只碰 nickname，永远不会覆盖 note。
       */
      const labelOf = (acc) => acc.note || acc.nickname || acc.uid

      const doRemove = (acc) =>
        act(`remove:${acc.id}`, async () => {
          const label = labelOf(acc)
          if (!window.confirm(`移除账号「${label}」？\n\n凭据会被删除，需要重新登录才能找回。`)) return
          try {
            const r = await api('/accounts/remove', 'POST', { id: acc.id })
            if (r.ok) {
              onNotice?.({ kind: 'ok', text: `已移除，还剩 ${r.total} 个账号` })
              await load()
              await onChanged?.()
            } else {
              onNotice?.({ kind: 'err', text: r.error ?? '移除失败' })
            }
          } catch (e) {
            onNotice?.({ kind: 'err', text: String(e.message ?? e) })
          }
        })

      const doRefreshName = (acc) =>
        act(`refresh:${acc.id}`, async () => {
          try {
            const r = await api('/accounts/refresh-nickname', 'POST', { id: acc.id })
            if (r.ok) {
              if (r.updated) {
                onNotice?.({ kind: 'ok', text: `显示名已更新为「${r.nickname}」` })
                await load()
              } else {
                onNotice?.({ kind: 'info', text: r.message ?? '拿不到显示名，保持原样' })
              }
            } else {
              onNotice?.({ kind: 'err', text: r.error ?? '刷新失败' })
            }
          } catch (e) {
            onNotice?.({ kind: 'err', text: String(e.message ?? e) })
          }
        })

      const doVerify = (acc) =>
        act(`verify:${acc.id}`, async () => {
          try {
            const r = await api('/accounts/verify', 'POST', { id: acc.id })
            if (r.ok && r.valid) {
              onNotice?.({ kind: 'ok', text: `「${labelOf(acc)}」凭据有效${r.nickname && r.nickname !== acc.nickname ? `（显示名已更新为 ${r.nickname}）` : ''}` })
            } else {
              onNotice?.({ kind: 'err', text: `验证失败：${r?.error ?? '凭据已失效'}` })
            }
          } catch (e) {
            onNotice?.({ kind: 'err', text: String(e.message ?? e) })
          }
        })

      /** 体检一个账号：调 POST /accounts/probe { id }（只读，后端打 2 个 GET） */
      const runProbe = async (acc) => {
        const id = acc.id
        setProbeMap((m) => ({ ...m, [id]: { status: 'running' } }))
        try {
          const r = await api('/accounts/probe', 'POST', { id })
          if (!alive.current) return null
          if (r.ok && Array.isArray(r.results)) {
            const row = r.results.find((x) => x.id === id) ?? r.results[0]
            if (!row) {
              setProbeMap((m) => ({ ...m, [id]: { status: 'error', error: '后端没有返回体检结果' } }))
              return null
            }
            setProbeMap((m) => ({ ...m, [id]: { status: 'done', ...row } }))
            return row
          }
          const msg = r.error ?? '体检失败'
          setProbeMap((m) => ({ ...m, [id]: { status: 'error', error: msg } }))
          return null
        } catch (e) {
          if (alive.current) setProbeMap((m) => ({ ...m, [id]: { status: 'error', error: String(e.message ?? e) } }))
          return null
        }
      }

      const doProbe = async (acc) => {
        if (probingAll) return
        const row = await runProbe(acc)
        if (row) {
          onNotice?.({ kind: row.ok ? 'ok' : 'err', text: `${labelOf(acc)}：${row.summary}` })
        } else if (alive.current) {
          onNotice?.({ kind: 'err', text: `${labelOf(acc)}：体检请求失败` })
        }
      }

      /** 全部体检：前端串行逐个调，每个账号出结果就刷新那一行（有进度感）；失败不中断后面的账号 */
      const doProbeAll = async () => {
        if (probingAll) return
        const list = state.accounts ?? []
        if (list.length === 0) return
        setProbingAll(true)
        let okCount = 0
        let failCount = 0
        try {
          for (const acc of list) {
            if (!alive.current) return
            const row = await runProbe(acc)
            if (row?.ok) okCount += 1
            else failCount += 1
          }
        } finally {
          if (alive.current) {
            setProbingAll(false)
            onNotice?.({
              kind: failCount === 0 ? 'ok' : 'err',
              text: failCount === 0 ? `体检完成：${okCount} 个账号全部连通` : `体检完成：${okCount} 个正常，${failCount} 个异常（看账号行下方的结果）`,
            })
          }
        }
      }

      /** 第 2 层：对一个账号做真实对话探测（需用户确认；会扣费）。默认 HTTP；RPC 启用时走 RPC 分支 */
      const doChatProbe = async (acc) => {
        const id = acc.id
        if (chatProbing !== null) return
        const via = chatProbeVia
        let confirmed = false
        try {
          confirmed = window.confirm(
            via === 'rpc'
              ? `对「${labelOf(acc)}」通过本机 RPC 通道发一条真实的测试对话？\n\n${CHAT_PROBE_RPC_HINT}。\n\n只探测这一个账号，不会自动探测其它账号。`
              : `对「${labelOf(acc)}」发一条真实的测试对话？\n\n${CHAT_PROBE_COST_HINT}。\n\n只探测这一个账号，不会自动探测其它账号。`,
          )
        } catch {
          confirmed = false
        }
        if (!confirmed) return
        setChatProbing(id)
        setChatProbeMap((m) => ({ ...m, [id]: { status: 'running', via } }))
        try {
          const r = await api('/accounts/chat-probe', 'POST', { id, model: CHAT_PROBE_MODEL, via })
          if (!alive.current) return
          if (r.ok && Array.isArray(r.results)) {
            const row = r.results.find((x) => x.id === id) ?? r.results[0]
            if (!row) {
              setChatProbeMap((m) => ({ ...m, [id]: { status: 'error', error: '后端没有返回探测结果' } }))
              return
            }
            setChatProbeMap((m) => ({ ...m, [id]: { status: 'done', ...row } }))
            onNotice?.({ kind: row.ok ? 'ok' : 'err', text: `${labelOf(acc)}：${row.summary}` })
          } else {
            const msg = r.error ?? '对话探测失败'
            setChatProbeMap((m) => ({ ...m, [id]: { status: 'error', error: msg } }))
            onNotice?.({ kind: 'err', text: `${labelOf(acc)}：对话探测失败 — ${msg}` })
          }
        } catch (e) {
          if (alive.current) {
            const msg = String(e.message ?? e)
            setChatProbeMap((m) => ({ ...m, [id]: { status: 'error', error: msg } }))
            onNotice?.({ kind: 'err', text: `${labelOf(acc)}：对话探测失败 — ${msg}` })
          }
        } finally {
          if (alive.current) setChatProbing(null)
        }
      }

      if (state.kind === 'loading') {
        return h('div', { className: 'dsm-lx-panel' }, h('div', { className: 'dsm-lx-hint' }, '正在读取账号…'))
      }
      if (state.kind === 'error') {
        return h(
          'div',
          { className: 'dsm-lx-panel' },
          h('div', { className: 'dsm-lx-panel-title' }, '账号'),
          h('div', { className: 'dsm-lx-msg err' }, state.error),
          h('button', { className: 'dsm-lx-btn', onClick: load, style: { marginTop: '8px' } }, '重试'),
        )
      }

      const accounts = state.accounts ?? []

      return h(
        'div',
        { className: 'dsm-lx-panel' },
        /**
         * 标题行：标题 + 「+ 添加」按钮。
         *
         * 按钮放在标题右侧而不是底部 —— 用户想加账号时，视线就在「账号」
         * 这个标题上，按钮出现在那里最顺手。
         */
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
          h('div', { className: 'dsm-lx-panel-title' }, `账号${accounts.length > 1 ? `（${accounts.length}）` : ''}`),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 } },
            h(
              'button',
              {
                className: 'dsm-lx-btn',
                onClick: doProbeAll,
                disabled: busy !== null || probingAll || accounts.length === 0,
                title: '逐个账号只读体检：只查余额接口 + 成长计划接口，不领奖、不消耗智点（走 HTTP 接口，不经过模型通道 / RPC）',
                style: { fontSize: '12px', padding: '5px 10px' },
              },
              probingAll ? '体检中…' : '全部体检',
            ),
            h(
            'button',
            {
              /**
               * 加号按钮用品牌色主按钮样式，而不是和「验证 / 备注 / 移除」
               * 同级的 mini 次要按钮。
               *
               * 理由：「添加账号」是这块面板里唯一的**正向操作**，
               * 其他按钮都是对单个账号的管理动作。用同一种灰扑扑的小按钮
               * 会让它淹没在一堆字里 —— 用户找不到入口。
               *
               * 收起态用次要样式，因为那时候用户已经看到了内容是啥，
               * 不需要再被吸引一次。
               */
              className: addOpen ? 'dsm-lx-btn' : 'dsm-lx-btn primary',
              onClick: () => setAddOpen((v) => !v),
              disabled: busy !== null,
              title: addOpen ? '收起添加面板' : '添加另一个账号',
              style: {
                flex: '0 0 auto',
                // 未展开时稍微放大一点，让它在标题行里更醒目
                ...(addOpen ? {} : { fontSize: '12px', padding: '5px 14px', fontWeight: 600 }),
              },
            },
            addOpen ? '收起' : '+ 添加',
          ),
          ),
        ),

        /**
         * 「添加账号」的展开区 —— 两种方式并列。
         *
         * 扫码登录会**追加**账号（存储层按 uid 幂等，同号只更新 cookie）。
         * 导入是给「换设备」或「批量迁移」用的。
         */
        addOpen
          ? h(
              'div',
              {
                style: {
                  marginTop: '10px',
                  padding: '10px 12px',
                  borderRadius: '8px',
                  border: '1px solid var(--dsw-alias-border-l2)',
                  background: 'var(--dsw-alias-bg-layer-2)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                },
              },
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                // 方式 1：扫码登录
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'flex-start', gap: '8px' } },
                  h(
                    'div',
                    { style: { flex: '1 1 auto', minWidth: 0 } },
                    h('div', { style: { fontSize: '13px', fontWeight: 600 } }, '扫码登录另一个账号'),
                    h(
                      'div',
                      { style: { fontSize: '11px', opacity: 0.7, marginTop: '2px', lineHeight: 1.5 } },
                      '会打开浏览器让你扫码，登完自动加进来。同样的号重复登录只更新 cookie。',
                    ),
                  ),
                  h(
                    'button',
                    {
                      className: 'dsm-lx-btn primary',
                      style: { flex: '0 0 auto' },
                      onClick: async () => {
                        await onLogin?.()
                        // 登录成功后刷新列表并收起面板
                        await load()
                        setAddOpen(false)
                      },
                      disabled: busy !== null,
                    },
                    '去登录',
                  ),
                ),
                // 分隔
                h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l1)' } }),
                // 方式 2：导入凭据
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'flex-start', gap: '8px' } },
                  h(
                    'div',
                    { style: { flex: '1 1 auto', minWidth: 0 } },
                    h('div', { style: { fontSize: '13px', fontWeight: 600 } }, '导入凭据'),
                    h(
                      'div',
                      { style: { fontSize: '11px', opacity: 0.7, marginTop: '2px', lineHeight: 1.5 } },
                      '把别的设备「导出账号」得到的 JSON 贴进来，一次可以带多个号。',
                    ),
                  ),
                  h(
                    'button',
                    {
                      className: 'dsm-lx-btn',
                      style: { flex: '0 0 auto' },
                      onClick: () => {
                        setAddOpen(false)
                        onImportRequest?.()
                      },
                      disabled: busy !== null,
                    },
                    '去导入',
                  ),
                ),
              ),
            )
          : null,

        h(
          'div',
          { className: 'dsm-lx-hint', style: { marginTop: '4px', marginBottom: '2px' } },
          accounts.length > 1
            ? '切换后下一次请求即生效，不用重启。'
            : '只有一个账号时，也可以用「+ 添加」再挂一个小号。',
        ),
        h(
          'div',
          { className: 'dsm-lx-hint', style: { marginTop: '2px', marginBottom: '2px', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
          h('span', { className: 'dsm-lx-tag http', title: '只读体检与成长计划 / 订阅档位显示走 HTTP 接口，不受模型通道开关影响' }, 'HTTP'),
          h('span', null, '只读体检 / 成长计划显示走 HTTP 接口'),
          h('span', { style: { marginLeft: '4px' } }, '对话探测通道：'),
          h(
            'span',
            { role: 'group', 'aria-label': '对话探测通道', style: { display: 'inline-flex', alignItems: 'center', gap: '3px' } },
            h(
              'button',
              {
                type: 'button',
                'aria-pressed': chatProbeVia === 'http' ? 'true' : 'false',
                'data-lx-probe-via': 'http',
                disabled: chatProbing !== null,
                onClick: () => chooseChatProbeVia('http'),
                title: chatProbing !== null
                  ? '对话探测进行中，完成后再切换'
                  : `选 HTTP：用该账号 cookie 走云端 HTTP 探测链路（模型 hy4-flash，max_tokens 8）。${chatProbeViaFromPref && chatProbeVia === 'http' ? '已记住选择。' : ''}`,
                style: probeViaBtnStyle(chatProbeVia === 'http', chatProbing !== null),
              },
              'HTTP',
            ),
            h(
              'button',
              {
                type: 'button',
                'aria-pressed': chatProbeVia === 'rpc' ? 'true' : 'false',
                'data-lx-probe-via': 'rpc',
                disabled: chatProbing !== null || !rpcAllowed,
                onClick: () => chooseChatProbeVia('rpc'),
                title: !rpcAllowed
                  ? 'RPC 通道未启用：先在「通道与模型」打开「灵犀专家 RPC」，保存即生效'
                  : chatProbing !== null
                    ? '对话探测进行中，完成后再切换'
                    : `选 RPC：用该账号凭据起临时本机 app-server（lingxi.exe）探测（模型 hy4-flash）。${chatProbeViaFromPref && chatProbeVia === 'rpc' ? '已记住选择。' : ''}`,
                style: probeViaBtnStyle(chatProbeVia === 'rpc', chatProbing !== null || !rpcAllowed),
              },
              'RPC',
            ),
          ),
          h(
            'span',
            { style: { opacity: 0.7 } },
            `当前：${chatProbeVia === 'rpc' ? '本机 RPC' : 'HTTP'}${rpcAllowed ? '' : '（RPC 未启用）'}${probeViaPref === null ? ' · 默认' : ''}`,
          ),
        ),
        accounts.length === 0
          ? h('div', { className: 'dsm-lx-hint', style: { marginTop: '8px' } }, '还没有账号，点上面的「扫码登录」添加。')
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '10px' } },
              ...accounts.map((acc) => {
                const isActive = acc.id === state.activeId
                const label = labelOf(acc)
                const keyBase = acc.id
                const probe = probeMap[acc.id]
                const chatProbe = chatProbeMap[acc.id]
                const chatProbeChannel = chatProbe?.via === 'rpc' ? 'RPC' : 'HTTP'
                return h(
                  'div',
                  {
                    key: acc.id,
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      padding: '8px 10px',
                      borderRadius: '8px',
                      border: `1px solid var(--dsw-alias-border-l1)`,
                      background: isActive ? 'var(--dsw-alias-bg-layer-3)' : 'var(--dsw-alias-bg-layer-2)',
                      flexWrap: 'wrap',
                    },
                  },
                  // 单选圆点
                  h('input', {
                    type: 'radio',
                    name: 'lingxi-account',
                    checked: isActive,
                    disabled: busy !== null || isActive,
                    onChange: () => doSelect(acc.id),
                    title: isActive ? '当前账号' : '切换到该账号',
                    style: { cursor: isActive || busy ? 'default' : 'pointer' },
                  }),
                  // 名字 + uid —— 编辑备注时切成输入框
                  editingId === acc.id
                    ? h(
                        'div',
                        {
                          style: {
                            flex: '1 1 200px',
                            minWidth: 0,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '6px',
                          },
                        },
                        h('input', {
                          type: 'text',
                          className: 'dsm-lx-input',
                          value: draftNote,
                          placeholder: '比如：主号、小号-测试用（留空则显示 WPS 昵称或 uid）',
                          autoFocus: true,
                          onChange: (e) => setDraftNote(e.target.value),
                          onKeyDown: (e) => {
                            // 回车保存、Esc 取消 —— 和常见表单习惯一致
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              void saveNote(acc)
                            } else if (e.key === 'Escape') {
                              e.preventDefault()
                              cancelEditNote()
                            }
                          },
                          style: {
                            fontSize: '12px',
                            padding: '4px 8px',
                            borderRadius: '6px',
                            border: '1px solid var(--dsw-alias-border-l2)',
                            background: 'var(--dsw-alias-bg-layer-1)',
                            color: 'var(--dsw-alias-label-primary)',
                            width: '100%',
                            boxSizing: 'border-box',
                          },
                        }),
                        h(
                          'div',
                          { style: { display: 'flex', gap: '4px' } },
                          h(
                            'button',
                            {
                              className: 'dsm-lx-mini',
                              onClick: () => saveNote(acc),
                              disabled: busy !== null,
                            },
                            busy === `rename:${keyBase}` ? '…' : '保存',
                          ),
                          h(
                            'button',
                            {
                              className: 'dsm-lx-mini',
                              onClick: cancelEditNote,
                              disabled: busy !== null,
                            },
                            '取消',
                          ),
                          h(
                            'span',
                            { style: { fontSize: '11px', opacity: 0.6, alignSelf: 'center', marginLeft: '2px' } },
                            '回车保存 · Esc 取消',
                          ),
                        ),
                      )
                    : h(
                        'div',
                        { style: { flex: '1 1 120px', minWidth: 0 } },
                        h(
                          'div',
                          {
                            style: {
                              fontSize: '13px',
                              fontWeight: isActive ? 600 : 400,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            },
                          },
                          label,
                          isActive ? h('span', { style: { fontSize: '11px', opacity: 0.7, marginLeft: '6px' } }, '当前') : null,
                        ),
                        h(
                          'div',
                          { style: { fontSize: '11px', opacity: 0.65, marginTop: '1px' } },
                          // 有备注时把 WPS 昵称也带上，方便对账；没备注则只显示 uid
                          `${acc.note && acc.nickname ? `${acc.nickname} · ` : ''}uid ${acc.uid}${acc.source === 'import' ? ' · 导入' : ''}`,
                        ),
                      ),
                  // 操作按钮
                  h(
                    'div',
                    { style: { display: 'flex', gap: '4px', flexShrink: 0, flexWrap: 'wrap', justifyContent: 'flex-end' } },
                    h(
                      'button',
                      {
                        className: 'dsm-lx-mini',
                        onClick: () => doProbe(acc),
                        disabled: busy !== null || probingAll || probe?.status === 'running',
                        title: '只读体检：GET 余额接口 + 成长计划接口，看凭据/网络/上游是否正常。不领奖、不消耗智点（走 HTTP 接口，不经过模型通道 / RPC）',
                      },
                      probe?.status === 'running' ? '体检中…' : '体检',
                    ),
                    h(
                      'button',
                      {
                        className: 'dsm-lx-mini',
                        onClick: () => doChatProbe(acc),
                        disabled: busy !== null || chatProbing !== null || probingAll,
                        title: `第 2 层：发一条真实测试对话确认推理链路真的通。当前走${chatProbeVia === 'rpc' ? '本机 RPC 通道（rpcEnabled=true）' : '默认 HTTP 通道（RPC 未启用）'}：${chatProbeVia === 'rpc' ? CHAT_PROBE_RPC_HINT : CHAT_PROBE_COST_HINT}，需确认`,
                        style: { color: 'var(--dsw-alias-state-warn-primary)' },
                      },
                      chatProbe?.status === 'running' ? '探测中…' : '对话探测',
                    ),
                    h(
                      'button',
                      {
                        className: 'dsm-lx-mini',
                        onClick: () => doVerify(acc),
                        disabled: busy !== null,
                        title: '拿这个账号的 cookie 打一次上游，确认还有效',
                      },
                      busy === `verify:${keyBase}` ? '…' : '验证',
                    ),
                    h(
                      'button',
                      {
                        className: 'dsm-lx-mini',
                        onClick: () => doRefreshName(acc),
                        disabled: busy !== null,
                        title: '从 WPS 账号中心重新拉取显示名',
                      },
                      busy === `refresh:${keyBase}` ? '…' : '刷新名',
                    ),
                    h(
                      'button',
                      {
                        className: 'dsm-lx-mini',
                        onClick: () => beginEditNote(acc),
                        disabled: busy !== null,
                        title: '自己写一个备注，用来区分这个号是干什么的',
                      },
                      '备注',
                    ),
                    h(
                      'button',
                      {
                        className: 'dsm-lx-mini',
                        onClick: () => doRemove(acc),
                        disabled: busy !== null,
                        style: { color: 'var(--dsw-alias-state-error-primary)' },
                      },
                      busy === `remove:${keyBase}` ? '…' : '移除',
                    ),
                  ),
                  // 体检结果（2026-12-31）：放在这一行下方、整行宽；只读体检，不花智点
                  probe
                    ? h(
                        'div',
                        {
                          key: `probe-${acc.id}`,
                          style: {
                            flex: '1 1 100%',
                            marginTop: '2px',
                            paddingTop: '6px',
                            borderTop: '1px dashed var(--dsw-alias-border-l1)',
                            fontSize: '11px',
                            lineHeight: 1.55,
                            color: 'var(--dsw-alias-label-secondary)',
                          },
                        },
                        probe.status === 'running'
                          ? h('span', { style: { opacity: 0.8 } }, '体检中…（只读 GET：余额接口 + 成长计划接口 · 走 HTTP 接口）')
                          : probe.status === 'error'
                            ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, `体检请求失败：${probe.error || '未知错误'}`)
                            : h(
                                'div',
                                { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                                h(
                                  'div',
                                  {
                                    style: {
                                      fontWeight: 600,
                                      color: probe.ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)',
                                    },
                                  },
                                  probe.ok ? '✓ 连通' : '✗ 异常',
                                  h(
                                    'span',
                                    {
                                      className: 'dsm-lx-tag http',
                                      style: { fontWeight: 400, marginLeft: '6px', verticalAlign: 'middle' },
                                      title: '只读体检走 HTTP 接口（GET 余额 + 成长计划），不经过模型通道 / RPC，也不受通道开关影响',
                                    },
                                    'HTTP 接口',
                                  ),
                                  h('span', { style: { fontWeight: 400, marginLeft: '6px', color: 'var(--dsw-alias-label-secondary)' } }, probe.summary || ''),
                                ),
                                ...(Array.isArray(probe.checks) ? probe.checks : []).map((ck) =>
                                  h(
                                    'div',
                                    { key: ck.id, style: { display: 'flex', gap: '4px', flexWrap: 'wrap', alignItems: 'baseline' } },
                                    h(
                                      'span',
                                      { style: { color: ck.ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)' } },
                                      `${ck.ok ? '✓' : '✗'} ${ck.label}`,
                                    ),
                                    h('span', { style: { opacity: 0.7 } }, `${ck.ms} ms`),
                                    ck.ok ? null : h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, `· ${ck.message}`),
                                  ),
                                ),
                                h(
                                  'div',
                                  { style: { opacity: 0.65 } },
                                  `只读体检，不消耗智点 · 走 HTTP 接口${probe.checkedAt ? ` · 检查于 ${formatTime(probe.checkedAt)}` : ''}`,
                                ),
                              ),
                      )
                    : null,
                  // 第 2 层「对话探测」结果（会扣费）：只在该账号做过探测后显示
                  chatProbe
                    ? h(
                        'div',
                        {
                          key: `chat-probe-${acc.id}`,
                          style: {
                            flex: '1 1 100%',
                            marginTop: '2px',
                            paddingTop: '6px',
                            borderTop: '1px dashed var(--dsw-alias-border-l1)',
                            fontSize: '11px',
                            lineHeight: 1.55,
                            color: 'var(--dsw-alias-label-secondary)',
                          },
                        },
                        chatProbe.status === 'running'
                          ? h(
                              'span',
                              { style: { opacity: 0.8 } },
                              chatProbe.via === 'rpc'
                                ? `RPC 对话探测中…（本机 RPC 通道，真实对话：${CHAT_PROBE_MODEL}，会扣约 1 智点）`
                                : `对话探测中…（真实对话：${CHAT_PROBE_MODEL}，max_tokens 8，会扣约 1 智点）`,
                            )
                          : chatProbe.status === 'error'
                            ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, `对话探测请求失败：${chatProbe.error || '未知错误'}`)
                            : h(
                                'div',
                                { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                                h(
                                  'div',
                                  {
                                    style: {
                                      fontWeight: 600,
                                      color: chatProbe.ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)',
                                    },
                                  },
                                  chatProbe.ok ? '✓ 对话连通' : '✗ 对话不通',
                                  h(
                                    'span',
                                    {
                                      className: `dsm-lx-tag ${chatProbe.via === 'rpc' ? 'warn' : 'http'}`,
                                      style: { fontWeight: 400, marginLeft: '6px', verticalAlign: 'middle' },
                                      title: chatProbe.via === 'rpc' ? '本次对话探测走的是本机 RPC 通道（rpcEnabled=true）' : '本次对话探测走的是 HTTP 接口（默认通道）',
                                    },
                                    `通道 ${chatProbeChannel}`,
                                  ),
                                  h('span', { style: { fontWeight: 400, marginLeft: '6px', color: 'var(--dsw-alias-label-secondary)' } }, chatProbe.summary || ''),
                                ),
                                h(
                                  'div',
                                  { style: { opacity: 0.75 } },
                                  `通道 ${chatProbeChannel}${chatProbe.via === 'rpc' ? '（本机客户端）' : ''} · 模型 ${chatProbe.model || CHAT_PROBE_MODEL}${chatProbe.firstTokenMs != null ? ` · 首字 ${chatProbe.firstTokenMs} ms` : ''}${chatProbe.totalMs != null ? ` · 总耗时 ${chatProbe.totalMs} ms` : ''}${chatProbe.outputTokens != null ? ` · 输出 ${chatProbe.outputTokens} tokens` : ''}${chatProbe.finishReason ? ` · finish=${chatProbe.finishReason}` : ''}${chatProbe.creditConsumed != null ? ` · 扣 ${chatProbe.creditConsumed} 智点` : ''}`,
                                ),
                                h(
                                  'div',
                                  { style: { opacity: 0.6 } },
                                  `⚠ 真实调用，已按上游规则扣费（约 1 智点，以账单为准）${chatProbe.cleaned === true ? ' · 临时会话已清理' : chatProbe.cleaned === false ? (chatProbe.via === 'rpc' ? ' · 临时会话清理失败（临时探测进程已关闭）' : ' · 临时会话清理失败（可在灵犀客户端里手动删除）') : ''}${chatProbe.checkedAt ? ` · 探测于 ${formatTime(chatProbe.checkedAt)}` : ''}`,
                                ),
                              ),
                      )
                    : null,
                )
              }),
            ),
        h(
          'div',
          { className: 'dsm-lx-hint', style: { marginTop: '8px', opacity: 0.75 } },
          '同一个账号重复登录只会更新 cookie，不会多出一条。',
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
    function TransferPanel({ signedIn, onNotice, onSignedIn, importRequest }) {
      const [mode, setMode] = react.useState(null) // null | 'export' | 'import'
      const [text, setText] = react.useState('')
      const [preview, setPreview] = react.useState(null)
      const [busy, setBusy] = react.useState(false)

      /**
       * 响应「去导入」请求：直接切到导入模式。
       *
       * 用计数器作依赖 —— 每点一次「去导入」，importRequest 递增，
       * 这里就重新展开一次（即使已经处于导入模式，也会清空上次的输入，
       * 相当于「重新开始」）。
       */
      react.useEffect(() => {
        if (!importRequest) return
        setMode('import')
        setText('')
        setPreview(null)
      }, [importRequest])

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
        { className: 'dsm-lx-panel', id: 'dsm-lx-transfer-panel' },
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

    // ══════════════════════════════════════════════════════════
    // 消息提示：模块级存储
    // ══════════════════════════════════════════════════════════

    /**
     * 全局消息提示队列。
     *
     * ## 为什么提到模块级
     *
     * 消息要能在**任何页面**看到 —— 设置卡片、对话页、插件市场。
     * 而卡片只在设置页存在，所以状态不能放它里面。
     *
     * 现在：
     * - 状态存在这里（模块级）
     * - `shell.overlay` 挂 ToastHost → portal 到 body（唯一的渲染点）
     * - 设置卡片只是往 store 里 push，自己不渲染
     *
     * 只有一个渲染点，所以在设置页也不会看到重复的提示。
     *
     * ## 为什么不用 React Context
     *
     * Context 需要一棵共享的 provider 树，而 `shell.overlay` 和
     * `settings.section` 是两棵独立的 slot 渲染树，没有共同祖先。
     * 模块级单例是这种情况下最简单的做法。
     */
    /**
     * 全局浮层是否注册成功。
     *
     * 老版本 DSH 没有 `shell.overlay`，注册会失败。那种情况下要让设置卡片
     * 自己渲染一份 —— 否则用户完全看不到任何操作反馈。
     *
     * 用模块级布尔而不是 state：它只在 apply 阶段写一次、之后只读，
     * 不需要触发重渲染。
     */
    let globalToastsReady = false

    const toastStore = (() => {
      /** 当前队列 */
      let toasts = []
      /** 订阅者 */
      const listeners = new Set()
      /** 自增 id */
      let seq = 0
      /** id → 定时器句柄 */
      const timers = new Map()

      /** 通知所有订阅者 */
      const emit = () => {
        for (const fn of [...listeners]) {
          try {
            fn(toasts)
          } catch {}
        }
      }

      /**
       * ok / info 类自动消失的时长。
       *
       * 3 秒：够读完一句「已保存」，又不至于占着屏幕碍事。
       * err / warn 不自动消失 —— 错误往往需要用户看清再决定怎么办。
       */
      const AUTO_DISMISS_MS = 3000
      /** 同时最多显示几条，超出的从最旧的开始丢 */
      const MAX_TOASTS = 3

      /** 清掉一条（内部用） */
      const remove = (id) => {
        const t = timers.get(id)
        if (t) {
          clearTimeout(t)
          timers.delete(id)
        }
        toasts = toasts.filter((x) => x.id !== id)
        emit()
      }

      return {
        /** 当前快照 */
        get: () => toasts,
        /** 订阅变化，返回退订函数 */
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        /** 推一条 */
        push(n) {
          if (!n || typeof n.text !== 'string' || n.text === '') return
          const id = ++seq
          const kind = ['ok', 'err', 'info', 'warn'].includes(n.kind) ? n.kind : 'info'
          const next = [...toasts, { id, kind, text: n.text }]
          toasts = next.length > MAX_TOASTS ? next.slice(next.length - MAX_TOASTS) : next
          emit()

          if (kind === 'ok' || kind === 'info') {
            const timer = setTimeout(() => remove(id), AUTO_DISMISS_MS)
            timers.set(id, timer)
          }
        },
        /** 手动关掉一条 */
        dismiss(id) {
          remove(id)
        },
      }
    })()

    /**
     * 订阅 toast 队列的 hook。
     *
     * 用 `useSyncExternalStore` 而不是 `useState + useEffect`：
     * 前者是 React 官方为「外部 store」设计的，能保证并发渲染下读到
     * 一致快照，也不需要额外的首次同步逻辑。
     */
    function useToasts() {
      return react.useSyncExternalStore(toastStore.subscribe, toastStore.get, toastStore.get)
    }


    /**
     * 全局消息提示浮层（挂在 `shell.overlay`）。
     *
     * ## 为什么挂这里
     *
     * `shell.overlay` 是根级浮层（`scope: 'root'`），**不依赖任何页面**：
     * 设置页、对话页、插件市场都能看到。DSH 官方插件（如 agent-team 的
     * 禁用确认框）也用它。
     *
     * 之前 toast 渲染在设置卡片里，用户切到对话页就看不到操作结果了 ——
     * 而很多操作（比如自动签到、模型切换）本来就是后台跑的，更需要全局提示。
     *
     * ## 为什么组件自己订阅 store
     *
     * slot 组件的 props 由宿主注入，没法从`settings.section`那棵树里
     * 传状态过来。所以这里用 `useToasts()` 直接订阅模块级 store ——
     * 和设置卡片读到的是同一份队列。
     *
     * ## 定位
     *
     * 固定右上角，`pointer-events: none` 在容器上、子项上恢复 `auto`，
     * 这样浮层不挡住下面的按钮，但自己那条能点「×」。
     */
    /**
     * 卡片内的兜底提示（老版本 DSH 没有 shell.overlay 时用）。
     *
     * 和 GlobalToasts 的区别只有定位：这个是内联在卡片流里的，
     * 那个是 fixed 浮在右上角。
     */
    function CardToasts() {
      const toasts = useToasts()
      if (!toasts || toasts.length === 0) return null

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '10px' } },
        ...toasts.map((t) =>
          h(
            'div',
            {
              key: t.id,
              className: `dsm-lx-msg ${t.kind}`,
              style: { marginTop: 0, display: 'flex', alignItems: 'flex-start', gap: '8px' },
            },
            h('span', { style: { flex: '1 1 auto', minWidth: 0, wordBreak: 'break-word' } }, t.text),
            h(
              'button',
              {
                onClick: () => toastStore.dismiss(t.id),
                title: '关闭',
                style: {
                  appearance: 'none', border: 0, background: 'transparent',
                  color: 'inherit', cursor: 'pointer', fontSize: '14px',
                  lineHeight: 1, padding: '0 2px', opacity: 0.6,
                  flex: '0 0 auto', fontFamily: 'inherit',
                },
              },
              '×',
            ),
          ),
        ),
      )
    }

    /**
     * 全局消息提示浮层。
     *
     * ## 为什么用 createPortal 挂到 document.body
     *
     * 之前挂在 `shell.overlay` slot 上，实测**打开设置面板后就看不到了**。
     * 查 DSH 的 CSS 找到了原因：
     *
     * ```css
     * .overlayLayer { z-index: 20; position: absolute; inset: 0 }
     * .settingsOverlay { z-index: 1000; position: fixed; inset: 0 }   ← 设置面板
     * ```
     *
     * 设置面板的层级是 **1000**，而浮层所在那一层只有 **20** ——
     * 打开设置面板，提示就被那块遮罩盖在下面了。这也是为什么
     * 「从侧边栏进能看见、从设置/贴士进看不见」。
     *
     * 另外 `.frame { overflow: hidden }` 还会把超出部分裁掉。
     *
     * ## 解法
     *
     * 直接 portal 到 `document.body`：
     * - body 是根元素，不受任何祖先的 `z-index` / `overflow` / `transform` 影响
     * - `z-index` 用 `2147483647`（32 位 int 最大值），压过任何东西
     * - `position: fixed` 相对视口，不会被哪个祖先带偏
     *
     * 同样的手法在本文件的智点弹层里已经用过（那里的注释也记了
     * 「fixed 会被祖先 transform 带偏」这个坑），是踩过的路。
     *
     * ## 位置
     *
     * **屏幕正下方居中**（像手机 App 的 toast）：
     * - `bottom: 48px` 固定像素，不随窗口高度浮动 —— 「正下方」就该贴底
     * - `left: 50% + translateX(-50%)` 水平居中
     *
     * 不用 `vh`：窗口高 900 和 1440 时，`22vh` 分别是 198px 和 317px，
     * 视觉上差一倍，不像「固定在底部」。
     *
     * ## 为什么组件自己不创建容器
     *
     * 容器由 `ToastHost` 统一创建和销毁（挂在 body 上的单例），
     * 这个组件只负责往已知容器里 portal。这样反复挂载/卸载不会
     * 留下一堆重复 id 的 div。
     */
    function GlobalToasts({ host, panelRect }) {
      ensureStyle()
      const toasts = useToasts()

      if (!host || !toasts || toasts.length === 0) return null

      /**
       * 定位：始终 `position: fixed`（相对视口），但**坐标按面板矩形算**。
       *
       * ## 为什么不像上一版那样 portal 进面板内部
       *
       * 试过了，**会被裁掉**。面板是：
       *
       * ```css
       * .panel {
       *   display: grid;
       *   overflow: hidden;     ← 超出部分直接裁
       *   height: min(800px, ...);
       * }
       * ```
       *
       * 往里 append 一个绝对定位的节点，它仍然受 `overflow: hidden` 裁剪，
       * 而且面板高度有限，toast 贴底会有一半在裁剪区外 —— 表现就是
       * 「消息被覆盖/看不见」。
       *
       * ## 现在怎么做
       *
       * 容器留在 body 上（不受任何祖先影响），但**用面板的矩形算出坐标**：
       *
       * - 面板打开 → 水平对齐面板中心，垂直落在面板底部往上 24px
       * - 面板没开 → 屏幕正下方居中
       *
       * 视觉上提示就在面板范围内，用户感觉它「属于这个面板」。
       *
       * ## 为什么 left/bottom 用具体像素而不是 50%
       *
       * 因为面板不是居中的（有 sidebar 占位时可能偏），用 `50%` 会
       * 相对**视口**居中，而不是相对面板。必须按面板的中心算。
       */
      const inPanel = Boolean(panelRect && panelRect.width > 0)

      // 面板内：中心对齐面板；没面板：视口居中
      const centerX = inPanel ? panelRect.left + panelRect.width / 2 : null
      // 面板内：距面板底 24px；没面板：距视口底 48px
      const bottomPx = inPanel ? Math.max(16, window.innerHeight - panelRect.bottom + 24) : 48
      // 宽度不能超过面板
      const width = inPanel
        ? `${Math.max(280, Math.min(480, panelRect.width - 64))}px`
        : 'min(480px, calc(100vw - 48px))'

      return react_dom.createPortal(
        h(
          'div',
          {
            style: {
              position: 'fixed',
              ...(inPanel
                ? {
                    left: `${Math.round(centerX)}px`,
                    transform: 'translateX(-50%)',
                  }
                : {
                    left: '50%',
                    transform: 'translateX(-50%)',
                  }),
              bottom: `${Math.round(bottomPx)}px`,
              zIndex: 2147483647,
              display: 'flex',
              flexDirection: 'column-reverse',
              gap: '8px',
              width,
              // 整层不接收事件，避免挡住页面上的按钮
              pointerEvents: 'none',
              alignItems: 'stretch',
            },
          },
          ...toasts.map((t) =>
            h(
              'div',
              {
                key: t.id,
                className: `dsm-lx-msg ${t.kind}`,
                style: {
                  marginTop: 0,
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '8px',
                  // 单条恢复可点击 —— 关闭按钮要能按
                  pointerEvents: 'auto',
                  boxShadow: '0 6px 20px rgba(0,0,0,0.28)',
                  // 浮层背景要不透明，否则叠在内容上看不清
                  background: 'var(--dsw-alias-bg-layer-3)',
                  padding: '8px 12px',
                  borderRadius: '8px',
                  border: '1px solid var(--dsw-alias-border-l2)',
                  fontSize: '12px',
                  lineHeight: 1.5,
                },
              },
              h('span', { style: { flex: '1 1 auto', minWidth: 0, wordBreak: 'break-word' } }, t.text),
              h(
                'button',
                {
                  onClick: () => toastStore.dismiss(t.id),
                  title: '关闭',
                  'aria-label': '关闭提示',
                  style: {
                    appearance: 'none',
                    border: 0,
                    background: 'transparent',
                    color: 'inherit',
                    cursor: 'pointer',
                    fontSize: '15px',
                    lineHeight: 1,
                    padding: '0 2px',
                    opacity: 0.6,
                    flex: '0 0 auto',
                    fontFamily: 'inherit',
                  },
                },
                '×',
              ),
            ),
          ),
        ),
        host,
      )
    }

    /**
     * 找「设置面板」的**可视矩形**（不是 DOM 节点）。
     *
     * ## 为什么返回矩形而不是节点
     *
     * 最初想的是「把 toast portal 进面板内部」。**那条路走不通** ——
     * 实测 toast 被裁掉了。原因是面板本身的样式：
     *
     * ```css
     * .panel {
     *   display: grid;          ← 子节点会被当成 grid item 参与布局
     *   overflow: hidden;       ← 超出面板的部分直接裁掉
     *   grid-template: "title header" "nav options" / 188px 1fr;
     * }
     * ```
     *
     * append 一个 `position:absolute` 的节点进去，它虽然是脱离流的，
     * 但仍然受 `overflow: hidden` 裁剪；而且面板只有 800px 高，
     * toast 定位到底部会紧贴边沿，很容易被裁掉一半。
     *
     * ## 所以改成：留在 body 上，但按面板的位置摆
     *
     * toast 仍然 portal 到 `document.body`（不受任何祖先的 overflow /
     * grid / transform 影响），然后根据面板的 `getBoundingClientRect()`
     * 算出坐标 —— 让它**视觉上落在面板范围内**。
     *
     * 这样既满足「在设置框里显示」，又不跟宿主的布局打架。
     *
     * ## 检测判据（用样式特征，不用类名）
     *
     * 面板的遮罩层是：
     *
     * ```
     * position: fixed  +  inset 四边都是 0  +  z-index >= 1000
     * ```
     *
     * CSS Modules 生成的类名（`AnXs9G_panel`）跨版本会变，不作为判据。
     *
     * 找到遮罩后往下挑那个**有背景色、尺寸小于全屏、position 为
     * relative/absolute** 的框 —— 那才是真正的面板。
     *
     * @returns {{left:number,right:number,top:number,bottom:number,width:number,height:number}|null}
     *   面板矩形；没打开设置面板时返回 null
     */
    function findSettingsPanelRect() {
      if (typeof document === 'undefined' || !document.body) return null
      if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return null

      const all = document.body.querySelectorAll('div')
      let overlay = null

      for (const el of all) {
        // 跳过我们自己的节点
        if (el.id && el.id.startsWith('dsm-lingxi-')) continue

        let cs
        try {
          cs = window.getComputedStyle(el)
        } catch {
          continue
        }
        if (!cs || cs.position !== 'fixed') continue
        if (cs.top !== '0px' || cs.left !== '0px') continue
        if (cs.right !== '0px' || cs.bottom !== '0px') continue

        const z = Number(cs.zIndex)
        if (!Number.isFinite(z) || z < 1000) continue

        overlay = el
        break
      }

      if (!overlay) return null

      /** 从遮罩里挑出真正的面板框 */
      const toRect = (el) => {
        try {
          const r = el.getBoundingClientRect()
          if (!r || r.width <= 0 || r.height <= 0) return null
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
        } catch {
          return null
        }
      }

      const kids = overlay.querySelectorAll('div')
      for (const el of kids) {
        let cs
        try {
          cs = window.getComputedStyle(el)
        } catch {
          continue
        }
        if (!cs) continue

        const bg = cs.backgroundColor
        if (!bg || bg === 'transparent' || /rgba\(s*0,\s*0,\s*0,\s*0s*\)/.test(bg)) continue
        if (cs.position !== 'relative' && cs.position !== 'absolute') continue

        const r = toRect(el)
        if (!r) continue
        // 排除全屏
        if (r.width >= window.innerWidth * 0.98 && r.height >= window.innerHeight * 0.98) continue

        return r
      }

      // 找不到内层框 → 退回遮罩的矩形（至少位置大致对）
      return toRect(overlay)
    }

    /**
     * 维护 toast 的 portal 挂载点。
     *
     * ## 为什么要「动态」找
     *
     * 设置面板是**按需打开/关闭**的，挂载点必须跟着变：
     * - 面板打开 → 挂到面板里（提示浮在面板内容上方）
     * - 面板关闭 → 挂回 body（提示在屏幕底部居中）
     *
     * ## 怎么知道面板开关了
     *
     * 用一个轻量的轮询（`setInterval` 500ms）+ 只在**有消息**时才真正
     * 找工作 —— 没消息时不跑查询，开销为零。
     *
     * 为什么不用 `MutationObserver`：面板是 React 渲染的，观察整个 body
     * 的子树变动会在聊天流式输出时疯狂触发，比定时轮询贵得多。
     */
    function ToastHost() {
      const toasts = useToasts()
      const [host, setHost] = react.useState(null)
      /**
       * 设置面板的矩形。null = 面板没打开。
       *
       * 有这个值时，toast 会按面板的位置摆放（视觉上落在面板里）；
       * 没有时贴在屏幕正下方。
       */
      const [panelRect, setPanelRect] = react.useState(null)
      const hostRef = react.useRef(null)

      const hasToasts = Array.isArray(toasts) && toasts.length > 0

      react.useEffect(() => {
        if (typeof document === 'undefined' || !document.body) return undefined

        /**
         * 容器固定挂在 `document.body` 上，**永远不换父节点**。
         *
         * 这是上一版的教训：把容器 append 进设置面板内部，会被面板的
         * `overflow: hidden` 裁掉、还会被当成 grid item 参与布局 ——
         * 结果就是「消息被覆盖/看不见」。
         *
         * 挂在 body 下就没有这些问题：不受任何祖先的 overflow / grid /
         * transform 影响，z-index 也用最大值。
         */
        const el = document.createElement('div')
        el.id = 'dsm-lingxi-toast-host'
        // 零尺寸锚点：真正的定位在内部那个 fixed 元素上
        el.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483647'
        document.body.appendChild(el)
        hostRef.current = el
        setHost(el)

        /**
         * 同步面板矩形。
         *
         * 只在「有消息」时跑 —— 没消息时 toast 组件本身返回 null，
         * 算出来的矩形也没人用，纯属浪费。
         */
        let timer = null
        const syncRect = () => {
          const r = findSettingsPanelRect()
          setPanelRect((prev) => {
            // 相等就不更新，避免每 500ms 触发一次重渲染
            if (prev === null && r === null) return prev
            if (prev && r) {
              const same =
                Math.abs(prev.left - r.left) < 1 &&
                Math.abs(prev.top - r.top) < 1 &&
                Math.abs(prev.width - r.width) < 1 &&
                Math.abs(prev.height - r.height) < 1
              if (same) return prev
            }
            return r
          })
        }

        if (hasToasts) {
          syncRect()
          timer = setInterval(syncRect, 500)
        }

        return () => {
          if (timer) clearInterval(timer)
          try {
            el.remove()
          } catch {
            /* 已移除 */
          }
          hostRef.current = null
          setHost(null)
          setPanelRect(null)
        }
      }, [hasToasts])

      if (!host) return null
      return h(GlobalToasts, { host, panelRect })
    }


    /** 主卡片 */
    const LINGXI_TABS = [
      { id: 'account', label: '账户' },
      { id: 'models', label: '通道与模型' },
      { id: 'credits', label: '智点' },
      { id: 'auto', label: '自动化' },
      { id: 'prefs', label: '偏好' },
    ]
    const LINGXI_TAB_STORAGE_KEY = 'dsm-lx.settings-tab'

    /** 读上次停留的 tab（localStorage 可能因隐私模式/老宿主不可用，吞掉异常） */
    function readSavedSettingsTab() {
      try {
        const t = window?.localStorage?.getItem(LINGXI_TAB_STORAGE_KEY)
        return LINGXI_TABS.some((x) => x.id === t) ? t : null
      } catch {
        return null
      }
    }

    function LingxiCard() {
      ensureStyle()

      const initialFromRequest = pendingSettingsTab && LINGXI_TABS.some((x) => x.id === pendingSettingsTab)
      const initialTab = initialFromRequest ? pendingSettingsTab : readSavedSettingsTab() ?? 'credits'
      pendingSettingsTab = null
      const [tab, setTab] = react.useState(initialTab)
      const [visited, setVisited] = react.useState(() => ({ [initialTab]: true }))
      // 智点 tab 上显示的可领数量（由 CreditsPanel 上报；null = 还没拿到数据）
      const [claimableCount, setClaimableCount] = react.useState(null)

      // 用户有没有亲手点过 tab（或外部明确跳转）。没有的话，未登录状态下自动落到「账户」去扫码登录。
      const pickedRef = react.useRef(initialFromRequest === true)
      const selectTab = (id, opts) => {
        if (!LINGXI_TABS.some((x) => x.id === id)) return
        const user = opts?.fromUser !== false
        if (user) pickedRef.current = true
        setTab(id)
        setVisited((v) => (v[id] ? v : { ...v, [id]: true })) // 首次访问才挂载，之后保持挂载
        if (user) {
          try {
            window?.localStorage?.setItem(LINGXI_TAB_STORAGE_KEY, id)
          } catch {}
        }
      }
      react.useEffect(() => {
        settingsTabRef = (id) => selectTab(id)
        return () => {
          if (settingsTabRef) settingsTabRef = null
        }
      }, [])

      const [status, setStatus] = react.useState(null)
      const [busy, setBusy] = react.useState(null) // 'login' | 'verify' | 'logout' | null
      /**
       * 消息提示走**模块级** toastStore，不再是组件状态。
       *
       * 这样设置卡片和全局浮层（shell.overlay）共享同一份队列 ——
       * 在设置页改完设置，切到对话页也能看到提示浮在右上角。
       *
       * pushNotice 的签名和原来的 setNotice({kind, text}) 完全一致，
       * 所以 8 个子面板传进来的 onNotice 一行都不用改。
       */
      const pushNotice = react.useCallback((n) => {
        toastStore.push(n)
      }, [])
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
      /**
       * 是否要让「账号迁移」面板直接进入导入模式。
       *
       * 账号面板的「+ 添加 → 去导入」会把这里置 true，TransferPanel
       * 收到后自己展开导入框。用递增计数器而不是布尔值，这样连点两次
       * 「去导入」也能再次触发（布尔值第二次不会变）。
       */
      const [importRequest, setImportRequest] = react.useState(0)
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

      /**
       * 通道开关保存后（热生效，无需重启）：重读 /status 让桌面诊断横幅、账号面板的
       * 「对话探测走 HTTP/RPC」标识立刻跟上；递增 refreshToken 让模型启用等面板重新取目录。
       * RPC 的握手 / 目录刷新是后端异步做的，再补两次延迟刷新让「客户端未就绪/运行中」及时落定。
       */
      const refreshAfterChannelChange = react.useCallback(async () => {
        await refreshStatus()
        setRefreshToken((n) => n + 1)
        for (const ms of [800, 2500]) {
          try {
            setTimeout(() => {
              if (alive.current) void refreshStatus()
            }, ms)
          } catch {
            /* 环境无定时器不影响主流程 */
          }
        }
      }, [refreshStatus])

      const doLogin = async () => {
        setBusy('login')
        pushNotice({ kind: 'info', text: '已打开登录窗口，请在弹出的浏览器里扫码或输入账号密码……' })
        try {
          const r = await api('/login', 'POST')
          if (r.ok) {
            pushNotice({ kind: 'ok', text: `登录成功${r.nickname ? `：${r.nickname}` : ''}（uid ${r.uid}）` })
            await refreshStatus()
          } else {
            pushNotice({ kind: 'err', text: r.error ?? '登录失败' })
          }
        } catch (e) {
          pushNotice({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          setBusy(null)
        }
      }

      const doVerify = async () => {
        setBusy('verify')
        try {
          const r = await api('/verify', 'POST')
          pushNotice(
            r.ok
              ? { kind: 'ok', text: '凭据有效' }
              : { kind: 'err', text: r.error ?? '凭据无效' },
          )
          await refreshStatus()
        } catch (e) {
          pushNotice({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          setBusy(null)
        }
      }

      const doLogout = async () => {
        setBusy('logout')
        try {
          const r = await api('/logout', 'POST')
          /**
           * 多账号语义（2026-12-12）：现在是**只清除当前账号**，
           * 不再把整个凭据文件删掉。提示要把「还剩几个」说清楚，
           * 否则用户会以为所有号都没了。
           */
          const left = typeof r?.total === 'number' ? r.total : null
          pushNotice({
            kind: 'info',
            text:
              left === null
                ? '已清除本地凭据（不影响灵犀客户端自己的登录）'
                : left > 0
                  ? `已移除当前账号，还剩 ${left} 个（不影响灵犀客户端自己的登录）`
                  : '已清除本地凭据（已在灵犀客户端里登录的帐号不受影响）',
          })
          await refreshStatus()
        } catch (e) {
          pushNotice({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          setBusy(null)
        }
      }

      const signedIn = status?.signedIn === true

      // 确定未登录且用户还没亲手选过 tab → 落到「账户」去扫码登录（不写入 localStorage，不覆盖上次偏好）
      react.useEffect(() => {
        if (status !== null && status.signedIn !== true && !pickedRef.current && tab !== 'account') {
          selectTab('account', { fromUser: false })
        }
      }, [status])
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

      // 入口四块里，账户 tab 额外带「迁移」按钮与登录窗口说明；其余 tab 只放对应分组的内容。
      const tabBar = h(
        'div',
        { className: 'dsm-lx-tabs', role: 'tablist', 'aria-label': '灵犀设置分区' },
        ...LINGXI_TABS.map((t) =>
          h(
            'button',
            {
              key: t.id,
              type: 'button',
              role: 'tab',
              id: 'dsm-lx-tab-' + t.id,
              'aria-selected': tab === t.id ? 'true' : 'false',
              'aria-controls': 'dsm-lx-pane-' + t.id,
              className: 'dsm-lx-tab',
              onClick: () => selectTab(t.id),
              onKeyDown: (ev) => {
                const k = ev.key
                if (k !== 'ArrowRight' && k !== 'ArrowLeft' && k !== 'Home' && k !== 'End') return
                try { ev.preventDefault() } catch {}
                const idx = LINGXI_TABS.findIndex((x) => x.id === tab)
                const next =
                  k === 'Home' ? 0 : k === 'End' ? LINGXI_TABS.length - 1 : (idx + (k === 'ArrowRight' ? 1 : -1) + LINGXI_TABS.length) % LINGXI_TABS.length
                const id = LINGXI_TABS[next].id
                selectTab(id)
                try { document.getElementById('dsm-lx-tab-' + id)?.focus() } catch {}
              },
            },
            t.label,
            t.id === 'credits' && claimableCount > 0
              ? h('span', { className: 'dsm-lx-tab-badge', title: '当前有可领取的智点奖励' }, String(claimableCount))
              : null,
          ),
        ),
      )

      /**
       * 一个 tab 的内容面板。
       * - visited 之前不渲染：首次打开设置页只请求当前 tab 需要的数据（省上游请求）；
       * - 访问过之后用 display 隐藏而不卸载：切回来时面板内的编辑状态、已拉取的数据都还在。
       */
      const pane = (id, ...children) =>
        visited[id]
          ? h(
              'div',
              {
                key: id,
                role: 'tabpanel',
                id: 'dsm-lx-pane-' + id,
                'aria-labelledby': 'dsm-lx-tab-' + id,
                tabIndex: 0,
                className: 'dsm-lx-tabpane',
                style: { display: tab === id ? 'block' : 'none' },
              },
              ...children,
            )
          : null

      return h(
        'div',
        { className: 'dsm-lx' },
        h(
          'div',
          { className: 'dsm-lx-desc' },
          '把 WPS 灵犀接入 DeepSeek Harness',
          h(
            'span',
            {
              className: 'dsm-lx-tag http',
              style: { marginLeft: '8px', verticalAlign: 'middle' },
              title: '设置页各分区（账户体检、智点、订阅档位与成长计划等）的数据走 HTTP 接口，不经过模型通道 / RPC；标签页切换本身是纯前端',
            },
            '设置页数据 · HTTP',
          ),
        ),
        // 诊断横幅是「需要立刻看到」的告警：留在 tab 栏之上，任何分区都看得见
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
        /**
         * 兜底渲染（老版本 DSH 没有 shell.overlay 时）。
         * 正常情况下提示由全局浮层渲染，卡片里不再渲染以免出现两条。
         */
        globalToastsReady ? null : h(CardToasts),
        tabBar,
        // ── 账户：登录/凭据状态 + 多账号 + 账号迁移 ──
        pane(
          'account',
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
                {
                  className: 'dsm-lx-btn danger',
                  onClick: doLogout,
                  disabled: busy !== null,
                  key: 'logout',
                  /**
                   * 文案改成「移除当前账号」。
                   *
                   * 多账号后这个按钮**只清当前那一个号**，写「清除凭据」会让
                   * 用户以为所有账号一起没了 —— 那他要么不敢点，要么点了才
                   * 发现不是自己想要的。
                   */
                  title: '只移除当前账号，其它账号保留。想全部清空请逐个移除或删除凭据文件。',
                },
                busy === 'logout' ? '移除中…' : '移除当前账号',
              )
            : null,
        ),
        h(AccountsPanel, {
          signedIn,
          rpcEnabled: status?.desktop?.rpcEnabled === true,
          onNotice: pushNotice,
          onChanged: refreshAfterImport,
          onLogin: doLogin,
          onImportRequest: () => {
            setImportRequest((n) => n + 1)
            // 迁移面板在「账户」分区里：确保当前停在这个 tab，再滚到它（等一帧让 pane 显示出来）
            selectTab('account')
            setTimeout(() => {
              try {
                document.getElementById('dsm-lx-transfer-panel')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
              } catch {}
            }, 80)
          },
        }),
          // 账号迁移放这里：低频操作，不占黄金位置
        h(TransferPanel, {
          signedIn,
          onNotice: pushNotice,
          onSignedIn: refreshAfterImport,
          importRequest,
        }),
        ),
        // ── 通道与模型：三条通道开关 + 对比表 + 模型启用 ──
        pane(
          'models',
          h('div', { className: 'dsm-lx-section-title' }, '三条通道'),
          h(ChannelSwitches, { signedIn, onNotice: pushNotice, onChanged: refreshAfterChannelChange }),
          h(ChannelCompare),
          h(ModelPicker, { onNotice: pushNotice, refreshToken }),
        ),
        // ── 智点：余额、额度明细、每月 800、每日登录、连续活跃、每日任务、成长任务 ──
        pane('credits', h(CreditsPanel, { signedIn, onNotice: pushNotice, refreshToken, onClaimableChange: setClaimableCount })),
        // ── 自动化：自动签到 + 每日专家模式对话（ExpertChatBlock 由 AutoCheckInPanel 内嵌）──
        pane('auto', h(AutoCheckInPanel, { signedIn, onNotice: pushNotice, refreshToken })),
        // ── 偏好：贴士显示方式 + 侧边栏入口 + 登录窗口说明 ──
        pane(
          'prefs',
          h(ChipModePanel, { onNotice: pushNotice }),
          h(SidebarPanelToggle, { onNotice: pushNotice }),
        h(
          'div',
          { className: 'dsm-lx-hint' },
          '登录会打开一个独立窗口访问 account.wps.cn，支持扫码或账号密码。该窗口使用临时配置，不读取你日常浏览器的数据。',
        ),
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
     * 3. **保存即热生效**：后端写盘后立刻创建/释放客户端并广播模型目录变化，无需重启 DSH；
     *    保存成功后重读开关状态，并通知父组件刷新 /status 与模型等面板（见 onChanged）
     */
    function ChannelSwitches(props) {
      ensureStyle()
      const { signedIn, onNotice, onChanged } = props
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
            onNotice?.({
              kind: 'ok',
              text:
                r.restartRequired === true
                  ? '已保存通道开关，重启 DSH 后生效。'
                  : '已保存通道开关，立即生效（无需重启 DSH）。',
            })
            await load()
            await onChanged?.()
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
                title: '改动保存后立即生效（无需重启 DSH）',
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
          '改动保存后立即生效，无需重启 DSH；已发出的请求会继续走原通道完成。',
        ),
      )
    }

    function ChannelCompare() {
      ensureStyle()
      const [open, setOpen] = react.useState(false)

      const rows = [
        ['', 'Agent HTTP', '专家 RPC', '免费通道'],
        ['provider', 'lingxi-http', 'lingxi-rpc', 'lingxi'],
        ['模型数', '14 个真实模型', '同一批 14 个', '1 个（model-s）'],
        ['工具调用', '✅ 原生 tool_calls', '⚠️ 提示词模拟', '❌ 上游已砍'],
        ['看图', '✅', '✅', '❌'],
        ['需要本机客户端', '❌ 不需要', '✅ 需要', '❌ 不需要'],
        ['真实 token', '✅', '✅', '❌ 本地估算'],
        ['缓存 token', '✅ 真实值', '✅', '❌ 拿不到'],
        ['单次智点消耗', '✅ 余额差实时 + 账单校正', '✅ credit_consumed', '❌（免费）'],
        ['每日专家对话 +50', '✅ 云端专家优先', '✅ 兜底', '❌'],
        ['协议风险', '4 个未公开请求头 + 两步握手', 'protocol_version', '最低'],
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
                  null,
                  '· HTTP 通道的智点消耗已补上：每次调用按余额差实时计量（并发时均分估算），约 10 分钟后用官方账本校正；含标题/时间线等宿主内部调用。',
                ),
                h(
                  'div',
                  null,
                  '· 每日专家模式对话 +50 现在两条通道都能做：优先走 HTTP 云端专家（纯网络、约 1 智点），失败才回退 RPC（约 2 智点）。',
                ),
                h(
                  'div',
                  { style: { marginTop: '6px' } },
                  '想开备用通道：在「通道与模型」里打开「灵犀专家 RPC」开关即可，保存即生效。',
                ),
              ),
            )
          : null,
      )
    }

    function ModelPicker({ onNotice, refreshToken }) {
      ensureStyle()

      const [state, setState] = react.useState({ kind: 'loading' })
      const [draft, setDraft] = react.useState(null)
      /**
       * 测速状态：`{ [modelId]: 'running' | { tps, firstContentMs, measuredAt, ... } }`
       *
       * 为什么按模型 id 存而不是单个 state：用户可以连续点几个模型的
       * 「测速」，各自的状态要能同时显示，不能互相顶掉。
       */
      const [tps, setTps] = react.useState({}) // Set<string> | null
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

      /**
       * 测一个模型的输出速度。
       *
       * 只发一次请求（runs 由后端默认 3 次），不在前端循环 ——
       * 后端已经做了串行 + 首次失败即停，前端再包一层循环只会
       * 让「一次点击花掉多少请求」变得不可预期。
       */
      const runTps = async (modelId) => {
        if (tps[modelId] === 'running') return
        setTps((prev) => ({ ...prev, [modelId]: 'running' }))
        try {
          const r = await api('/tps', 'POST', { model: modelId, runs: 3 })
          setTps((prev) => ({ ...prev, [modelId]: r }))
          if (!r?.ok) {
            onNotice?.({ kind: 'err', text: `测速失败：${r?.error ?? '未知错误'}` })
          }
        } catch (e) {
          setTps((prev) => ({ ...prev, [modelId]: { ok: false, error: String(e.message ?? e) } }))
          onNotice?.({ kind: 'err', text: `测速失败：${String(e.message ?? e)}` })
        }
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
              /**
               * 测速按钮 + 结果。
               *
               * 注意这是包在 <label> 里的 —— 按钮必须 stopPropagation，
               * 否则点「测速」会顺带把这一行的勾选状态也切了（label 的
               * 默认行为就是把点击转给里面的 input）。
               */
              h(
                'span',
                {
                  className: 'dsm-lx-tps',
                  onClick: (ev) => {
                    ev.preventDefault()
                    ev.stopPropagation()
                  },
                },
                (() => {
                  const t = tps[m.id]
                  if (t === 'running') return h('span', { className: 'dsm-lx-tps-val' }, '测速中…')
                  if (!t) {
                    return h(
                      'button',
                      {
                        className: 'dsm-lx-tps-btn',
                        title: '测这个模型的输出速度（3 次取中位数，约 256 输出 token/次）',
                        onClick: (ev) => {
                          ev.preventDefault()
                          ev.stopPropagation()
                          runTps(m.id)
                        },
                        disabled: saving,
                      },
                      '测速',
                    )
                  }
                  if (!t.ok) {
                    return h('span', { className: 'dsm-lx-tps-val err' }, '测速失败')
                  }
                  /**
                   * 主指标：端到端平均吞吐（含排队与首字等待）。
                   * 另列：首字延迟、总耗时。
                   *
                   * 备注（tooltip + 下方 hint）：为什么和 DSH 对话里显示的
                   * tok/s 不一样 —— DSH 显示的是「首个 token 到回复完成」的
                   * 解码速度；灵犀上游会把回复合并成极少数大帧，首 token 到
                   * 末 token 的间隔测不出真实解码耗时，所以我们改用端到端。
                   */
                  const secs = (ms) => (typeof ms === 'number' ? (ms / 1000).toFixed(1) : null)
                  if (t.tps == null) {
                    const why =
                      t.tpsNote === 'no-usage' || t.throughputNote === 'no-usage'
                        ? '上游没有返回 usage（缺 completion_tokens）'
                        : t.tpsNote === 'no-duration' || t.throughputNote === 'no-duration'
                          ? '测不到流结束耗时'
                          : '本次请求没有有效的吞吐采样'
                    return h('span', { className: 'dsm-lx-tps-val warn', title: why }, '测不出吞吐')
                  }
                  const ttft = secs(t.firstContentMs)
                  const total = secs(t.totalMs)
                  const parts = [`${t.tps} tok/s`]
                  if (ttft) parts.push(`首字 ${ttft}s`)
                  if (total) parts.push(`总耗时 ${total}s`)
                  return h(
                    'span',
                    {
                      className: 'dsm-lx-tps-val',
                      title: [
                        `端到端平均吞吐 = usage.completion_tokens ÷ 总耗时`,
                        '总耗时 = 从发出请求到流结束',
                        typeof t.outputTokens === 'number' ? `输出 ${t.outputTokens} token（上游 usage）` : null,
                        typeof t.firstContentMs === 'number'
                          ? `首字延迟 ${secs(t.firstContentMs)}s（发出请求 → 第一帧正文）`
                          : null,
                        typeof t.totalMs === 'number' ? `总耗时 ${secs(t.totalMs)}s` : null,
                        typeof t.chunks === 'number' ? `正文帧数 ${t.chunks}` : null,
                        t.coarseStream
                          ? '上游把回复合并成极少量大帧，因此不显示「首 token 到末 token」的解码速度'
                          : null,
                        t.samples ? `${t.samples} 次采样取中位数` : null,
                        t.measuredAt ? `测量于 ${new Date(t.measuredAt).toLocaleTimeString()}` : null,
                        '与 DSH 对话里显示的 tok/s 口径不同：那里是「首个 token 到回复完成」的解码速度，不含排队与首字等待；这里是端到端平均，含这两段。',
                        '速度随负载变化，旧数字仅供参考',
                      ]
                        .filter(Boolean)
                        .join('\n'),
                    },
                    parts.join(' · '),
                  )
                })(),
              ),
            ),
          ),
        ),
        /**
         * 测速口径备注（常驻，不靠悬停）。
         *
         * 用户看到数字第一反应是对比 —— 和 DSH 对话里那个 tok/s 不一样，
         * 很容易以为哪个坏了。所以这里直接说清楚差在哪。
         */
        h(
          'div',
          { className: 'dsm-lx-hint dsm-lx-tps-note' },
          '测速口径：tok/s = 上游返回的输出 token ÷ 总耗时（发出请求到流结束，含排队与首字等待）；另列首字延迟与总耗时。',
          h('br'),
          '与 DSH 对话里显示的 tok/s 口径不同：那里是「首个 token 到回复完成」的解码速度，不含排队和首字等待；灵犀上游会把回复合并成极少数大帧，首 token 到末 token 的间隔测不出真实解码速度，所以这里改用端到端平均。',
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
      const { signedIn, onNotice, refreshToken, onClaimableChange } = props
      const [data, setData] = react.useState(null) // {credits, tasks}
      const [loading, setLoading] = react.useState(false)
      const [claiming, setClaiming] = react.useState(null) // taskKey | null
      // 体验版每月免费权益（800 智点，独立于成长计划，需要过极验）
      const [monthlyClaiming, setMonthlyClaiming] = react.useState(false)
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
          if (r.ok) setData({ credits: r.credits, tasks: r.tasks, monthly: r.monthly })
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

      // ── 可领数（给外层 LingxiCard 的「智点」tab 徽标用）──
      // ⚠️ 这两个 hook 必须放在所有 early return 之前（React 规则：每次渲染调用的 hook 数量和顺序必须一致）。
      //    2026-12-29 事故：它们曾被写在组件末尾、`if (!signedIn) return null` 之后，
      //    登录前渲染 8 个 hook、登录后突然变 10 个 → "Rendered more hooks than during the previous render"，
      //    设置页直接白屏/报错。教训：加 hook 一律加在组件顶部 hooks 区。
      // 口径对齐官方 pendingClaimCount：登录奖励/每日任务/成长任务里 claimable 的都算；
      // 每个里程碑的 nodes ∪ pendingRewards 里 claimable 且带 periodKey 的按 periodKey 去重；
      // 体验版每月免费权益在可领（manual_claim / auto_claim）时也算一笔。
      const claimableCount = (() => {
        const tk = data?.tasks
        if (!signedIn || !tk) return null
        const c0 = tk.checkIn
        let count = 0
        if (tk.source === 'growth_plan') {
          if (c0?.canSignInToday === true) count += 1
          for (const t of tk.growth?.dailyTasks ?? []) if (t.status === 'claimable') count += 1
          for (const t of tk.oneTime ?? []) if (t.status === 'claimable') count += 1
          for (const m of tk.growth?.milestones ?? []) {
            const keys = new Set()
            for (const nd of [...(m.nodes ?? []), ...(m.pendingRewards ?? [])]) {
              if (nd.status === 'claimable' && nd.periodKey) keys.add(String(m.taskKey) + ':' + nd.periodKey)
            }
            count += keys.size
          }
        } else if (c0?.canSignInToday === true) {
          count += 1
        }
        const mm = data?.monthly
        // 与 monthlyBlock 的显示条件保持一致：体验版账号显示；订阅账号只在 manual_claim / auto_claim 时显示
        if (mm && (mm.status === 'manual_claim' || mm.status === 'auto_claim')) count += 1
        return count
      })()
      // 父组件传进来的 setter 是稳定的；用 ref 兜住回调身份变化，避免重复上报
      const onClaimableRef = react.useRef(onClaimableChange)
      onClaimableRef.current = onClaimableChange
      react.useEffect(() => {
        const fn = onClaimableRef.current
        if (typeof fn === 'function') fn(claimableCount)
      }, [claimableCount])

      async function doClaim(target) {
        const key = target.key
        setClaiming(key)
        try {
          const r = await api('/claim', 'POST', {
            taskKey: target.taskKey,
            kind: target.kind,
            periodKey: target.periodKey,
          })
          if (!alive.current) return
          if (r.ok) {
            // 领取后宿主已经把最新的余额与任务一起回来了，直接用
            if (r.credits || r.tasks) setData({ credits: r.credits ?? data?.credits, tasks: r.tasks ?? data?.tasks, monthly: data?.monthly })
            const rw = r.result?.rewardAmount ?? 0
            onNotice?.({ kind: 'ok', text: `${target.label ?? '签到成功'}，+${rw} 智点` })
          } else {
            onNotice?.({ kind: 'err', text: r.error ?? '领取失败' })
          }
        } catch (e) {
          if (alive.current) onNotice?.({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          if (alive.current) setClaiming(null)
        }
      }

      /**
       * 领取体验版每月智点（每月 800）。
       *
       * 服务端会弹出一个插件自己的回环小窗口渲染极验滑块，用户亲自拖过之后
       * 插件代为提交；这个请求会一直挂到验证完成 / 超时（约 3 分钟）。
       */
      async function doMonthlyClaim() {
        setMonthlyClaiming(true)
        try {
          const r = await api('/monthly/claim', 'POST')
          if (!alive.current) return
          if (r.ok) {
            if (r.credits || r.monthly) {
              setData({ credits: r.credits ?? data?.credits, tasks: data?.tasks, monthly: r.monthly ?? data?.monthly })
            }
            const rw = r.result?.grantedAmount ?? r.result?.rewardAmount ?? 0
            onNotice?.({
              kind: 'ok',
              text: r.result?.already ? '本月体验版智点已经领过了' : `已领取本月体验版智点，+${rw}`,
            })
          } else {
            onNotice?.({ kind: 'err', text: r.error ?? '领取失败' })
          }
        } catch (e) {
          if (alive.current) onNotice?.({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          if (alive.current) setMonthlyClaiming(false)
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
          tasks && tasks.source !== 'growth_plan'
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
        // 通道标识：智点、订阅档位、每月权益与成长计划都来自 HTTP 接口，与模型通道开关无关
        h(
          'div',
          { className: 'dsm-lx-credits-sub', style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
          h(
            'span',
            { className: 'dsm-lx-tag http', title: '余额、订阅档位与成长计划均由 HTTP 接口读取，不经过模型通道 / RPC，也不受通道开关影响' },
            'HTTP 接口',
          ),
          h('span', null, '订阅档位与成长计划显示来自 HTTP 接口（不经 RPC 通道）'),
        ),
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

      // ════════════════════════════════════════════════════════════
      //  灵犀 2.0「成长计划」：每日登录奖励 / 连续活跃奖励 / 每日任务 / 成长任务
      //  老接口（source === 'legacy'）仍用原来的 7 天签到格。
      // ════════════════════════════════════════════════════════════
      const isGrowth = tasks?.source === 'growth_plan'

      /** 把某条奖励渲染成一行：标题、说明、奖励数额、状态/按钮 */
      const rewardRow = (opts) => {
        const { key, title, desc, reward, status, actionText, onAction, busyKey, extra } = opts
        return h(
          'div',
          { className: 'dsm-lx-task', key },
          h(
            'span',
            { className: 'dsm-lx-task-name', title: desc || title },
            title,
            desc ? h('span', { className: 'dsm-lx-task-desc' }, ` ${desc}`) : null,
          ),
          typeof reward === 'number' && reward > 0
            ? h('span', { className: 'dsm-lx-task-rw' }, `+${reward}`)
            : null,
          status === 'claimed'
            ? h('span', { className: 'dsm-lx-task-st done' }, '已领取')
            : status === 'claimable'
              ? h(
                  'button',
                  {
                    className: 'dsm-lx-btn',
                    style: { padding: '2px 8px', fontSize: '11px' },
                    onClick: onAction,
                    disabled: claiming !== null,
                  },
                  claiming === busyKey ? '领取中…' : actionText ?? '领取',
                )
              : h('span', { className: 'dsm-lx-task-st' }, extra ?? (status === 'locked' ? '未达成' : status === 'limit_reached' ? '本月已领满' : status === 'expired' ? '已过期' : '未完成')),
        )
      }

      // ── 每日登录奖励 ──
      const loginBlock = (() => {
        // 只有成长计划模式才渲染这块；老接口回落时走原来的 7 天格 + 老按钮，避免出现两套签到 UI
        if (!isGrowth || !ci) return null
        const claimed = ci.todaySigned === true
        const claimable = ci.canSignInToday === true
        const limited = ci.limitReached === true
        const subscriberAccount = ci.tier === 'subscriber'
        const tierText = subscriberAccount ? '订阅用户' : '体验版'
        // 订阅档位按月上限：官方规则是 subscriber_monthly_reward_limit 为 null → 无月度上限，否则「每月最多 N 智点」。
        // 2026-12-29 修：之前订阅分支写死「无月度上限」，上游若给了订阅月上限会显示错。
        const subLimit =
          ci.subscriberMonthlyLimit === null || ci.subscriberMonthlyLimit === undefined
            ? '无月度上限'
            : `每月最多 ${ci.subscriberMonthlyLimit} 智点`
        const ruleLine = subscriberAccount
          ? `订阅用户：每天 ${ci.subscriberAmount ?? ci.todayReward} 智点，${subLimit}`
          : `体验版：每天 ${ci.freeAmount ?? 100} 智点，本月已领 ${ci.monthlyClaimed ?? 0} / ${ci.freeMonthlyLimit ?? 1500}${ci.monthlyResetAt ? `（${String(ci.monthlyResetAt).slice(0, 10)} 重置）` : ''}`
        // 体验版账号的订阅加成预览（官方：订阅后可领 X 智点）
        const upgradeHint =
          !subscriberAccount && ci.subscriberAmount && Number(ci.subscriberAmount) > 0
            ? `订阅后可领 ${ci.subscriberAmount} 智点/天`
            : ''
        return h(
          'div',
          { key: 'login', className: 'dsm-lx-grow' },
          h(
            'div',
            { className: 'dsm-lx-grow-head' },
            h('span', { className: 'dsm-lx-grow-title' }, '每日登录奖励'),
            h('span', { className: 'dsm-lx-grow-tier' }, tierText),
            ci.expiresAt && claimed
              ? h('span', { className: 'dsm-lx-grow-exp' }, `到期 ${String(ci.expiresAt).slice(0, 10)}`)
              : null,
          ),
          h('div', { className: 'dsm-lx-grow-rule' }, ruleLine),
          upgradeHint ? h('div', { className: 'dsm-lx-grow-note' }, upgradeHint) : null,
          h(
            'div',
            { className: 'dsm-lx-grow-note' },
            '注：签到显示和实际到账数额可能不一致，以灵犀官方实际到账为准',
          ),
          h(
            'div',
            { className: 'dsm-lx-actions', style: { paddingTop: '8px' } },
            h(
              'button',
              {
                className: 'dsm-lx-btn primary',
                onClick: () => doClaim({ key: ci.taskKey, taskKey: ci.taskKey, kind: 'login', periodKey: ci.periodKey, label: '签到成功' }),
                disabled: !claimable || claiming !== null,
                title: claimed ? '今天已签，明天再来' : limited ? (subscriberAccount ? '本月签到额度已领满' : '本月体验版额度已领满') : '',
              },
              claiming === ci.taskKey
                ? '领取中…'
                : claimed
                  ? `今日已领（+${ci.todayReward}）`
                  : limited
                    ? '本月已领满'
                    : claimable
                      ? `立即签到 +${ci.todayReward}`
                      : '签到状态未知',
            ),
          ),
        )
      })()

      // ── 体验版每月免费权益（800 智点）──
      // 上游接口 /api/public/v1/privileges/monthly，独立于成长计划；
      // 每月 1 号重置，需要手动领取（极验滑块），不领就浪费了。
      const monthlyBlock = (() => {
        const m = data?.monthly
        if (!m || !m.status) return null
        // 2026-12-29：官方客户端只在「免费套餐」卡片上放「体验版每月免费权益」的领取入口；
        // 订阅用户拿的是订阅套餐按月发放的智点。账号已经是订阅用户时默认不展示这块，
        // 除非上游状态明确说这笔还能领（manual_claim / auto_claim，以服务端为准）。
        if (ci?.tier === 'subscriber' && m.status !== 'manual_claim' && m.status !== 'auto_claim') return null
        const amount = m.rewardAmount > 0 ? m.rewardAmount : 800
        const claimed = m.status === 'claimed' || m.grantedAmount > 0
        const canClaim = m.status === 'manual_claim' || m.status === 'auto_claim'
        return h(
          'div',
          { key: 'monthly', className: 'dsm-lx-grow' },
          h(
            'div',
            { className: 'dsm-lx-grow-head' },
            h('span', { className: 'dsm-lx-grow-title' }, '体验版每月免费权益'),
            h('span', { className: 'dsm-lx-grow-tier' }, claimed ? '本月已领取' : canClaim ? '每月可领' : '本月不可领'),
          ),
          h(
            'div',
            { className: 'dsm-lx-grow-rule' },
            `体验版每月可领 ${amount} 智点${m.nextClaimAt ? `，下次可领 ${String(m.nextClaimAt).slice(0, 10)}` : '，每月 1 号重置'}`,
          ),
          h(
            'div',
            { className: 'dsm-lx-actions', style: { paddingTop: '8px' } },
            claimed
              ? h('span', { className: 'dsm-lx-task-st done' }, `本月已领取（+${m.grantedAmount > 0 ? m.grantedAmount : amount}）`)
              : canClaim
                ? h(
                    'button',
                    {
                      className: 'dsm-lx-btn primary',
                      onClick: doMonthlyClaim,
                      disabled: monthlyClaiming || loading,
                      title: '会弹出一个验证小窗口，请拖动滑块完成人机验证，通过后自动领取',
                    },
                    monthlyClaiming ? '等待验证中…（请在弹出的窗口完成滑块）' : m.status === 'auto_claim' ? `立即领取 +${amount}` : `立即领取 +${amount}（需滑块验证）`,
                  )
                : h('span', { className: 'dsm-lx-task-st' }, `本月状态：${m.status}`),
          ),
        )
      })()

      // ── 连续活跃奖励（里程碑）──
      // 2026-12-27 审计：之前只渲染 milestones[0]、而且 claimable 节点只显示「可领」文字。
      // 现在遍历全部里程碑；claimable 且带 periodKey 的节点直接给「领取」按钮。
      // nodes 与 pendingRewards 可能同时出现同一条奖励（官方按 period_key 去重计数），
      // 所以 pendingRewards 里与 nodes 中 claimable/claimed 节点 periodKey 相同的行不再重复渲染。
      const milestoneList = isGrowth ? tasks.growth?.milestones ?? [] : []
      // 连续活跃（里程碑）节点的订阅加赠提示，口径对齐官方成长计划页：
      //  - 订阅账号：节点发奖档位为 subscriber 且 base + subscription_bonus_amount === reward_amount → 「含订阅加赠 X 智点」
      //             账号是订阅用户但节点档位还是 free 且已达成（非 locked）→「订阅奖励未激活」（该节点仍按免费档发放）
      //  - 体验版账号：节点为 free 档且给了 subscriber_reward_amount → 「订阅可领 X 智点」
      // 注意节点展示的 +金额 始终用上游的 reward_amount（它已经按发奖时锁定的档位给出最终数额）。
      const subscriberAccount = ci?.tier === 'subscriber'
      const subscriberHintOf = (n) => {
        if (subscriberAccount) {
          if (
            n.status !== 'claimed' &&
            n.tier === 'subscriber' &&
            n.baseAmount != null &&
            n.subscriptionBonusAmount != null &&
            Number(n.baseAmount) + Number(n.subscriptionBonusAmount) === Number(n.rewardAmount)
          ) {
            const bonus = Number(n.subscriptionBonusAmount)
            return bonus > 0 ? { text: `含订阅加赠 ${bonus} 智点`, bonus: true } : null
          }
          if (n.tier === 'free' && n.status !== 'locked') return { text: '订阅奖励未激活', bonus: false }
          return null
        }
        if (n.tier === 'free' && n.subscriberAmount != null && Number(n.subscriberAmount) > 0) {
          return { text: `订阅可领 ${n.subscriberAmount} 智点`, bonus: false }
        }
        return null
      }
      const milestoneBlock = milestoneList.map((milestone, mi) => {
        const shownPeriodKeys = new Set(
          milestone.nodes
            .filter((n) => n.status === 'claimable' || n.status === 'claimed')
            .map((n) => n.periodKey)
            .filter(Boolean),
        )
        const pendingOnly = (milestone.pendingRewards ?? []).filter((n) => !n.periodKey || !shownPeriodKeys.has(n.periodKey))
        return h(
          'div',
          { key: 'milestone-' + (milestone.taskKey || mi), className: 'dsm-lx-grow' },
          h(
            'div',
            { className: 'dsm-lx-grow-head' },
            h('span', { className: 'dsm-lx-grow-title' }, milestone.title || '连续活跃奖励'),
            h(
              'span',
              { className: 'dsm-lx-grow-tier' },
              `已连续 ${milestone.consecutiveDays} 天`,
            ),
            milestone.nextRewardDay
              ? h(
                  'span',
                  { className: 'dsm-lx-grow-exp' },
                  `还需 ${milestone.daysToNext ?? '?'} 天到第 ${milestone.nextRewardDay} 天`,
                )
              : null,
          ),
          h('div', { className: 'dsm-lx-grow-rule' }, milestone.description || ''),
          h(
            'div',
            { className: 'dsm-lx-milestones' },
            ...milestone.nodes.map((n) => {
              const nodeTaskKey = n.taskKey || milestone.taskKey
              const busyKey = `${nodeTaskKey}:${n.periodKey}`
              return h(
                'div',
                {
                  key: n.day,
                  className: [
                    'dsm-lx-milestone',
                    n.status === 'claimed' ? 'claimed' : '',
                    n.status === 'claimable' ? 'claimable' : '',
                    n.day === milestone.nextRewardDay ? 'current' : '',
                  ]
                    .filter(Boolean)
                    .join(' '),
                },
                h('span', { className: 'dsm-lx-ms-day' }, `${n.day} 天`),
                h('span', { className: 'dsm-lx-ms-rw' }, `+${n.rewardAmount}`),
                (() => {
                  const hint = subscriberHintOf(n)
                  return hint ? h('span', { className: 'dsm-lx-ms-sub' + (hint.bonus ? ' bonus' : '') }, hint.text) : null
                })(),
                n.status === 'claimable' && n.periodKey
                  ? h(
                      'button',
                      {
                        className: 'dsm-lx-btn primary dsm-lx-ms-claim',
                        disabled: claiming !== null,
                        title: `领取连续活跃奖励：第 ${n.day} 天 +${n.rewardAmount} 智点`,
                        onClick: () =>
                          doClaim({
                            key: busyKey,
                            taskKey: nodeTaskKey,
                            kind: 'milestone',
                            periodKey: n.periodKey,
                            label: '领取连续活跃奖励',
                          }),
                      },
                      claiming === busyKey ? '领取中…' : '领取',
                    )
                  : h(
                      'span',
                      { className: 'dsm-lx-ms-st' },
                      n.status === 'claimed'
                        ? '已领'
                        : n.status === 'claimable'
                          ? '可领'
                          : n.status === 'expired'
                            ? '已过期'
                            : '未达成',
                    ),
              )
            }),
          ),
          pendingOnly.length > 0
            ? h(
                'div',
                { className: 'dsm-lx-tasks' },
                ...pendingOnly.map((n) => {
                  const nodeTaskKey = n.taskKey || milestone.taskKey
                  const busyKey = `${nodeTaskKey}:${n.periodKey}`
                  const pendingHint = subscriberHintOf(n)
                  return rewardRow({
                    key: `ms-${n.day}-${n.periodKey}`,
                    title: `第 ${n.day} 天奖励`,
                    desc: pendingHint ? pendingHint.text : '',
                    reward: n.rewardAmount,
                    status: n.status,
                    busyKey,
                    onAction: () =>
                      doClaim({
                        key: busyKey,
                        taskKey: nodeTaskKey,
                        kind: 'milestone',
                        periodKey: n.periodKey,
                        label: '领取连续活跃奖励',
                      }),
                    extra: n.status === 'locked' ? '未达成' : undefined,
                  })
                }),
              )
            : null,
        )
      })

      // ── 每日任务 ──
      const dailyTaskList = isGrowth ? tasks.growth?.dailyTasks ?? [] : []
      const dailyBlock = dailyTaskList.length
        ? h(
            'div',
            { key: 'daily', className: 'dsm-lx-grow' },
            h('div', { className: 'dsm-lx-grow-title' }, '每日任务'),
            h(
              'div',
              { className: 'dsm-lx-tasks' },
              ...dailyTaskList.map((t) =>
                rewardRow({
                  key: t.taskKey,
                  title: t.title || t.taskKey,
                  desc: t.description || '',
                  reward: t.reward,
                  status: t.status,
                  busyKey: t.taskKey,
                  onAction: () =>
                    doClaim({ key: t.taskKey, taskKey: t.taskKey, kind: 'task', periodKey: t.periodKey, label: '领取每日任务奖励' }),
                }),
              ),
            ),
          )
        : null

      // ── 7 天签到格（仅老接口）──
      const dayCells =
        !isGrowth && ci && ci.days.length > 0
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

      // ── 签到按钮（仅老接口）──
      const signBtn =
        !isGrowth && ci
          ? h(
              'button',
              {
                className: 'dsm-lx-btn primary',
                onClick: () => doClaim({ key: ci.taskKey, taskKey: ci.taskKey, label: '签到成功' }),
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

      // ── 其它任务（成长计划里是 one_time 任务；老接口是 oneTime）──
      const TASK_LABELS = {
        try_group_chat: '体验群聊',
        vip_365_bonus: 'VIP 365 奖励',
        try_expert_mode: '体验专家模式',
        use_lingxi_client: '使用灵犀客户端',
      }
      /**
       * 成长任务是否已全部领完：全完成时只保留「成长任务 · 已全部完成」这一行，
       * 不再逐条列出明细；还有没完成的就照旧把任务全部列出来。
       */
      const allGrowthTasksDone =
        isGrowth && tasks && tasks.oneTime.length > 0 && tasks.oneTime.every((t) => t.status === 'claimed')
      const otherTasks =
        tasks && tasks.oneTime.length > 0
          ? h(
              'div',
              { key: 'tasks', className: 'dsm-lx-grow' },
              isGrowth
                ? h(
                    'div',
                    { className: 'dsm-lx-grow-head' },
                    h('span', { className: 'dsm-lx-grow-title' }, '成长任务'),
                    allGrowthTasksDone
                      ? h('span', { className: 'dsm-lx-task-st done' }, '已全部完成')
                      : null,
                  )
                : null,
              allGrowthTasksDone
                ? null
                : h(
                    'div',
                    { className: 'dsm-lx-tasks' },
                    ...tasks.oneTime.map((t) =>
                      h(
                        'div',
                        { className: 'dsm-lx-task', key: t.taskKey },
                        h('span', { className: 'dsm-lx-task-name' }, t.title || TASK_LABELS[t.taskKey] || t.taskKey),
                        h('span', { className: 'dsm-lx-task-rw' }, `+${t.reward}`),
                        t.status === 'claimed'
                          ? h('span', { className: 'dsm-lx-task-st done' }, '已领取')
                          : t.status === 'claimable'
                            ? h(
                                'button',
                                {
                                  className: 'dsm-lx-btn',
                                  style: { padding: '2px 8px', fontSize: '11px' },
                                  onClick: () =>
                                    doClaim({ key: t.taskKey, taskKey: t.taskKey, kind: 'task', periodKey: t.periodKey, label: '领取成长任务奖励' }),
                                  disabled: claiming !== null,
                                },
                                claiming === t.taskKey ? '领取中…' : '领取',
                              )
                            : h('span', { className: 'dsm-lx-task-st' }, '未完成'),
                      ),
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
        monthlyBlock,
        loginBlock,
        milestoneBlock,
        dailyBlock,
        dayCells,
        signBtn
          ? h('div', { className: 'dsm-lx-actions', style: { paddingTop: '10px' } }, signBtn, h(
              'button',
              { className: 'dsm-lx-btn', onClick: load, disabled: loading || claiming !== null },
              loading ? '刷新中…' : '刷新',
            ))
          : h('div', { className: 'dsm-lx-actions', style: { paddingTop: '10px' } }, h(
              'button',
              { className: 'dsm-lx-btn', onClick: load, disabled: loading || claiming !== null },
              loading ? '刷新中…' : '刷新',
            )),
        otherTasks,
      )
    }

    /**
     * 「每日专家模式对话」任务块（成长计划 daily_expert_mode，+50 智点）。
     *
     * - 开关：config.expertChat，走 PATCH /autocheckin { expertChat }
     * - 手动：POST /expert（发一次最小 Pro 模式对话 → 领 +50）
     * - 状态：state.expertChat（本地记录）
     */
    function ExpertChatBlock(props) {
      const { state, busy, onNotice, onReload } = props
      const cfg = state?.config ?? {}
      const rec = state?.expertChat ?? null
      const [running, setRunning] = react.useState(false)
      const [toggling, setToggling] = react.useState(false)
      const alive = react.useRef(true)
      react.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const toggle = async (enabled) => {
        setToggling(true)
        try {
          const r = await api('/autocheckin', 'PATCH', { expertChat: enabled })
          if (!alive.current) return
          if (r.ok) {
            onNotice?.({ kind: 'ok', text: enabled ? '专家模式对话任务已开启，每天到点自动领 +50 智点。' : '专家模式对话任务已关闭。' })
            await onReload?.()
          } else {
            onNotice?.({ kind: 'err', text: r.error ?? '保存失败' })
          }
        } catch (e) {
          if (alive.current) onNotice?.({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          if (alive.current) setToggling(false)
        }
      }

      const runNow = async () => {
        setRunning(true)
        try {
          const r = await api('/expert', 'POST', {})
          if (!alive.current) return
          if (r.ok && r.result?.claimed) {
            onNotice?.({ kind: 'ok', text: `专家对话完成，领取 +${r.result.reward} 智点` })
          } else if (r.ok && r.result?.skipped) {
            onNotice?.({ kind: 'info', text: `今天已完成（${r.result.reason ?? 'already'}），没有重复发对话` })
          } else {
            onNotice?.({ kind: 'err', text: r.result?.error ?? r.error ?? '执行失败' })
          }
          await onReload?.()
        } catch (e) {
          if (alive.current) onNotice?.({ kind: 'err', text: String(e.message ?? e) })
        } finally {
          if (alive.current) setRunning(false)
        }
      }

      const nextText = (() => {
        if (cfg.expertChat !== true) return null
        if (!state?.nextExpertAt) return null
        try {
          const t = new Date(state.nextExpertAt)
          const now = new Date()
          const sameDay = t.toDateString() === now.toDateString()
          const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
          return `${sameDay ? '今天' : '明天'} ${hm}`
        } catch {
          return null
        }
      })()

      const statusLine = (() => {
        if (rec?.ok && rec.claimed) {
          return { text: `今天已完成，+${rec.reward ?? 50} 智点${rec.cost != null ? `（本次对话扣 ${rec.cost}` + `${rec.via ? '，通道 ' + rec.via : ''}）` : rec.via ? `（通道 ${rec.via}）` : ''}`, tone: 'ok' }
        }
        if (rec?.ok && rec.already) return { text: `今天已完成（此前已领 +${rec.reward ?? 50}）`, tone: 'ok' }
        if (rec?.ok) return { text: '今天已完成', tone: 'ok' }
        if (rec && rec.ok === false) return { text: `上次没做成：${rec.error ?? '未知原因'}`, tone: 'err' }
        return {
          text: cfg.expertChat ? `今天还没做，${nextText ? nextText + ' ' : ''}自动执行（独立定时器）` : '今天还没做',
          tone: 'warn',
        }
      })()

      return h(
        'div',
        { className: 'dsm-lx-auto dsm-lx-expert' },
        h(
          'div',
          { className: 'dsm-lx-panel-head' },
          h('div', { className: 'dsm-lx-panel-title' }, '每日专家模式对话 +50'),
          h(
            'label',
            { className: 'dsm-lx-switch', title: '开启后每天到点自动用 Pro 模式发一句话并领取 +50 智点' },
            h('input', {
              type: 'checkbox',
              checked: cfg.expertChat === true,
              disabled: toggling || busy,
              onChange: (e) => toggle(e.target.checked),
            }),
            h('span', { className: `dsm-lx-switch-text ${cfg.expertChat ? 'on' : 'off'}` }, cfg.expertChat ? '已启用' : '已关闭'),
          ),
        ),
        h(
          'div',
          { className: 'dsm-lx-hint', style: { marginTop: '6px' } },
          '用专家模式（Pro 模式）发一句最短的话完成每日任务，再领 +50 智点。目前优先走纯 HTTP 云端专家（不需要本机灵犀客户端，约扣 1 智点）；HTTP 不可用或没点亮时才回退到本机 app-server RPC（需已装灵犀客户端，约扣 2 智点）。先领免费的签到，再花小钱换 +50。',
        ),
        h('div', { className: `dsm-lx-msg ${statusLine.tone}`, style: { marginTop: '10px' } }, statusLine.text),
        h(
          'div',
          { className: 'dsm-lx-actions' },
          h(
            'button',
            { className: 'dsm-lx-btn', onClick: runNow, disabled: running || busy, title: '立刻做一次专家对话并领取奖励' },
            running ? '执行中…（约 4~8 秒）' : '立即执行一次',
          ),
        ),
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
            let msg = '签到时间已更新。'
            if (typeof patch.enabled === 'boolean') {
              msg = patch.enabled ? '自动签到已开启，每天到点自动领智点。' : '自动签到已关闭。「立即签到」仍然可以手动领。'
            } else if (typeof patch.jitter === 'boolean') {
              msg = patch.jitter ? `随机浮动已开启（±${patch.jitterSec ?? 90} 秒内随机，且不早于当天 00:02:00）。` : '随机浮动已关闭，严格按基准时刻执行。'
            } else if (typeof patch.jitterSec === 'number') {
              msg = `随机浮动范围已改为 ±${patch.jitterSec} 秒。`
            } else if (typeof patch.expertHour === 'number' || typeof patch.expertMinute === 'number') {
              msg = '专家对话任务时间已更新（独立定时器，与签到互不影响）。'
            }
            onNotice?.({ kind: 'ok', text: msg })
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
      const nextExpertText = (() => {
        if (cfg.expertChat !== true) return '专家任务未启用'
        if (!d.nextExpertAt) return '—'
        try {
          const t = new Date(d.nextExpertAt)
          const now = new Date()
          const sameDay = t.toDateString() === now.toDateString()
          const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
          return sameDay ? `今天 ${hm}` : `明天 ${hm}`
        } catch {
          return '—'
        }
      })()
      const earliestText = `${String(Math.floor((cfg.jitter?.earliestMinute ?? 2) / 60)).padStart(2, '0')}:${String((cfg.jitter?.earliestMinute ?? 2) % 60).padStart(2, '0')}`
      const jitterOn = cfg.jitter?.jitterEnabled === true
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
        /**
         * 概览一行 + 排程控件一行（2026-12-24 收紧）：
         * 两个定时器（签到 / 专家对话）与随机浮动并排在一行里，不再各占一行。
         */
        h(
          'div',
          { className: 'dsm-lx-hint', style: { marginTop: '6px' } },
          cfg.enabled
            ? `下次：签到 ${nextText}` +
                (cfg.expertChat === true ? ` · 自动对话 ${nextExpertText}` : '') +
                (jitterOn ? `（浮动 ±${cfg.jitter.jitterSec} 秒，最早不早于当天 ${earliestText}）` : '')
            : cfg.expertChat === true
              ? `签到已关闭；下次专家对话 ${nextExpertText}` + (jitterOn ? `（浮动 ±${cfg.jitter.jitterSec} 秒）` : '')
              : '自动签到已关闭。想立刻领可以点下面的「立即签到」。',
        ),
        h(
          'div',
          { className: 'dsm-lx-sched' },
          cfg.enabled
            ? h(
                'span',
                { className: 'dsm-lx-sched-item', title: `自动签到每天的执行时间（独立定时器）；下次 ${nextText}` },
                h('span', { className: 'dsm-lx-sched-label' }, '签到'),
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
              )
            : null,
          cfg.expertChat === true
            ? h(
                'span',
                { className: 'dsm-lx-sched-item', title: `专家模式对话任务的执行时间（独立定时器）；下次 ${nextExpertText}` },
                h('span', { className: 'dsm-lx-sched-label' }, '自动对话'),
                h(
                  'select',
                  {
                    className: 'dsm-lx-select',
                    value: String(cfg.expertHour ?? 0),
                    disabled: busy,
                    onChange: (e) => saveConfig({ expertHour: Number(e.target.value) }),
                  },
                  ...Array.from({ length: 24 }, (_, i) =>
                    h('option', { key: `eh${i}`, value: String(i) }, String(i).padStart(2, '0')),
                  ),
                ),
                h('span', null, ':'),
                h(
                  'select',
                  {
                    className: 'dsm-lx-select',
                    value: String(cfg.expertMinute ?? 10),
                    disabled: busy,
                    onChange: (e) => saveConfig({ expertMinute: Number(e.target.value) }),
                  },
                  ...[0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map((m) =>
                    h('option', { key: `em${m}`, value: String(m) }, String(m).padStart(2, '0')),
                  ),
                ),
              )
            : null,
          h(
            'label',
            {
              className: 'dsm-lx-sched-item dsm-lx-switch',
              title: jitterOn
                ? `随机浮动已开：在基准 ±${cfg.jitter.jitterSec} 秒内随机一个当天固定时刻，最早不早于当天 ${earliestText}`
                : '随机浮动已关：严格按基准时刻执行',
            },
            h('input', {
              type: 'checkbox',
              checked: jitterOn,
              disabled: busy,
              onChange: (e) => saveConfig({ jitter: e.target.checked }),
            }),
            h('span', { className: `dsm-lx-switch-text ${jitterOn ? 'on' : 'off'}` }, jitterOn ? '浮动 开' : '浮动 关'),
          ),
          jitterOn
            ? h(
                'select',
                {
                  className: 'dsm-lx-select',
                  value: String(cfg.jitter?.jitterSec ?? 90),
                  disabled: busy,
                  onChange: (e) => saveConfig({ jitterSec: Number(e.target.value) }),
                  title: '随机浮动范围（±秒）',
                },
                ...[60, 90, 120].map((s) =>
                  h('option', { key: `js${s}`, value: String(s) }, `±${s}秒`),
                ),
              )
            : null,
        ),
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
        /**
         * 每日「专家模式对话」任务（成长计划 daily_expert_mode，+50 智点）。
         * 开关在 config.expertChat；手动按钮走 POST /expert。
         */
        h(ExpertChatBlock, { state: d, busy, onNotice, onReload: load }),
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

    /**
     * 本轮智点消耗（挂在 assistant 消息底部）。
     *
     * 数据来源：host 在每轮结束时把 `lingxiCredits` 注入 usage 事件，DSH 会把它
     * 原样存进 assistant 消息的 usage。这里和 workbuddy 的 TurnCreditReading
     * 一样，从 `useChat` 快照的节点列表里按 turn 汇总（0.3 的 `legacy.nodes` /
     * 0.4 的 `nodes.values()`，由 chatNodesOf 归一成同一形状）。
     *
     * 规则：
     * - 只有 assistant 节点、且有数值型 `usage.lingxiCredits` 才计入
     * - `lingxiCredits === null` → 这轮上游未计价（或查账失败），标「部分」
     * - 没有任何数值的轮次不显示（免费通道/未捕获）
     */
    /**
     * 聊天快照兼容层：DSH 0.3 与 0.4 的节点 / 轮次时间形状不同，这里统一成旧形状。
     *
     * - 0.3 及更早：`snapshot.legacy.nodes`（平铺数组）、`snapshot.legacy.turnTimings`
     *   （Map<turn, { startTime, endTime }>）。
     * - 0.4：`legacy` 被移除。节点在 `snapshot.nodes`（节点存储，`values()` 返回数组，
     *   每次变更换一个新数组引用）；assistant 节点 `kind: 'assistant-step'`，
     *   `data = { turn, step, time, usage, finalNode: { messageId, time, usage, interrupted } }`。
     *   轮次时间在 `snapshot.timeline.turns`（Map<turn, { turn, start: event, end: event, ... }>，
     *   `start.time` 即用户提问那一刻）。
     *
     * 归一结果按原始数组 / 原始节点缓存，保证同一快照重复读取得到同一引用，
     * 满足 useChat 选择器的引用稳定要求。
     */
    const EMPTY_CHAT_NODES = []
    const chatNodesCache = new WeakMap()
    const chatNodeCache = new WeakMap()

    function normalizeChatNode040(raw) {
      if (!raw || typeof raw !== 'object') return null
      const hit = chatNodeCache.get(raw)
      if (hit !== undefined) return hit
      let node = null
      if (raw.kind === 'assistant-step') {
        const data = raw.data
        if (data && typeof data === 'object') {
          const finalNode = data.finalNode && typeof data.finalNode === 'object' ? data.finalNode : undefined
          const usage = data.usage !== undefined ? data.usage : finalNode?.usage
          const messageId = typeof finalNode?.messageId === 'string' ? finalNode.messageId : undefined
          const time = typeof finalNode?.time === 'number' ? finalNode.time : typeof data.time === 'number' ? data.time : undefined
          node = {
            kind: 'assistant',
            messageId,
            turn: typeof data.turn === 'number' ? data.turn : undefined,
            time,
            usage,
            interrupted: finalNode?.interrupted === true || data.status === 'interrupted',
          }
        }
      } else {
        const loc = raw.location
        const turnObj = loc && loc.turn && typeof loc.turn === 'object' ? loc.turn : undefined
        const turn = turnObj && typeof turnObj.turn === 'number' ? turnObj.turn : undefined
        const time =
          raw.data && typeof raw.data.time === 'number'
            ? raw.data.time
            : turnObj && turnObj.start && typeof turnObj.start.time === 'number'
              ? turnObj.start.time
              : undefined
        if (typeof turn === 'number') node = { kind: typeof raw.kind === 'string' ? raw.kind : 'unknown', turn, time }
      }
      chatNodeCache.set(raw, node)
      return node
    }

    function chatNodesOf(snapshot) {
      if (!snapshot) return EMPTY_CHAT_NODES
      const legacy = snapshot.legacy
      if (legacy && Array.isArray(legacy.nodes)) return legacy.nodes
      const store = snapshot.nodes
      if (!store) return EMPTY_CHAT_NODES
      let rawList
      if (Array.isArray(store)) rawList = store
      else if (typeof store.values === 'function') rawList = store.values()
      else if (typeof store[Symbol.iterator] === 'function') rawList = Array.from(store.values())
      if (!Array.isArray(rawList)) return EMPTY_CHAT_NODES
      const cached = chatNodesCache.get(rawList)
      if (cached !== undefined) return cached
      const out = []
      for (const raw of rawList) out.push(normalizeChatNode040(raw))
      chatNodesCache.set(rawList, out)
      return out
    }

    const turnTimingsCache = new WeakMap()

    function turnTimingsOf(snapshot) {
      if (!snapshot) return undefined
      const legacy = snapshot.legacy
      if (legacy && legacy.turnTimings) return legacy.turnTimings
      const timeline = snapshot.timeline
      if (!timeline || !timeline.turns) return undefined
      const cached = turnTimingsCache.get(timeline)
      if (cached !== undefined) return cached
      const map = new Map()
      const turns = timeline.turns
      if (typeof turns.forEach === 'function') {
        turns.forEach((t, key) => {
          if (!t || typeof t !== 'object') return
          const startTime = t.start && typeof t.start.time === 'number' ? t.start.time : undefined
          if (typeof startTime !== 'number') return
          const endTime = t.end && typeof t.end.time === 'number' ? t.end.time : undefined
          map.set(typeof t.turn === 'number' ? t.turn : key, { startTime, endTime })
        })
      }
      turnTimingsCache.set(timeline, map)
      return map
    }

    const turnCreditIndexes = new WeakMap()

    /**
     * 每轮结算状态：'lingxiCreditRef' → 对账结果（约 10 分钟后账单可见时由宿主写入）。
     *
     * 宿主按需从 '/credit-turns?refs=' 读本地对账文件（只读 GET，不打上游）。
     * 组件挂载后若本轮还有未结算的 ref 会定时重查，结算后数字自动换成
     * 账单权威值（并发估算的「约 N」变成精确的「N」）。
     */
    const creditSettlement = { byRef: {}, internalBySession: {}, sessions: new Map(), listeners: new Set(), timer: null, inFlight: false, activeRefs: new Map() }
    const SETTLE_POLL_MS = 15000
    /** 超过这么久还没结算就不再轮询（宿主侧最长对账约 45 分钟 + 余量） */
    const SETTLE_POLL_MAX_AGE_MS = 60 * 60_000
    /** 会话首次出现/新轮结束后的“宽限期”：这期间持续查该会话的内部调用（标题/时间线可能在轮末才落账） */
    const SESSION_POLL_GRACE_MS = 30_000
    /** 归到某一轮的宿主内部调用：按开始时间落在这一轮 [startedAt, next.startedAt) 内 */
    function internalForTurn(all, startedAt, nextStartedAt) {
      if (!Array.isArray(all) || all.length === 0 || typeof startedAt !== 'number') return []
      return all.filter((x) => {
        if (!x || typeof x.startedAt !== 'number') return false
        if (x.startedAt < startedAt) return false
        if (typeof nextStartedAt === 'number' && x.startedAt >= nextStartedAt) return false
        return true
      })
    }

    /** 把一批“内部调用”归一成对账状态节点的形状（同一 ref 共享一份） */
    function normalizeInternal(list) {
      const out = []
      if (!Array.isArray(list)) return out
      for (const x of list) {
        if (!x || typeof x.ref !== 'string' || !x.ref) continue
        out.push({
          ref: x.ref,
          purpose: typeof x.purpose === 'string' ? x.purpose : '',
          startedAt: typeof x.startedAt === 'number' ? x.startedAt : 0,
          settled: x.settled === true,
          credits: typeof x.credits === 'number' ? x.credits : null,
          gaveUp: x.gaveUp === true,
          live: typeof x.live === 'number' ? x.live : null,
          estimated: x.estimated === true,
        })
      }
      return out
    }

    /** 内部调用的对账状态从服务端快照合并进 byRef（同一 ref 只更新已有字段） */
    function absorbInternal(hostSessionId, list) {
      const prevList = creditSettlement.internalBySession[hostSessionId] ?? []
      const byRef = new Map(prevList.map((x) => [x.ref, x]))
      let changed = false
      let touched = false
      for (const x of normalizeInternal(list)) {
        touched = true
        const prev = byRef.get(x.ref)
        if (!prev || prev.settled !== x.settled || prev.credits !== x.credits || prev.gaveUp !== x.gaveUp || prev.live !== x.live || prev.estimated !== x.estimated) {
          byRef.set(x.ref, { ...prev, ...x })
          changed = true
        }
      }
      if (changed) creditSettlement.internalBySession[hostSessionId] = [...byRef.values()].sort((a, b) => a.startedAt - b.startedAt)
      // 已拉过且为空也要记下来（表示这个会话当前没有内部调用），否则会被误判为“还没拉过”
      else if (!touched && creditSettlement.internalBySession[hostSessionId] === undefined) {
        creditSettlement.internalBySession[hostSessionId] = []
        changed = true
      }
      return changed
    }

    function creditRefsNeedingPoll(refs) {
      const now = Date.now()
      for (const r of refs) {
        const first = creditSettlement.activeRefs.get(r)
        if (first !== undefined && now - first > SETTLE_POLL_MAX_AGE_MS) creditSettlement.activeRefs.delete(r)
      }
      return refs.filter((r) => {
        if (!creditSettlement.activeRefs.has(r)) return false
        const s = creditSettlement.byRef[r]
        return s === undefined || (!s.settled && !s.gaveUp)
      })
    }

    async function pollCreditSettlement(refs, hostSessionId) {
      const want = creditRefsNeedingPoll(refs)
      const hasSession = typeof hostSessionId === 'string' && hostSessionId.length > 0
      if (want.length === 0 && !hasSession) return
      if (creditSettlement.inFlight) return
      creditSettlement.inFlight = true
      try {
        let url = '/credit-turns?refs=' + encodeURIComponent(want.join(','))
        if (hasSession) url += '&session=' + encodeURIComponent(hostSessionId)
        const body = await api(url)
        if (body && body.ok) {
          let changed = false
          const items = body.items && typeof body.items === 'object' ? body.items : {}
          for (const [ref, item] of Object.entries(items)) {
            const prev = creditSettlement.byRef[ref]
            const next = {
              settled: item && item.settled === true,
              credits: item && typeof item.credits === 'number' ? item.credits : null,
              gaveUp: item && item.gaveUp === true,
            }
            if (!prev || prev.settled !== next.settled || prev.credits !== next.credits || prev.gaveUp !== next.gaveUp) {
              creditSettlement.byRef[ref] = next
              changed = true
            }
          }
          if (hasSession && absorbInternal(hostSessionId, body.internal)) changed = true
          if (changed) for (const fn of creditSettlement.listeners) fn()
        }
      } catch {
        /* 网络失败：下次轮询再说 */
      } finally {
        creditSettlement.inFlight = false
      }
    }

    /** 这个宿主会话是否还需要轮询：宽限期内一直查（内部调用可能晚几秒才落账）；宽限期后只在有未结算项时继续 */
    function creditSessionNeedsPoll(hostSessionId) {
      const seen = creditSettlement.sessions.get(hostSessionId)
      if (seen === undefined) return false
      const age = Date.now() - seen
      if (age > SETTLE_POLL_MAX_AGE_MS) return false
      if (age < SESSION_POLL_GRACE_MS) return true
      const list = creditSettlement.internalBySession[hostSessionId] ?? []
      return list.some((x) => !x.settled && !x.gaveUp)
    }

    function scheduleCreditSettlementPoll(refs, hostSessionId) {
      const wanted = Array.isArray(refs) ? refs.filter((r) => typeof r === 'string' && r) : []
      const hasSession = typeof hostSessionId === 'string' && hostSessionId.length > 0
      if (wanted.length === 0 && !hasSession) return
      const firstSeen = Date.now()
      let fresh = false
      for (const r of wanted) if (!creditSettlement.activeRefs.has(r)) { creditSettlement.activeRefs.set(r, firstSeen); fresh = true }
      // 会话首次出现、或这轮出现了新的 ref（新一轮结束）→ 重新开始宽限期：
      // 此刻发起/刚落账的内部调用（标题、时间线…）要能在接下来的轮询里被取到
      if (hasSession && (!creditSettlement.sessions.has(hostSessionId) || fresh)) creditSettlement.sessions.set(hostSessionId, firstSeen)
      if (creditSettlement.timer) return
      const tick = async () => {
        const need = creditRefsNeedingPoll([...creditSettlement.activeRefs.keys()])
        const sessions = [...creditSettlement.sessions.keys()].filter(creditSessionNeedsPoll)
        // 宽限期外、已无未结算项的会话：从轮询表里摘掉
        for (const sid of [...creditSettlement.sessions.keys()]) if (!creditSessionNeedsPoll(sid)) creditSettlement.sessions.delete(sid)
        if (need.length === 0 && sessions.length === 0) {
          clearInterval(creditSettlement.timer)
          creditSettlement.timer = null
          return
        }
        let first = true
        for (const sid of sessions.slice(0, 8)) {
          await pollCreditSettlement(first ? need : [], sid)
          first = false
        }
        if (first && need.length > 0) await pollCreditSettlement(need)
      }
      creditSettlement.timer = setInterval(() => void tick(), SETTLE_POLL_MS)
      void pollCreditSettlement(wanted, hasSession ? hostSessionId : undefined)
    }

    /**
     * 一轮里每条 assistant 消息的智点（结构化解析，按 nodes 缓存）。
     *
     * 每个 assistant 节点带：
     * - 'usage.lingxiCredits'：实时值（余额差计量；并发时可能是估算，标记
     *   'lingxiCreditEstimated'）；null/缺失 = 实时没测出来
     * - 'usage.lingxiCreditRef'：本轮关联 id，用来向宿主要账单权威值
     *
     * 结构：Map(messageId → { steps: [{live, ref, estimated}], refs: [] })
     */
    function turnCreditsForMessage(nodes, messageId) {
      let index = turnCreditIndexes.get(nodes)
      if (index === undefined) {
        index = new Map()
        const turns = new Map()
        const turnTimes = new Map()
        for (const value of nodes) {
          if (typeof value !== 'object' || value === null) continue
          const { kind, messageId: mid, turn, usage, interrupted } = value
          if (typeof turn !== 'number') continue
          // 记录每一轮的起止时间（所有节点都有 time；首条用户消息最早）。
          // 宿主内部调用（标题/时间线/压缩…）按开始时间落到对应轮次。
          if (typeof value.time === 'number' && Number.isFinite(value.time)) {
            const w = turnTimes.get(turn) ?? { start: value.time, end: value.time }
            if (value.time < w.start) w.start = value.time
            if (value.time > w.end) w.end = value.time
            turnTimes.set(turn, w)
          }
          if (kind !== 'assistant') continue
          let credits = turns.get(turn)
          if (credits === undefined) {
            credits = { turn, steps: [], refs: [] }
            turns.set(turn, credits)
          }
          if (typeof mid === 'string') {
            if (index.has(mid)) continue
            index.set(mid, credits)
          }
          const amount = usage?.lingxiCredits
          const ref = typeof usage?.lingxiCreditRef === 'string' && usage.lingxiCreditRef ? usage.lingxiCreditRef : null
          if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) {
            const estimated = usage?.lingxiCreditEstimated === true
            credits.steps.push({ live: amount, ref, estimated, interrupted: interrupted === true })
            if (ref) credits.refs.push(ref)
          } else if (amount === null || (amount === undefined && ref !== null)) {
            // 实时没测出来（或上游调用未捕获透传）→ 待结算（有 ref）/ 未计价（无 ref）
            credits.steps.push({ live: null, ref, estimated: false, interrupted: interrupted === true })
            if (ref) credits.refs.push(ref)
          }
        }
        // 每轮的窗口：[本轮开始, 下一轮开始)；最后一轮到 Infinity
        const starts = [...turnTimes.entries()].map(([t, w]) => ({ t, start: w.start })).sort((a, b) => a.start - b.start)
        for (const [t, credits] of turns) {
          const w = turnTimes.get(t)
          credits.startedAt = w ? w.start : undefined
          const i = starts.findIndex((s) => s.t === t)
          credits.nextStartedAt = i >= 0 && i + 1 < starts.length ? starts[i + 1].start : undefined
        }
        turnCreditIndexes.set(nodes, index)
      }
      return index.get(messageId)
    }

    /**
     * 某一轮的时间窗口 [start, next)：优先取 timeline 的 turnTimings（turn/start 的时刻，
     * 早于第一个 assistant 节点）；缺失时退回 nodes 推出来的 startedAt/nextStartedAt。
     */
    function turnWindowFor(turn, turnTimings) {
      let start = typeof turn?.startedAt === 'number' ? turn.startedAt : undefined
      let next = typeof turn?.nextStartedAt === 'number' ? turn.nextStartedAt : undefined
      if (turnTimings && typeof turnTimings.get === 'function' && typeof turn?.turn === 'number') {
        const w = turnTimings.get(turn.turn)
        if (w && typeof w.startTime === 'number') {
          start = w.startTime
          next = undefined
          for (const [k, v] of turnTimings) {
            if (k === turn.turn || !v || typeof v.startTime !== 'number') continue
            if (v.startTime > start && (next === undefined || v.startTime < next)) next = v.startTime
          }
        }
      }
      return { start, next }
    }

    /**
     * 按当前对账状态汇总一轮：已结算步骤用账单权威值，未结算用实时值。
     *
     * 汇总范围 = 这轮的全部对话步骤 + 开始时间落在这轮窗口内的宿主内部调用
     * （标题生成、时间线报告、压缩摘要…）。内部调用同样从余额里真扣智点，
     * 旧版把它们排除在外会让页脚少算整轮真实开销（实测 29 步 97 + 内部 16 = 113）。
     *
     * - `amount`：当前能显示的总数（已结算=账单值；未结算=实时值；实时为 null 的不计）
     * - `showEstimate`：有「并发估算且尚未结算」的项 → 显示「约」
     * - `waiting`：实时没测出来、且还有机会由账单补上的对话步骤数
     * - `unpriced`：实时没测出来、也没有 ref 可对账的对话步骤数
     * - `internalAmount` / `internalCount` / `internalWaiting` / `internalUnpriced`：内部调用部分
     * @returns {{amount:number, showEstimate:boolean, waiting:number, unpriced:number, stepsAmount:number, internalAmount:number, internalCount:number, internalWaiting:number, internalUnpriced:number}}
     */
    function creditSummaryFor(turn, internalList) {
      let stepsAmount = 0
      let showEstimate = false
      let waiting = 0
      let unpriced = 0
      for (const s of turn.steps) {
        const st = s.ref ? creditSettlement.byRef[s.ref] : undefined
        if (st && st.settled && typeof st.credits === 'number') {
          stepsAmount += st.credits
          continue
        }
        if (s.live === null) {
          if (s.ref && !(st && st.gaveUp)) waiting++
          else unpriced++
          continue
        }
        stepsAmount += s.live
        if (s.estimated) showEstimate = true
      }
      // 内部调用：按开始时间落到这一轮
      let internalAmount = 0
      let internalCount = 0
      let internalWaiting = 0
      let internalUnpriced = 0
      for (const x of Array.isArray(internalList) ? internalList : []) {
        if (!x) continue
        if (x.settled && typeof x.credits === 'number') {
          internalAmount += x.credits
          internalCount++
          continue
        }
        if (x.gaveUp) {
          if (typeof x.live === 'number') {
            internalAmount += x.live
            internalCount++
          } else internalUnpriced++
          continue
        }
        if (typeof x.live === 'number') {
          internalAmount += x.live
          internalCount++
          if (x.estimated) showEstimate = true
        } else {
          internalWaiting++
        }
      }
      return {
        amount: stepsAmount + internalAmount,
        showEstimate,
        waiting,
        unpriced,
        stepsAmount,
        internalAmount,
        internalCount,
        internalWaiting,
        internalUnpriced,
      }
    }

    const creditNumberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 })

    /**
     * 最近一轮带灵犀智点消耗的对话（按 nodes 数组缓存，同一 nodes → 同一引用）。
     *
     * 从末尾的 assistant 节点往前找，取第一个 `steps.length > 0` 的轮次 ——
     * 也就是「最后一次用了灵犀模型的那一轮」。给输入框贴士弹层显示「最近一轮消耗」用，
     * 和消息底部的「灵犀 · 本轮消耗」共用 turnCreditsForMessage / creditSummaryFor。
     */
    const latestTurnByNodes = new WeakMap()
    function latestTurnForCredits(nodes) {
      if (!Array.isArray(nodes)) return undefined
      if (latestTurnByNodes.has(nodes)) return latestTurnByNodes.get(nodes)
      let found
      // 0.4 的节点存储 values() 不保证按轮次排序，按 turn 号取最大的一轮（0.3 平铺数组同样适用）
      for (const n of nodes) {
        if (!n || n.kind !== 'assistant' || typeof n.messageId !== 'string') continue
        const t = turnCreditsForMessage(nodes, n.messageId)
        if (t && t.steps.length > 0 && (found === undefined || t.turn > found.turn)) found = t
      }
      latestTurnByNodes.set(nodes, found)
      return found
    }

    /** 外层只在宿主提供了 useChat 时渲染内层（避免老宿主没有 Chat reader 时崩）。 */
    function TurnCredits(props) {
      if (typeof props.useChat !== 'function' || props.messageId === undefined) return null
      return h(TurnCreditReading, props)
    }

    function TurnCreditReading({ useChat, messageId, sessionId }) {
      ensureStyle()
      const hostSessionId = typeof sessionId === 'string' && sessionId ? sessionId : ''
      // 订阅聊天快照：返回缓存的一轮结构化数据（nodes 变了 => 新对象 => 重渲染）
      const turn = useChat((snapshot) => {
        const nodes = chatNodesOf(snapshot)
        return turnCreditsForMessage(nodes, messageId)
      })
      // timeline 的每轮起止时间（turn/start 时刻）：内部调用按它归到发起它的那一轮
      const turnTimings = useChat((snapshot) => turnTimingsOf(snapshot))
      // 对账结果到达时递增，强制重算显示值（结算值不经过聊天快照）
      const [, bump] = react.useState(0)

      react.useEffect(() => {
        const bumpFn = () => bump((n) => n + 1)
        creditSettlement.listeners.add(bumpFn)
        return () => {
          creditSettlement.listeners.delete(bumpFn)
        }
      }, [])

      // 本轮的关联 id 拼成稳定字符串，作为 effect 依赖
      const refsKey = turn && turn.refs.length > 0 ? turn.refs.join(',') : ''
      react.useEffect(() => {
        if (refsKey || hostSessionId) scheduleCreditSettlementPoll(refsKey ? refsKey.split(',') : [], hostSessionId || undefined)
      }, [refsKey, hostSessionId])

      if (turn === undefined || turn.steps.length === 0) return null
      // 开始时间落在这一轮窗口内的宿主内部调用（标题生成 / 时间线报告 / 压缩摘要…）
      // 兜底窗口（没有 timeline.turnTimings 时用）：assistant 节点里最早的时间 → 下一轮最早时间。
      // 优先用 turnTimings（0.3 的 legacy.turnTimings / 0.4 的 timeline.turns）里 turn/start 的时间（它在用户提问那一刻，
      // 比第一个 assistant 节点更早——标题生成常常在两者之间就已发起）。
      const window = turnWindowFor(turn, turnTimings)
      const startedAt = window.start
      const nextStartedAt = window.next
      const internal = hostSessionId
        ? internalForTurn(creditSettlement.internalBySession[hostSessionId], startedAt, nextStartedAt)
        : []
      const s = creditSummaryFor(turn, internal)
      // 老会话 / 未捕获的轮次：只有「未计价」没有数值，不显示
      if (s.amount === 0 && s.waiting === 0 && s.internalWaiting === 0) return null
      const amount = s.amount > 0 && s.amount < 0.001
        ? '<0.001'
        : creditNumberFormat.format(Math.round(s.amount * 1000) / 1000)
      const prefix = s.showEstimate ? '约 ' : ''
      const extra = []
      if (s.internalCount > 0) extra.push('含 ' + s.internalCount + ' 次内部调用 ' + creditNumberFormat.format(Math.round(s.internalAmount * 1000) / 1000) + ' 智点')
      if (s.internalWaiting > 0) extra.push(s.internalWaiting + ' 次内部调用待结算')
      if (s.internalUnpriced > 0) extra.push(s.internalUnpriced + ' 次内部调用未计价')
      const tail = extra.length > 0 ? '（' + extra.join('，') + '）' : ''
      let label
      if (s.waiting > 0) {
        label = '灵犀 · 本轮已计入 ' + prefix + amount + ' 智点（' + s.waiting + ' 步账单待结算）' + tail
      } else if (s.showEstimate) {
        label = '灵犀 · 本轮消耗 约 ' + amount + ' 智点（并发估算，稍后按账单校正）' + tail
      } else if (s.unpriced > 0) {
        label = '灵犀 · 本轮已计入 ' + amount + ' 智点（' + s.unpriced + ' 步未计价）' + tail
      } else {
        label = '灵犀 · 本轮消耗 ' + amount + ' 智点' + tail
      }
      return h(
        'span',
        {
          className: 'dsm-lx-turn-credits',
          title: '灵犀智点消耗：实时值来自余额差；并发估算值约 10 分钟后按官方账单校正；含本轮发起期间宿主内部调用（标题生成、时间线报告等）的扣费',
        },
        label,
      )
    }

    function CreditsChip({ useProjection, useChat, sessionId }) {
      ensureStyle()
      const [state, setState] = react.useState({ kind: 'loading' })
      const [open, setOpen] = react.useState(false)
      const [pos, setPos] = react.useState({ left: 0, bottom: 0 })
      const [busy, setBusy] = react.useState(false)
      // 结算结果/聊天进度变化时强制重算弹层里的「最近一轮消耗」
      const [, bumpCreditView] = react.useState(0)
      const anchorRef = react.useRef(null)
      const popRef = react.useRef(null)
      const alive = react.useRef(true)

      /**
       * 智点贴士的显示模式。
       *
       * 三档：off / always / lingxiOnly（默认）。
       *
       * 从服务端读而不是从 props 传：这个值是「用户偏好」，和当前对话无关，
       * 而且要在贴士组件自己这一层决定显不显示（隐藏时返回 null 即可，
       * 不像 sidebar.panellist 那样涉及 slot 注册）。
       */
      const [chipMode, setChipMode] = react.useState({ kind: 'loading' })

      /**
       * 当前选中的模型 provider。
       *
       * `useProjection` 是 DSH 对所有 session-scope slot 自动注入的 hook
       * （见 SessionStandardProps）。用 `?.` 是因为老版本宿主可能没有 ——
       * 拿不到时下面的判断会退化成「显示」，宁可多显示也不要误隐藏。
       *
       * `modelSelection` 投影的形状：
       *   { next?: { provider, model }, lastUsed?: { provider, model } }
       *
       * 用 next 优先（即将生效的选择），没有则用 lastUsed（上次用的）。
       */
      const modelSelection = (() => {
        try {
          const projected = useProjection?.('modelSelection')
          const sel = projected?.next ?? projected?.lastUsed
          return typeof sel?.provider === 'string' ? sel : null
        } catch {
          return null
        }
      })()

      /** 当前 provider 是不是灵犀的三个之一（lingxi / lingxi-http / lingxi-rpc） */
      const isLingxiModel = modelSelection !== null && modelSelection.provider.startsWith('lingxi')

      /**
       * 当前对话的宿主会话 id：用来把宿主内部调用（标题/时间线…）归到对应轮次。
       * `conversation.input.left` 是 session 作用域的 list slot，standardProps 带 sessionId。
       */
      const hostSessionId = typeof sessionId === 'string' && sessionId ? sessionId : ''

      /**
       * 实时订阅聊天快照（2026-12-24 修「贴士显示不及时」）：
       * - `latestTurn`：最近一轮带灵犀智点的消耗汇总（弹层里显示「本轮消耗」）
       * - `turnTimings`：每轮起止时间（内部调用归属）
       * 选择器返回值必须是稳定引用（同一 nodes 数组 → 同一个缓存对象），否则会无限重渲染。
       */
      const latestTurn = typeof useChat === 'function'
        ? useChat((snapshot) => {
            const nodes = chatNodesOf(snapshot)
            return nodes.length === 0 ? undefined : latestTurnForCredits(nodes)
          })
        : undefined
      const turnTimings = typeof useChat === 'function'
        ? useChat((snapshot) => turnTimingsOf(snapshot))
        : undefined

      /**
       * 聊天进度信号（轻量，O(末尾 8 个节点)）：每落定一个新节点长度就变。
       * 用它感知「这一轮里刚有 assistant 消息落定」，从而去抖后刷新余额 ——
       * 上游在流结束后约 100ms 就扣费了，不必等 3 分钟的定时器。
       */
      const chatProgress = typeof useChat === 'function'
        ? useChat((snapshot) => {
            const nodes = chatNodesOf(snapshot)
            if (!Array.isArray(nodes) || nodes.length === 0) return ''
            let tail = ''
            for (let i = nodes.length - 1, k = 0; i >= 0 && k < 8; i--, k++) {
              const n = nodes[i]
              if (!n || n.kind !== 'assistant') continue
              const u = n.usage
              tail = `${n.time ?? ''}:${typeof u?.lingxiCredits === 'number' ? u.lingxiCredits : ''}:${typeof u?.lingxiCreditRef === 'string' ? u.lingxiCreditRef : ''}`
              break
            }
            return `${nodes.length}|${tail}`
          })
        : ''

      react.useEffect(() => {
        let cancelled = false

        /**
         * 拉一次显示模式。
         *
         * 抽成函数是为了两处复用：首次挂载时调一次，以及收到「模式变了」
         * 的广播时再调一次。
         */
        const reloadMode = async () => {
          try {
            const r = await api('/credits-chip')
            if (cancelled) return
            if (r.ok) setChipMode({ kind: 'ready', mode: r.creditsChipMode })
            else setChipMode({ kind: 'ready', mode: 'lingxiOnly' })
          } catch {
            if (!cancelled) setChipMode({ kind: 'ready', mode: 'lingxiOnly' })
          }
        }

        void reloadMode()

        /**
         * 订阅广播：设置卡片改完模式后调 chipModeRef，这里收到就重读 ——
         * 不用刷新页面，贴士立刻按新规则显隐。
         */
        chipModeListeners.add(reloadMode)

        return () => {
          cancelled = true
          chipModeListeners.delete(reloadMode)
        }
      }, [])

      /**
       * 是否应该显示。
       *
       * - 还在读设置 → 不显示（避免闪一下再消失）
       * - off → 不显示
       * - always → 显示
       * - lingxiOnly → 只在当前是灵犀模型时显示；拿不到模型信息时显示（保守）
       */
      const chipVisible = (() => {
        if (chipMode.kind !== 'ready') return false
        if (chipMode.mode === 'off') return false
        if (chipMode.mode === 'always') return true
        // lingxiOnly：modelSelection 为 null 说明宿主不支持 useProjection，
        // 这种情况按「显示」处理 —— 无法判断就不要误隐藏
        if (modelSelection === null) return true
        return isLingxiModel
      })()

      react.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      // 对账结果 / 内部调用列表到达时重算弹层里的消耗（和消息底部用同一套结算数据）
      react.useEffect(() => {
        const fn = () => bumpCreditView((n) => n + 1)
        creditSettlement.listeners.add(fn)
        return () => {
          creditSettlement.listeners.delete(fn)
        }
      }, [])

      // 最近一轮的关联 id：确保结算轮询在跑（即使消息底部组件未挂载，内部调用也能被拉回来）
      const latestRefsKey = latestTurn && latestTurn.refs.length > 0 ? latestTurn.refs.join(',') : ''
      react.useEffect(() => {
        if (latestRefsKey || hostSessionId) {
          scheduleCreditSettlementPoll(latestRefsKey ? latestRefsKey.split(',') : [], hostSessionId || undefined)
        }
      }, [latestRefsKey, hostSessionId])

      const load = react.useCallback(async (silent) => {
        const isSilent = silent === true
        if (!isSilent) setBusy(true)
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
          if (alive.current && !isSilent) setBusy(false)
        }
      }, [])

      /**
       * 拉余额 + 定时轮询。
       *
       * ## 为什么不显示时不跑
       *
       * 贴士隐藏时（模式为 off，或 lingxiOnly 且当前不是灵犀模型），
       * 组件仍然挂载着 —— 如果照旧每 3 分钟打一次 /balance，就是纯浪费：
       * 用户看不到那个数字，而每次请求都要带 cookie 去上游换余额。
       *
       * 所以把 chipVisible 纳入依赖：隐藏时 effect 直接返回，已有的定时器
       * 被清理函数干掉；重新显示时再起一轮。
       *
       * 这个优化来自 PR #1（Simon404Error）—— 他的做法更彻底（隐藏时组件
       * 根本不挂载），但那要把显隐判断提到外层组件。这里用依赖守卫达到同样
       * 效果，改动面更小，也不影响现有的 chipVisible 语义。
       */
      react.useEffect(() => {
        if (!chipVisible) return undefined
        load()
        // 常驻时每 60 秒静默刷新一次（兜底：别处消费 / 定时任务领奖；原来 3 分钟太长）
        const timer = setInterval(() => {
          if (alive.current) load(true)
        }, 60000)
        return () => clearInterval(timer)
      }, [load, chipVisible])

      /**
       * 聊天里刚有节点落定 → 去抖 0.9 秒后静默拉一次余额。
       * 只认「相对首次看到时的变化」：挂载时已有的历史节点不重复触发（首次 load 已覆盖）。
       */
      const lastSeenProgress = react.useRef(null)
      react.useEffect(() => {
        if (!chipVisible) return undefined
        // 第一次评估（可能是空会话 ''）：只记基线，不刷新 —— 挂载时的那次 load() 已覆盖当前状态
        if (lastSeenProgress.current === null) {
          lastSeenProgress.current = chatProgress
          return undefined
        }
        if (lastSeenProgress.current === chatProgress) return undefined
        lastSeenProgress.current = chatProgress
        // 上游扣费约在流结束后 ~100ms 落账；稍等一下再拉，保证余额已经减下去
        const timer = setTimeout(() => {
          if (alive.current) load(true)
        }, 900)
        return () => clearTimeout(timer)
      }, [chatProgress, chipVisible, load])

      /**
       * 浮层开着时每 8 秒静默刷新一次：外部消费 / 自动任务领奖也会在弹层里及时动。
       * 打开的那一刻另有一次非静默刷新（见 chip 的 onClick），立即给出最新数字。
       */
      react.useEffect(() => {
        if (!open) return undefined
        const timer = setInterval(() => {
          if (alive.current) load(true)
        }, 8000)
        return () => clearInterval(timer)
      }, [open, load])

      // 切回 DSH 窗口（刚从灵犀客户端/网页消费完回来）时静默刷新一次
      react.useEffect(() => {
        if (!chipVisible) return undefined
        const onWake = () => {
          if (typeof document !== 'undefined' && document.hidden) return
          if (alive.current) load(true)
        }
        window.addEventListener('focus', onWake)
        document.addEventListener('visibilitychange', onWake)
        return () => {
          window.removeEventListener('focus', onWake)
          document.removeEventListener('visibilitychange', onWake)
        }
      }, [load, chipVisible])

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
        // 贴士主打「智点」：点「详细设置」直接落到智点分区（上次记住的 tab 让位于这次明确跳转）
        try { requestSettingsTab('credits') } catch {}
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

      /**
       * 模式不允许显示时直接返回 null。
       *
       * 放在所有派生值计算之前 —— 隐藏时连那些计算都不该跑。
       */
      if (!chipVisible) return null

      const expiringSoon =
        state.kind === 'ok' && typeof state.expiry === 'number' && state.expiry >= 0 && state.expiry <= 7
      const accountLabel =
        state.kind === 'ok' && (state.nickname || state.uid)
          ? state.nickname
            ? state.nickname + '（uid ' + state.uid + '）'
            : 'uid ' + state.uid
          : null

      /**
       * 弹层里的「最近一轮消耗」（2026-12-24 新增）：
       * 和消息底部「灵犀 · 本轮消耗」同一套账 —— 已结算用账单值、未结算用实时值；
       * 内部调用（标题/时间线…）按发起时间归到那一轮并计入。随聊天快照 + 对账结果实时重算。
       */
      const turnSpendText = (() => {
        if (!latestTurn) return null
        const w = turnWindowFor(latestTurn, turnTimings)
        const internals = hostSessionId
          ? internalForTurn(creditSettlement.internalBySession[hostSessionId], w.start, w.next)
          : []
        const s = creditSummaryFor(latestTurn, internals)
        if (s.amount === 0 && s.waiting === 0 && s.internalWaiting === 0) return null
        const fmtAmt = (n) => (n > 0 && n < 0.001 ? '<0.001' : creditNumberFormat.format(Math.round(n * 1000) / 1000))
        const prefix = s.showEstimate ? '约 ' : ''
        let main
        if (s.waiting > 0) main = '已计入 ' + prefix + fmtAmt(s.amount) + ' 智点'
        else if (s.showEstimate) main = '约 ' + fmtAmt(s.amount) + ' 智点'
        else if (s.unpriced > 0) main = '已计入 ' + fmtAmt(s.amount) + ' 智点'
        else main = fmtAmt(s.amount) + ' 智点'
        const extra = []
        if (s.internalCount > 0) extra.push('含 ' + s.internalCount + ' 次内部调用 ' + fmtAmt(s.internalAmount) + ' 智点')
        if (s.internalWaiting > 0) extra.push(s.internalWaiting + ' 次内部调用待结算')
        if (s.internalUnpriced > 0) extra.push(s.internalUnpriced + ' 次内部调用未计价')
        if (s.waiting > 0) extra.push(s.waiting + ' 步账单待结算')
        if (s.unpriced > 0) extra.push(s.unpriced + ' 步未计价')
        return main + (extra.length > 0 ? '（' + extra.join('，') + '）' : '')
      })()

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
              ? '灵犀智点 ' + state.total + '，点击查看详情（打开时自动刷新）'
              : state.kind === 'off'
                ? '智点余额读取失败（' + (state.reason || '未知') + '），点击查看'
                : '正在读取智点余额…',
          onClick: () => {
            const next = !open
            setOpen(next)
            // 点开时立刻拉一次最新余额（非静默：按钮区显示「刷新中…」）——
            // 之前只切换显示、不重新拉，弹层可能展示最多 3 分钟前的旧数字和旧「刷新于」
            if (next) void load()
          },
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
      // 最近一轮灵犀消耗（实时随聊天快照/对账结果更新；没有灵犀对话记录时不显示这一行）
      if (turnSpendText) {
        rows.push(
          h(
            'div',
            { className: 'dsm-lx-pop-row', key: 'turn' },
            h('span', { className: 'dsm-lx-pop-k' }, '最近一轮'),
            h(
              'span',
              {
                className: 'dsm-lx-pop-v',
                title: '最近一轮灵犀对话的智点消耗：实时值来自余额差；并发估算值约 10 分钟后按官方账单校正；含标题/时间线等宿主内部调用',
              },
              turnSpendText,
            ),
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
         * 每条 assistant 回复底部的「本轮消耗 X 智点」。
         *
         * 老版本宿主可能没有这个 slot 或没有注入 useChat —— 单独 try/catch，
         * 失败不影响设置卡片和其它功能。
         */
        try {
          disposers.push(
            ctx.slots.inject('conversation.chat.assistant-actions', () =>
              ctx.slots.register(
                {
                  name: 'conversation.chat.assistant-actions',
                  id: 'lingxi-turn-credits',
                  order: 36,
                },
                TurnCredits,
              ),
            ),
          )
        } catch (e) {
          console.error('[dsh-connect-lingxi] turn credits slot failed:', e)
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
         * 全局消息提示浮层。
         *
         * 挂在 `shell.overlay`（根级、list 型），**不受任何页面限制**：
         * 设置页、对话页、插件市场都能看到操作结果。
         *
         * ## 为什么不需要条件注册
         *
         * 它只在有消息时才渲染内容（`toasts.length === 0` 直接返回 null），
         * 平时是零开销的空组件。而且它不占导航位 —— 浮层是叠在页面上的。
         *
         * ## 失败不影响其余功能
         *
         * 老版本 DSH 可能没有 `shell.overlay`，那种情况下提示只在设置页
         * 内部显示（回退到以前的行为），不能因此让整个插件加载失败。
         */
        try {
          disposers.push(
            ctx.slots.inject('shell.overlay', () =>
              ctx.slots.register(
                {
                  name: 'shell.overlay',
                  id: 'lingxi-toasts',
                  order: 100,
                },
                ToastHost,
              ),
            ),
          )
          // 注册没抛错 → 全局浮层可用，卡片里就不重复渲染
          globalToastsReady = true
        } catch (e) {
          console.error('[dsh-connect-lingxi] global toasts slot failed:', e)
          // 保持 false：卡片会自己渲染一份兜底
        }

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

        /**
         * 挂上贴士模式的广播函数。
         *
         * 设置卡片改完模式后调它，通知所有已挂载的贴士实例重新读设置 ——
         * 不用刷新页面，贴士立刻按新规则显隐。
         */
        chipModeRef = () => {
          for (const fn of [...chipModeListeners]) {
            try {
              void fn()
            } catch {}
          }
        }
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
