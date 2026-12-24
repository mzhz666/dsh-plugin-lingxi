/**
 * DSML 兜底 + PTC run_code 放行的离线回归测试。
 *
 * 症状（2026-12-22 会话 de9d33ae turn 37/38）：
 *   lingxi-http 通道下 deepseek-v4.1-flash-1214 把工具调用写成正文
 *   `<｜｜DSML｜｜ calls>…`（双全角竖线 + 缺 tool_ 的别名），DSH 只认原生
 *   tool_calls，整段标记被当文字显示、run_code 没有执行。
 *
 * 两层都要测：
 *   1. dsml-fallback 能把各种变体的标记还原成原生调用；普通文本/坏标记原样通过；
 *      流式分片（含逐字符）不把半个标记漏进正文。
 *   2. index.js 的 isReadonlyTool 必须放行 PTC 预设的唯一工具 `run_code` ——
 *      第二轮没生效的根因就是它被黑名单的 `run` 命中、tools 数组被清空。
 *
 * 跑法：`node --test test/dsml-fallback.test.mjs`
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  createDsmlFallbackFilter,
  normalizeDsmlText,
  parseDsmlCalls,
} from '../lib/dsml-fallback.js'

const RAW = [
  '我再查一次。',
  '',
  '<｜｜DSML｜｜ calls>',
  '<｜｜DSML｜｜ invoke name="run_code">',
  '<｜｜DSML｜｜ parameter name="code" string="true">const r = await tools.pwsh({ command: `$f | Measure-Object` });',
  'inspect(r);</｜｜DSML｜｜ parameter>',
  '<｜｜DSML｜｜ parameter name="description" string="true">x</｜｜DSML｜｜ parameter>',
  '<｜｜DSML｜｜ parameter name="timeoutMs" string="true">300000</｜｜DSML｜｜ parameter>',
  '</｜｜DSML｜｜ invoke>',
  '</｜｜DSML｜｜ calls>',
].join('\n')

/** 模拟真实 SSE 分片：随机或固定切块，覆盖跨标签边界 */
function splitEvery(text, n) {
  const out = []
  for (let i = 0; i < text.length; i += n) out.push(text.slice(i, i + n))
  return out
}

function feed(parts, tools = ['run_code']) {
  const f = createDsmlFallbackFilter({ allowedTools: tools })
  let out = ''
  for (const p of parts) out += f.push(p)
  out += f.flush()
  return { out, calls: f.takeCalls() }
}

test('整段喂入：还原 run_code，正文只剩引导语，参数是合法 JSON 且内容完整', () => {
  const { out, calls } = feed([RAW])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'run_code')
  assert.equal(out.trim(), '我再查一次。')
  const args = JSON.parse(calls[0].arguments)
  assert.equal(args.description, 'x')
  assert.equal(args.timeoutMs, 300000)
  assert.equal(args.code, 'const r = await tools.pwsh({ command: `$f | Measure-Object` });\ninspect(r);')
})

test('按 7 字符分片 / 逐字符喂：结果与整段一致，正文不漏出 DSML 片段', () => {
  const whole = feed([RAW])
  for (const parts of [splitEvery(RAW, 7), [...RAW]]) {
    const { out, calls } = feed(parts)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].name, 'run_code')
    assert.equal(calls[0].arguments, whole.calls[0].arguments)
    assert.equal(out, whole.out)
    assert.ok(!out.includes('DSML'))
  }
})

test('变体拼写：ASCII 双竖线 / 单全角竖线 / 竖线后带空格 / calls 别名 都能解析', () => {
  const variants = [
    '<||DSML||tool_calls><||DSML||invoke name="run_code"><||DSML||parameter name="code" string="true">x</||DSML||parameter></||DSML||invoke></||DSML||tool_calls>',
    '<｜DSML｜tool_calls><｜DSML｜invoke name="run_code"><｜DSML｜parameter name="code" string="true">x</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>',
    '<｜DSML｜ tool_calls><｜DSML｜ invoke name="run_code"><｜DSML｜ parameter name="code" string="true">x</｜DSML｜ parameter></｜DSML｜ invoke></｜DSML｜ tool_calls>',
    '<｜DSML｜ calls><｜DSML｜ invoke name="run_code"><｜DSML｜ parameter name="code" string="true">x</｜DSML｜ parameter></｜DSML｜ invoke></｜DSML｜ calls>',
  ]
  for (const s of variants) {
    const { calls } = feed(s)
    assert.equal(calls.length, 1, s)
    assert.equal(calls[0].name, 'run_code')
  }
})

test('normalizeDsmlText 只动紧邻 DSML 的竖线，参数里的管道 | 和表格不被改写', () => {
  const s = '<｜｜DSML｜｜ tool_calls><｜｜DSML｜｜ parameter name="code">a | b</｜｜DSML｜｜ parameter>'
  const n = normalizeDsmlText(s)
  assert.ok(n.includes('a | b'), n)
  assert.ok(n.includes('<｜DSML｜tool_calls>'))
})

