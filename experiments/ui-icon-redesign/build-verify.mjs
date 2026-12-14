import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NEXT } from './next-icons.mjs'
const here = dirname(fileURLToPath(import.meta.url))
const current = JSON.parse(readFileSync(join(here, 'current-icons.json'), 'utf8'))
const names = Object.keys(current)
const strip = (body) => body.replace(/ fill="currentColor" stroke="none"/g, '')
const box = (body, size, label) =>
  `<figure><div class="w">${strip(`<svg style="width:${size}px;height:${size}px" viewBox="0 0 24 24">${body}</svg>`)}</div><figcaption>${label}</figcaption></figure>`
writeFileSync(join(here, 'verify.html'), `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;padding:16px;background:#151515;color:#f1f1ef;font:12px -apple-system,system-ui,sans-serif}
h3{margin:10px 0 6px;font-size:12px;color:#b5b5af;font-weight:500}
.g{display:grid;grid-template-columns:repeat(12,1fr);gap:6px}
figure{margin:0;background:#1c1c1c;border:1px solid #333331;border-radius:6px;padding:6px 4px;
display:flex;flex-direction:column;align-items:center;gap:4px}
.w{height:40px;display:grid;place-items:center}
figcaption{font-size:8px;color:#b5b5af;font-family:ui-monospace,Menlo,monospace}
svg{stroke:currentColor;fill:none;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round;display:block}
</style></head><body>
<h3>NEW — 48 icons @40px</h3><div class="g">${names.map(n=>box(NEXT[n].d,40,n)).join('')}</div>
<h3>OLD — 48 icons @40px</h3><div class="g">${names.map(n=>box(current[n],40,n)).join('')}</div>
</body></html>`)
console.log('verify.html written')
