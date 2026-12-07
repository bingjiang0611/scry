// Renders the shipped icon geometry into a contact sheet so the redesign draft
// shows what the app really draws, at the sizes the renderer really uses.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const current = JSON.parse(readFileSync(join(here, 'current-icons.json'), 'utf8'))

// Call-site counts from `grep -o 'name="[a-zA-Z]*"' src/renderer` — used to rank the sheet.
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

const icon = (name, size, cls = '') =>
  `<svg class="ic ${cls}" style="width:${size}px;height:${size}px" viewBox="0 0 24 24" aria-hidden="true">${current[name]}</svg>`

const row = (name) => `
  <figure class="cell">
    <div class="stage">
      <div class="grid24">${icon(name, 48)}</div>
      <div class="stage-zoom">${icon(name, 96)}</div>
    </div>
    <div class="samples">
      <span class="sample">${icon(name, 14)}<em>14</em></span>
      <span class="sample">${icon(name, 18)}<em>18</em></span>
      <span class="sample">${icon(name, 11)}<em>11</em></span>
    </div>
    <figcaption>${name}<small>${usage[name] ?? 0}×</small></figcaption>
  </figure>`

writeFileSync(join(here, 'index.html'), `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Scry UI 图标审计</title>
<style>
  :root {
    --bg: #f7f7f5; --panel: #ffffff; --panel2: #f6f6f3; --border: #e4e4df;
    --fg: #222220; --dim: #62625e; --accent: #3f7ee8;
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#151515; --panel:#1c1c1c; --panel2:#232323; --border:#333331;
            --fg:#f1f1ef; --dim:#b5b5af; --accent:#5b9cff; }
  }
  * { box-sizing: border-box }
  body { margin:0; padding:40px 32px 80px; background:var(--bg); color:var(--fg);
         font: 13px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", system-ui, sans-serif; }
  h1 { font-size: 20px; margin: 0 0 4px }
  .sub { color: var(--dim); margin: 0 0 28px }
  .sub code { font-family: ui-monospace, Menlo, monospace; font-size: 12px }
  .legend { display:flex; gap:24px; flex-wrap:wrap; margin-bottom:24px; color:var(--dim); font-size:12px }
  .legend b { color: var(--fg); font-weight:600 }
  .sheet { display:grid; grid-template-columns: repeat(auto-fill, minmax(150px,1fr)); gap:10px }
  .cell { margin:0; background:var(--panel); border:1px solid var(--border); border-radius:10px;
          padding:12px 12px 10px; display:flex; flex-direction:column; gap:10px }
  .stage { position:relative; height:104px; display:grid; place-items:center }
  .grid24 { position:relative; display:grid; place-items:center }
  .grid24::before { content:''; position:absolute; inset:0; width:48px; height:48px;
    background-image: linear-gradient(to right, color-mix(in oklab, var(--accent) 26%, transparent) 1px, transparent 1px),
                      linear-gradient(to bottom, color-mix(in oklab, var(--accent) 26%, transparent) 1px, transparent 1px);
    background-size: 12px 12px; border:1px dashed color-mix(in oklab, var(--accent) 34%, transparent); }
  .stage-zoom { display:none; position:absolute; inset:0; place-items:center; background:var(--panel);
                border-radius:8px; z-index:2 }
  .cell:hover .stage-zoom { display:grid }
  .samples { display:flex; align-items:center; gap:12px; height:20px }
  .sample { display:flex; align-items:center; gap:3px; color:var(--dim) }
  .sample em { font-style:normal; font-size:10px; font-family:ui-monospace,Menlo,monospace }
  figcaption { display:flex; justify-content:space-between; align-items:baseline;
               font: 500 11px/1.4 ui-monospace, Menlo, monospace; color:var(--fg) }
  figcaption small { color:var(--dim); font-weight:400 }
  svg.ic { stroke: currentColor; fill:none; stroke-width:1.5; stroke-linecap:round; stroke-linejoin:round;
           display:block; shape-rendering: geometricPrecision }
</style></head><body>
<h1>Scry UI 图标 · 现状审计</h1>
<p class="sub">直接从 <code>src/renderer/components/primitives/Icon.tsx</code> 提取，共 48 个 name。描边 1.5、24 网格、round cap 来自 <code>styles-theme-shell.css</code>。按调用点排序，悬停可放大到 96px 看几何。</p>
<div class="legend">
  <span><b>48px</b> 大图 + 12px 蓝色辅助网格（检查是否贴合 24 网格）</span>
  <span><b>14px</b> 应用里最常用的实际尺寸</span>
  <span><b>11px</b> 紧凑区尺寸</span>
  <span>×N = 调用点数</span>
</div>
<div class="sheet">${order.map(row).join('')}</div>
</body></html>
`)

console.log(`wrote index.html with ${order.length} icons`)