test('参数类型还原：标了 string="true" 的数字变数字，布尔变布尔，其余保持字符串', () => {
  const s = '<｜DSML｜tool_calls><｜DSML｜invoke name="read"><｜DSML｜parameter name="offset" string="true">1304</｜DSML｜parameter><｜DSML｜parameter name="limit" string="true">50</｜DSML｜parameter><｜DSML｜parameter name="flag" string="true">true</｜DSML｜parameter><｜DSML｜parameter name="path" string="true">a/b.txt</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>'
  const { calls } = feed(s, ['read'])
  const a = JSON.parse(calls[0].arguments)
  assert.equal(a.offset, 1304)
  assert.equal(a.limit, 50)
  assert.equal(a.flag, true)
  assert.equal(a.path, 'a/b.txt')
})

test('多个调用 + 调用前后都有正文：按序还原，标记从正文剔除', () => {
  const blk = (name, param, val) =>
    `<｜DSML｜tool_calls><｜DSML｜invoke name="${name}"><｜DSML｜parameter name="${param}" string="true">${val}</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>`
  const s = '前' + blk('run_code', 'code', '1') + '中' + blk('pwsh', 'command', 'dir') + '后'
  const { out, calls } = feed(s, ['run_code', 'pwsh'])
  assert.deepEqual(calls.map((c) => c.name), ['run_code', 'pwsh'])
  assert.equal(JSON.parse(calls[1].arguments).command, 'dir')
  assert.equal(out, '前中后')
})

test('未知工具名 / 半截块 / 空块 / 缺 wrapper 闭标签：都不执行、原文放行', () => {
  const unknown = '<｜DSML｜tool_calls><｜DSML｜invoke name="delete_everything"><｜DSML｜parameter name="x" string="true">1</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>'
  let r = feed(unknown)
  assert.equal(r.calls.length, 0)
  assert.ok(r.out.includes('delete_everything'))

  const half = '<｜DSML｜tool_calls><｜DSML｜invoke name="run_code"><｜DSML｜parameter name="code" string="true">半截没闭合'
  r = feed(half)
  assert.equal(r.calls.length, 0)
  assert.equal(r.out, half)

  const empty = '<｜DSML｜tool_calls></｜DSML｜tool_calls>'
  r = feed(empty)
  assert.equal(r.calls.length, 0)
  assert.equal(r.out, empty)

  const noClose = '<｜DSML｜tool_calls><｜DSML｜invoke name="run_code"><｜DSML｜parameter name="code" string="true">x</｜DSML｜parameter></｜DSML｜invoke>'
  r = feed(noClose)
  assert.equal(r.calls.length, 0)
  assert.equal(r.out, noClose)
})

test('Markdown 代码围栏里的 DSML 示例当文本展示，不执行', () => {
  const s = '示例：\n```\n<｜DSML｜tool_calls><｜DSML｜invoke name="run_code"><｜DSML｜parameter name="code" string="true">x</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>\n```\n完。'
  const { out, calls } = feed(s)
  assert.equal(calls.length, 0)
  assert.equal(out, s)
})

test('普通文本（HTML / 管道 / Markdown 表格 / 单独的 <｜）逐字原样输出', () => {
  const samples = [
    '普通一句话，没有任何标记。',
    'HTML: <div class="x">a | b & c</div> 和 <script>alert(1)</script>',
    'markdown 表格：\n| a | b |\n|---|---|\n| 1 | 2 |',
    '小于号 < 大于号 >，还有 </ 闭标签，<｜ 开头的奇怪符号',
    '代码：```js\nconst a = b < c; const d = \'<｜\';\n```',
    '路径 C:\\Users\\MI\\x<｜y>',
    '符号 <｜ 和 <｜D 和 <｜DS 和 <｜DSML 和 <｜DSML｜ 但后面不是标签',
  ]
  for (const s of samples) {
    const { out, calls } = feed([s])
    assert.equal(calls.length, 0)
    assert.equal(out, s)
  }
})

test('parseDsmlCalls 直接调用：已知工具返回调用，未授权返回 null', () => {
  const block = '<｜DSML｜tool_calls><｜DSML｜invoke name="run_code"><｜DSML｜parameter name="code" string="true">x</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>'
  assert.equal(parseDsmlCalls(block, new Set(['run_code'])).length, 1)
  assert.equal(parseDsmlCalls(block, new Set(['read'])), null)
})

test('isReadonlyTool 放行 PTC 唯一入口 run_code，其余写类工具照旧拦截', () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
  const src = readFileSync(join(repoRoot, 'lib/index.js'), 'utf8')
  const start = src.indexOf('const DESTRUCTIVE_TOOL_RE =')
  const end = src.indexOf('\n}\n', src.indexOf('function isReadonlyTool(name)')) + 3
  assert.ok(start > 0 && end > 3)
  const isReadonlyTool = new Function(src.slice(start, end) + '\nreturn isReadonlyTool')()
  assert.equal(isReadonlyTool('run_code'), true)
  assert.equal(isReadonlyTool('read'), true)
  assert.equal(isReadonlyTool('pwsh'), true)
  assert.equal(isReadonlyTool('write'), false)
  assert.equal(isReadonlyTool('edit'), false)
  assert.equal(isReadonlyTool('apply_patch'), false)
  assert.equal(isReadonlyTool('bash'), false)
  assert.equal(isReadonlyTool('run'), false)
  assert.equal(isReadonlyTool('run_shell'), false)
  assert.equal(isReadonlyTool(''), false)
})
