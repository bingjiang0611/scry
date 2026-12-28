import assert from 'node:assert/strict'
import { renameSync, writeFileSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { nativeUiPointer } from './native-ui-pointer.mjs'

const json = JSON.stringify

export async function exerciseArtifacts({ evaluate, cdp, canonicalWorkspace: workspace }) {
  const evidence = mkdtempSync(join(tmpdir(), 'scry-artifact-ui-'))
  const wait = async (expression, label) => {
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error('Artifact UI timed out at ' + label + ' ' + await evaluate('document.body.innerText.slice(-1100)'))
  }
  const click = async (selector, text = '') => {
    const point = await evaluate(`(${nativeUiPointer.toString()})(${json(selector)}, ${json({ text, timeoutMs: 10_000, scroll: true, captureReceipt: true })})`)
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point })
    }
    assert.ok(await evaluate('window.__nativeUiPointerReceipt?.trusted && window.__nativeUiPointerReceipt.targetMatched'), selector)
  }
  const capture = async name => {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(evidence, name + '.png'), Buffer.from(data, 'base64'))
  }
  const select = async (selector, value) => evaluate(`(() => {
    const node = document.querySelector(${json(selector)})
    node.value = ${json(value)}
    node.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)

  const project = '.sb-proj-toggle:has(+ .sb-proj-head[data-project-path=' + json(workspace) + '])'
  await wait(`!!document.querySelector(${json(project)})`, 'project')
  if (!await evaluate(`document.querySelector(${json(project)}).getAttribute('aria-expanded') === 'true'`)) await click(project)
  const { id } = await evaluate(`window.scry.conversations.create(${json(workspace)})`)
  const entry = '.sidebar [data-conversation-id=' + json(id) + ']'
  await wait(`!!document.querySelector(${json(entry)})`, 'conversation')
  await click(entry)
  await wait(`document.querySelector('.conversation-chat')?.dataset.conversationId === ${json(id)}`, 'open conversation')
  const add = path => evaluate(`window.scry.artifactAdd(${json(id)}, ${json(path)})`)
  writeFileSync(join(workspace, 'brief.md'), '# First edition')
  const first = await add('brief.md')
  writeFileSync(join(workspace, 'brief.md'), '# Second edition')
  const second = await add('brief.md')
  assert.equal(first.artifactId, second.artifactId)
  await assert.rejects(add('../brief.md'))
  const panel = '#right-surface-pane [data-session-surface-current="true"] '
  if (await evaluate(`!!document.querySelector('[aria-label="右侧工作区"][aria-pressed="false"]')`)) await click('[aria-label="右侧工作区"]')
  await click(panel + '[aria-label="添加 Surface"]')
  await click('.surface-menu .menu-item', 'Artifacts')
  await wait(`document.querySelector('.artifact-document h1')?.textContent === 'Second edition'`, 'latest snapshot')
  await select('[aria-label="查看历史版本"]', first.versionId)
  await wait(`document.querySelector('.artifact-document h1')?.textContent === 'First edition'`, 'older snapshot')
  await click('.artifact-toolbar button', '源码')
  await wait(`document.querySelector('.artifact-source')?.textContent === '# First edition'`, 'source')

  writeFileSync(join(workspace, 'prototype.html'), `<!doctype html><meta charset="utf-8"><style>
    body{margin:0;color:#ecf2f7;background:#0f191d;font:18px system-ui}
    header,main{padding:0 6%} header{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #314448}
    h1{font-size:24px;margin:0;padding:28px 0} h1:before{content:'◉';color:#6ee6c6;margin-right:10px}
    small{color:#80daca;letter-spacing:1px} nav{padding:36px 0;color:#abc4cb}
    section{display:grid;grid-template-columns:1fr 1fr;align-items:center;gap:5%;background:#16262b}
    figure{margin:0;height:310px;overflow:hidden;background:radial-gradient(circle at 39% 28%,#dafba9 0 5px,transparent 6px),repeating-radial-gradient(ellipse at 28% 72%,transparent 0 6px,#92efcd90 7px,transparent 8px 12px),linear-gradient(32deg,#029b85,#143641)}
    h2{font-size:36px;margin:20px 0} h3{margin-top:40px}
    article{padding:20px 8% 20px 0} p{padding:18px 0;border-top:1px solid #314448;margin:0}
    @media(max-width:600px){body{font-size:15px}section{display:block}figure{height:188px}article{padding:20px}h2{font-size:23px}nav{padding:22px 0}}
  </style><header><h1 id="hero">AI Radar</h1><small>12 / 12　周六</small></header>
  <main><nav>全部　　 研究　　 工具　　 访谈</nav><section><figure></figure><article><small>今日精选　 /　 研究</small>
  <h2>长上下文，还是检索？</h2>阅读时间　8 分钟</article></section>
  <h3>最新文章</h3><p>让代码审查从一张变更图开始</p><p>怎样读懂模型评测的分数</p><p>搭一份本地运行的每日简报</p></main>`)
  const html = await add('prototype.html')
  await click('[aria-label="重新读取作品"]')
  await wait(`document.querySelectorAll('select.artifact-name option').length === 2`, 'second item')
  await select('select.artifact-name', html.artifactId)
  await wait(`!!document.querySelector('.artifact-live')`, 'interactive view')
  await click('.artifact-toolbar button', '预览')
  await wait(`document.querySelector('.artifact-frame img')?.naturalWidth === 1440`, 'desktop snapshot')
  await select('[aria-label="预览尺寸"]', '1')
  await wait(`document.querySelector('.artifact-frame img')?.naturalWidth === 390`, 'mobile snapshot')
  await click(panel + '[aria-label="最大化右侧工作区"]')
  await wait(`document.querySelector('.artifact-canvas')?.clientWidth > 500`, 'maximized')
  await capture('mobile')
  await click(panel + '[aria-label="恢复右侧工作区"]')
  await click('[aria-label="框选区域并带入对话"]')
  await wait(`document.querySelector('.artifact-canvas')?.dataset.selecting === 'true'`, 'selection enabled')
  const point = await evaluate(`(() => {
    const r = document.querySelector('.artifact-frame-body').getBoundingClientRect()
    return { x: r.x + r.width / 5, y: r.y + r.height / 15 }
  })()`)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, ...point, clickCount: 1 })
  for (const type of ['mouseMoved', 'mouseReleased']) {
    await cdp.send('Input.dispatchMouseEvent', { type, button: 'left', buttons: type === 'mouseMoved' ? 1 : 0, x: point.x + 36, y: point.y + 22 })
  }
  await wait(`document.querySelector('textarea[aria-label="描述任务"]')?.value.includes('prototype.html')`, 'draft with region reference')
  assert.match(await evaluate(`document.querySelector('textarea[aria-label="描述任务"]').value`), /390×844.*#hero/)
  await capture('feedback')
  const run = await evaluate(`(async () => {
    const conversationId = ${json(id)}
    const providerId = 'codex'
    const view = await window.scry.conversations.preview(conversationId, { providerId })
    return window.scry.conversations.send({
      conversationId, providerId, commandId: crypto.randomUUID(), expectedRevision: view.revision,
      expectedContinuationKey: view.target.continuationKey, selectedItems: [], prompt: '发布首页设计稿，桌面和手机并排展示'
    })
  })()`)
  assert.ok(run.runId)
  await wait(`document.querySelectorAll('select.artifact-name option').length === 3`, 'MCP auto refresh')
  const versions = await evaluate(`window.scry.artifactList(${json(id)})`)
  assert.equal(versions.length, 4)
  const design = versions.find(item => item.kind === 'design')
  assert.equal(design.runId, run.runId)
  await select('select.artifact-name', design.artifactId)
  await click(panel + '[aria-label="最大化右侧工作区"]')
  await wait(`Array.from(document.querySelectorAll('.artifact-frame img'), img => img.naturalWidth).join() === '1280,390'`, 'two responsive boards')
  await capture('design')
  writeFileSync(join(workspace, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
  const image = await add('pixel.png')
  await click('[aria-label="重新读取作品"]')
  await wait(`document.querySelectorAll('select.artifact-name option').length === 4`, 'image entry')
  await select('select.artifact-name', image.artifactId)
  await wait(`document.querySelector('.artifact-frame img')?.naturalWidth === 1`, 'image preview')
  const other = await evaluate(`window.scry.conversations.create(${json(workspace)})`)
  assert.deepEqual(await evaluate(`window.scry.artifactList(${json(other.id)})`), [])
  await assert.rejects(evaluate(`window.scry.artifactRead(${json({ conversationId: other.id, versionId: image.versionId })})`))
  renameSync(workspace, workspace + '-moved')
  try {
    assert.equal((await evaluate(`window.scry.artifactList(${json(id)})`)).length, 5)
    assert.equal(await evaluate(`window.scry.artifactRead(${json({ conversationId: id, versionId: first.versionId })})`), '# First edition')
    await assert.rejects(add('brief.md'))
  } finally {
    renameSync(workspace + '-moved', workspace)
  }
  console.log(JSON.stringify({ test: 'artifacts', evidence, conversationId: id, versions: versions.length + 1 }))
}
