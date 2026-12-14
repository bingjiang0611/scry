// Rasterizes every icon at the sizes the renderer actually uses, then upscales with
// nearest-neighbour so the 14px pixels are visible. This is how "糊成一块" gets checked.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NEXT } from './next-icons.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const current = JSON.parse(readFileSync(join(here, 'current-icons.json'), 'utf8'))
const names = Object.keys(current)

const row = (name) => `
  <div class="row">
    <span class="lbl">${name}</span>
    <canvas data-icon="old" data-name="${name}" width="56" height="56"></canvas>
    <canvas data-icon="new" data-name="${name}" width="56" height="56"></canvas>
    <canvas data-icon="old" data-name="${name}" width="44" height="44" data-size="11"></canvas>
    <canvas data-icon="new" data-name="${name}" width="44" height="44" data-size="11"></canvas>
  </div>`

// Four columns so every icon fits one screen: 12 rows per column.
const colSize = 12
const columns = Array.from({ length: Math.ceil(names.length / colSize) }, (_, i) =>
  names.slice(i * colSize, (i + 1) * colSize))

const column = (group) => `
  <div class="col">
    <div class="head"><span>name</span><span>old 14</span><span>new 14</span><span>o11</span><span>n11</span></div>
    ${group.map(row).join('')}
  </div>`

writeFileSync(join(here, 'raster.html'), `<!doctype html><html><head><meta charset="utf-8"><style>
body { margin:0; padding:12px; background:#151515; color:#f1f1ef;
       font:11px ui-monospace,Menlo,monospace }
.cols { display:flex; gap:14px; align-items:flex-start }
.col { flex:0 0 auto }
.head, .row { display:grid; grid-template-columns:104px 56px 56px 44px 44px; gap:4px; align-items:center }
.head { color:#b5b5af; margin-bottom:4px; font-size:9px }
.row { border-bottom:1px solid #262624; padding:1px 0 }
.row:nth-child(odd) { background:#1a1a1a }
.lbl { color:#b5b5af; font-size:10px }
canvas { display:block; background:#0c0c0c; border-radius:3px }
</style></head><body>
<div class="cols">${columns.map(column).join('')}</div>
<script>
const OLD = ${JSON.stringify(current)}
const NEW = ${JSON.stringify(Object.fromEntries(Object.entries(NEXT).map(([k, v]) => [k, v.d])))}
const wrap = (body) => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" ' +
  'fill="none" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' + body + '</svg>'
const ready = []
for (const canvas of document.querySelectorAll('canvas')) {
  const name = canvas.dataset.name
  const body = (canvas.dataset.icon === 'old' ? OLD : NEW)[name]
  const size = Number(canvas.dataset.size || 14)
  const off = document.createElement('canvas')
  off.width = off.height = size
  const octx = off.getContext('2d')
  const img = new Image()
  ready.push(new Promise((resolve) => {
    img.onload = () => {
      octx.drawImage(img, 0, 0, size, size)
      const ctx = canvas.getContext('2d')
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(off, 0, 0, canvas.width, canvas.height)
      resolve()
    }
    img.onerror = () => resolve()
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(wrap(body))
  }))
}
Promise.all(ready).then(() => { document.title = 'raster done ' + ready.length })
</script>
</body></html>`)

console.log(`raster.html: ${names.length} rows`)