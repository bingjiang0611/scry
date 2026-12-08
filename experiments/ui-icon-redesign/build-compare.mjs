// Builds the before/after board for the icon redesign draft.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NEXT, SPEC } from './next-icons.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const current = JSON.parse(readFileSync(join(here, 'current-icons.json'), 'utf8'))

const missing = Object.keys(current).filter((name) => !(name in NEXT))
const extra = Object.keys(NEXT).filter((name) => !(name in current))
if (missing.length || extra.length) {
  console.error({ missing, extra })
  process.exit(1)
}

const usage = {
  chevronRight: 21, x: 20, folder: 20, check: 14, plus: 11, refresh: 9, chevronDown: 8,
  trash: 7, server: 7, search: 6, file: 6, edit: 6, cube: 6, settings: 5, pin: 5,
  message: 5, box: 5, archive: 5, undo: 4, tool: 4, clock: 4, branch: 4, alert: 4,
  agents: 4, globe: 3, terminal: 2, square: 2, panel: 2, laptop: 2, diff: 2,
  summary: 1, overview: 1, minus: 1, info: 1, image: 1, filter: 1, bulb: 1,
  arrowUp: 1, copy: 1, send: 1, lock: 1, chevronUp: 1, expand: 1, collapse: 1,
  compose: 1, plug: 1, chart: 1, grid: 1
}

const order = Object.keys(current).sort((a, b) => (usage[b] ?? 0) - (usage[a] ?? 0) || a.localeCompare(b))

const svg = (body, size) =>
  `<svg style="width:${size}px;height:${size}px" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`

const getD = (name) => NEXT[name].d

const samples = (body) => `
  <span class="smp">${svg(body, 14)}<em>14</em></span>
  <span class="smp">${svg(body, 18)}<em>18</em></span>
  <span class="smp">${svg(body, 11)}<em>11</em></span>`

const KIND_LABEL = { kept: '保留', retuned: '校正', redrawn: '重画' }

const cell = (name) => {
  const next = NEXT[name]
  const changed = next.kind !== 'kept'
  return `
  <figure class="cell${changed ? '' : ' same'}">
    <header><b>${name}</b><span class="tag ${next.kind}">${KIND_LABEL[next.kind]}</span><small>${usage[name] ?? 0}×</small></header>
    <div class="pair">
      <div class="col old"><div class="big">${svg(current[name], 44)}</div>${samples(current[name])}</div>
      <div class="arrow">→</div>
      <div class="col new"><div class="big">${svg(next.d, 44)}</div>${samples(next.d)}</div>
    </div>
    ${next.note ? `<p class="note">${next.note}</p>` : '<p class="note empty">—</p>'}
  </figure>`
}

const count = (kind) => Object.values(NEXT).filter((icon) => icon.kind === kind).length

writeFileSync(join(here, 'compare.html'), `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Scry UI 图标 · 改稿</title>
<style>
  :root { --bg:#f7f7f5; --panel:#fff; --panel2:#f6f6f3; --border:#e4e4df; --fg:#222220;
          --dim:#62625e; --accent:#3f7ee8; --bad:#bf3f3a; --ok:#18794e; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#151515; --panel:#1c1c1c; --panel2:#232323; --border:#333331; --fg:#f1f1ef;
            --dim:#b5b5af; --accent:#5b9cff; --bad:#f36c67; --ok:#69cc93; }
  }
  * { box-sizing:border-box }
  body { margin:0; padding:40px 32px 96px; background:var(--bg); color:var(--fg);
         font:13px/1.55 -apple-system, BlinkMacSystemFont, "PingFang SC", system-ui, sans-serif }
  h1 { font-size:20px; margin:0 0 6px }
  h2 { font-size:14px; margin:36px 0 12px; letter-spacing:.02em }
  .sub { color:var(--dim); margin:0 0 20px; max-width:88ch }
  code { font-family:ui-monospace,Menlo,monospace; font-size:12px }
  .roll { display:flex; gap:10px; flex-wrap:wrap; margin-bottom:8px }
  .roll span { padding:4px 10px; border:1px solid var(--border); border-radius:999px;
               background:var(--panel); font-size:12px; color:var(--dim) }
  .roll b { color:var(--fg) }
  .spec { display:grid; grid-template-columns:repeat(auto-fill,minmax(210px,1fr)); gap:8px;
          padding:14px; background:var(--panel); border:1px solid var(--border); border-radius:10px }
  .spec div { font-size:12px; color:var(--dim) }
  .spec b { display:block; color:var(--fg); font:500 11px/1.6 ui-monospace,Menlo,monospace; letter-spacing:.04em }
  .sheet { display:grid; grid-template-columns:repeat(auto-fill,minmax(272px,1fr)); gap:10px }
  .cell { margin:0; background:var(--panel); border:1px solid var(--border); border-radius:10px;
          padding:12px; display:flex; flex-direction:column; gap:10px }
  .cell.same { opacity:.66 }
  header { display:flex; align-items:baseline; gap:8px }
  header b { font:600 12px/1.4 ui-monospace,Menlo,monospace }
  header small { margin-left:auto; color:var(--dim); font:400 10px/1 ui-monospace,Menlo,monospace }
  .tag { font-size:10px; padding:1px 6px; border-radius:999px; border:1px solid currentColor }
  .tag.kept { color:var(--dim) } .tag.retuned { color:var(--accent) } .tag.redrawn { color:var(--bad) }
  .pair { display:flex; align-items:center; gap:8px }
  .col { display:flex; flex-direction:column; gap:8px; align-items:center; flex:1 }
  .big { height:52px; display:grid; place-items:center; position:relative; width:100% }
  .big::before { content:''; position:absolute; width:44px; height:44px; border:1px dashed
    color-mix(in oklab, var(--accent) 30%, transparent);
    background-image:linear-gradient(to right, color-mix(in oklab,var(--accent) 18%, transparent) 1px, transparent 1px),
                     linear-gradient(to bottom, color-mix(in oklab,var(--accent) 18%, transparent) 1px, transparent 1px);
    background-size:11px 11px }
  .col.new .big::before { border-style:solid }
  .arrow { color:var(--dim); font-size:12px }
  .smp { display:flex; align-items:center; gap:3px; color:var(--dim) }
  .smp em { font:400 9px/1 ui-monospace,Menlo,monospace; font-style:normal }
  .note { margin:0; font-size:12px; color:var(--dim); min-height:2.4em }
  .note.empty { opacity:.4 }

  /* Motion demos use the repo's existing tokens (motion.css), not new ones. */
  .motion { display:grid; grid-template-columns:repeat(auto-fill,minmax(180px,1fr)); gap:8px }
  .motion .demo { background:var(--panel); border:1px solid var(--border); border-radius:10px;
                  padding:14px; display:flex; flex-direction:column; gap:10px; align-items:center }
  .motion .stage { height:40px; display:grid; place-items:center; cursor:default }
  .motion b { font:500 11px/1.5 ui-monospace,Menlo,monospace }
  .motion small { color:var(--dim); font-size:11px; text-align:center }
  .demo:hover .spin { animation: m-spin 620ms var(--ease-out-strong) }
  .demo:hover .draw { stroke-dasharray:44; stroke-dashoffset:44; animation: m-draw 420ms var(--ease-out) forwards }
  .demo:hover .nudge { animation: m-nudge 320ms var(--ease-overshoot) }
  .demo:hover .pop { animation: m-pop 280ms var(--ease-overshoot) }
  .demo:hover .rise { animation: m-rise 300ms var(--ease-out-strong) }
  @keyframes m-spin { to { transform:rotate(360deg) } }
  @keyframes m-draw { to { stroke-dashoffset:0 } }
  @keyframes m-nudge { 50% { transform:translateX(2px) } }
  @keyframes m-pop { 50% { transform:scale(1.12) } }
  @keyframes m-rise { 50% { transform:translateY(-1.5px) } }
  @media (prefers-reduced-motion: reduce) {
    .demo:hover :is(.spin,.draw,.nudge,.pop,.rise) { animation:none }
  }

  .decide { display:grid; gap:10px; margin-top:6px }
  .decide article { background:var(--panel); border:1px solid var(--border); border-radius:10px; padding:14px 16px }
  .decide h3 { margin:0 0 6px; font-size:13px }
  .decide p { margin:0; color:var(--dim); font-size:12px }
  .decide .opts { display:flex; gap:16px; margin-top:10px; flex-wrap:wrap }
  .decide .opt { display:flex; align-items:center; gap:8px; font-size:12px }
  .decide .opt svg { stroke:currentColor; fill:none; stroke-width:1.5; stroke-linecap:round; stroke-linejoin:round }
  svg { stroke:currentColor; fill:none; stroke-width:1.5; stroke-linecap:round; stroke-linejoin:round;
        display:block; shape-rendering:geometricPrecision }
</style></head><body>
<h1>Scry UI 图标 · 改稿</h1>
<p class="sub">48 个 name 全部走同一套 keyline。左边是 <code>Icon.tsx</code> 现在的实际几何，右边是改稿。44px 大图带 11px 辅助网格，下面三档是应用里真实出现的尺寸。</p>
<div class="roll">
  <span>保留 <b>${count('kept')}</b></span>
  <span>校正 <b>${count('retuned')}</b></span>
  <span>重画 <b>${count('redrawn')}</b></span>
  <span>共 <b>${Object.keys(NEXT).length}</b></span>
</div>
<h2>Keyline</h2>
<div class="spec">
  <div><b>viewBox</b>${SPEC.viewBox}</div>
  <div><b>stroke</b>${SPEC.stroke}</div>
  <div><b>cap / join</b>${SPEC.cap} / ${SPEC.join}</div>
  <div><b>live area</b>${SPEC.live}</div>
  <div><b>boxes</b>${SPEC.boxes}</div>
  <div><b>circles</b>${SPEC.circles}</div>
  <div><b>open glyphs</b>${SPEC.openGlyphs}</div>
  <div><b>carets</b>${SPEC.carets}</div>
</div>
<h2>逐个对比</h2>
<div class="sheet">${order.map(cell).join('')}</div>

<h2>动效：只跟状态，不做悬停装饰</h2>
<p class="sub">Kubai 的卖点是每图标一个悬停动效。Scry 是密集工作台，图标同时出现几十个，悬停动效会变成噪音。这里的做法是：只在图标含义本来就代表一次状态变化时动，其余保持静止。全部复用 <code>motion.css</code> 现有 token（<code>--duration-hover 120ms</code>、<code>--ease-out-strong</code>、<code>--ease-overshoot</code>），并跟随 <code>prefers-reduced-motion</code>。悬停下面的卡片看效果。</p>
<div class="motion">
  <div class="demo"><div class="stage">${svg(`<g class="spin">${getD('refresh')}</g>`, 28)}</div><b>refresh</b><small>运行中整圈转，停下时落回整圈<br>（已有 TurningIcon 的 data-phase 机制）</small></div>
  <div class="demo"><div class="stage">${svg('<path class="nudge" d="m9 6 6 6-6 6"/>', 28)}</div><b>chevronRight</b><small>只用于「展开」的入口，右移 2px<br>折叠态不做反向动效</small></div>
  <div class="demo"><div class="stage">${svg('<path class="draw" d="m5 13 4 4L19 7"/>', 28)}</div><b>check</b><small>选中瞬间描边长出来<br>不用缩放，避免版面跳动</small></div>
  <div class="demo"><div class="stage">${svg(`<g class="pop">${getD('pin')}</g>`, 28)}</div><b>pin</b><small>置顶后弹一下再停<br>只在用户点击那一帧</small></div>
  <div class="demo"><div class="stage">${svg('<path class="rise" d="M12 3.6 20.6 19.4H3.4Z"/>', 28)}</div><b>alert</b><small>新告警抬 1.5px<br>持续告警不重复动</small></div>
</div>

<h2>要你拍板的 4 件事</h2>
<div class="decide">
  <article><h3>1 · box 的语义</h3>
    <p>现在 <code>box</code> 和 <code>cube</code> 都是六边形，14px 下几乎分不出。改稿把 <code>box</code> 换成层叠符号（它实际用在「注入的 skill 内容」「命令」），<code>cube</code> 保留线框立方体（子 agent 内部）。</p>
    <div class="opts"><span class="opt">${svg(NEXT.box.d, 20)}层叠（改稿）</span><span class="opt">${svg('<rect x="3" y="6" width="18" height="14" rx="2"/><path d="M12 6v14M3 11h18"/>', 20)}纸箱（保箱体语义）</span></div>
  </article>
  <article><h3>2 · settings 的形状</h3>
    <p>24 齿齿轮在 11px/14px 下是一团墨点。改成双滑杆后小尺寸仍可辨，且和改回漏斗的 <code>filter</code> 不再撞形。代价是放弃齿轮这个通用符号。</p>
    <div class="opts"><span class="opt">${svg(NEXT.settings.d, 20)}双滑杆（改稿）</span><span class="opt">${svg(current.settings, 20)}齿轮（现状）</span></div>
  </article>
  <article><h3>3 · stop 用实心</h3>
    <p><code>square</code> 只用在「停止本轮」「停止后台任务」。停顿符应该是实心块，描边方块在 11px 下读不出语义。实现上用元素上的 <code>fill="currentColor"</code>，不碰全局 CSS。</p>
    <div class="opts"><span class="opt">${svg(NEXT.square.d, 20)}实心（改稿）</span><span class="opt">${svg(current.square, 20)}描边（现状）</span></div>
  </article>
  <article><h3>4 · 自己维护 48 个 path，还是引 kubai-icons-react</h3>
    <p>Kubai 是 MIT，line 版 1438 个，<code>kubai-icons-react</code> 解包 2.1 MiB。Scry 只用 48 个，且需要项目自己的 keyline 约束和「同一图标不做两种形状」。所以改稿走内联 path（约 4 KB）。想直接吃上游图标时再单点引，不整包依赖。</p>
    <div class="opts"><span class="opt">内联 48 个 path（改稿）</span><span class="opt">引 kubai-icons-react 依赖</span></div>
  </article>
</div>
</body></html>
`)

console.log(`wrote compare.html: ${Object.keys(NEXT).length} icons, kept ${count('kept')}, retuned ${count('retuned')}, redrawn ${count('redrawn')}`)