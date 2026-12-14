import { useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ENTER_TUNING_COPY as copy } from '../../constants/enter-tuning-copy'
import { useCopyFeedback } from '../../hooks/useCopyFeedback'
import { useEntrance } from '../../hooks/useEntrance'
import {
  DAMPING_DEFAULT, DURATION_TOKENS, KINDS, PLOT, bounceY1, formatToken, formatValue,
  parseMilliseconds, readCurve, rowTokenValue, tokenNumber, type KindId, type Row
} from '../../motion-entrance'
import { Button } from '../primitives/Button'
import { Segmented } from '../primitives/Segmented'
import { Tabs } from '../primitives/Tabs'
import './enter-tuning.css'

const PLOT_WIDTH = 200
const PLOT_HEIGHT = 64
const PLOT_PAD = 6

function readBaseline(): Record<string, string> {
  const style = getComputedStyle(document.documentElement)
  const tokens = [...DURATION_TOKENS, ...KINDS.flatMap((kind) => kind.rows.map((row) => row.token))]
  return Object.fromEntries(tokens.map((token) => [token, style.getPropertyValue(token).trim()]))
}

function rowStart(row: Row, raw: string): number {
  if (row.id === 'damping') return DAMPING_DEFAULT
  if (row.id === 'bounce') return bounceY1(raw)
  return tokenNumber(raw)
}

function PanelSpecimen() {
  const ref = useRef<HTMLDivElement>(null)
  useEntrance(ref, true, 'panel')
  return <div className="et-specimen-panel" ref={ref}>面板</div>
}

function specimen(kind: KindId, nonce: number): ReactNode {
  switch (kind) {
    case 'menu':
      return <div key={nonce} className="menu menu-surface et-specimen" data-state="enter"><span className="mitem">菜单项</span></div>
    case 'submenu':
      return <div key={nonce} className="model-effort-view et-specimen" data-view-motion="list">子菜单视图</div>
    case 'panel':
      return <PanelSpecimen key={nonce} />
    case 'tooltip':
      return <div key={nonce} className="session-hover-card et-specimen" data-state="enter" data-placement="right-start">悬停卡</div>
    case 'content':
      return <div key={nonce} className="motion-disclosure et-specimen-disclosure" data-state="enter"><div className="motion-disclosure-inner">折叠内容</div></div>
    case 'list':
      return <div key={nonce} className="motion-stagger et-specimen-list">
        {[0, 1, 2, 3].map((index) => <div key={index} className="motion-stagger-item et-specimen-row" style={{ '--i': index } as CSSProperties} />)}
      </div>
    case 'toast':
      return <div key={nonce} className="background-notice et-specimen">通知</div>
    case 'view':
      return <div key={nonce} className="surface-content et-specimen">页面</div>
  }
}

export function EnterTuning() {
  const [baseline] = useState(readBaseline)
  const [kind, setKind] = useState<KindId>('menu')
  const [speed, setSpeed] = useState<'1' | '0.25'>('1')
  const [values, setValues] = useState<Record<string, number>>(() => Object.fromEntries(
    KINDS.flatMap((item) => item.rows.map((row) => [row.token, rowStart(row, baseline[row.token])]))
  ))
  const [curves, setCurves] = useState<Record<string, string>>({})
  const [moved, setMoved] = useState<readonly KindId[]>([])
  const [nonce, setNonce] = useState(0)
  const feedback = useCopyFeedback()

  const current = KINDS.find((item) => item.id === kind) ?? KINDS[0]
  const plotToken = PLOT[kind]
  const plotDuration = Math.max(1, Math.round(tokenNumber(baseline[plotToken.duration]) * Number(speed)))
  const plot = readCurve(curves[plotToken.curve] ?? baseline[plotToken.curve], plotDuration)
  const replay = (): void => setNonce((value) => value + 1)

  const writeRow = (row: Row, value: number): void => {
    const written = rowTokenValue(row, value)
    document.documentElement.style.setProperty(row.token, written)
    setValues((previous) => ({ ...previous, [row.token]: value }))
    if (row.id === 'bounce' || row.id === 'damping') setCurves((previous) => ({ ...previous, [row.token]: written }))
    setMoved((previous) => previous.includes(kind) ? previous : [...previous, kind])
  }

  const applySpeed = (next: '1' | '0.25'): void => {
    const factor = Number(next)
    for (const token of DURATION_TOKENS) {
      const milliseconds = parseMilliseconds(baseline[token])
      if (factor === 1 || milliseconds === null) document.documentElement.style.removeProperty(token)
      else document.documentElement.style.setProperty(token, `${Math.round(milliseconds * factor)}ms`)
    }
    setSpeed(next)
    setNonce((value) => value + 1)
  }

  const reset = (): void => {
    for (const row of current.rows) {
      document.documentElement.style.removeProperty(row.token)
      setValues((previous) => ({ ...previous, [row.token]: rowStart(row, baseline[row.token]) }))
    }
    setCurves((previous) => {
      const next = { ...previous }
      for (const row of current.rows) delete next[row.token]
      return next
    })
    setMoved((previous) => previous.filter((item) => item !== kind))
    applySpeed('1')
  }

  const copyTokens = (): void => {
    const style = getComputedStyle(document.documentElement)
    const tokens = [...new Set([...DURATION_TOKENS, ...KINDS.flatMap((item) => item.rows.map((row) => row.token)), '--ease-recede'])]
    feedback.copy(`:root {\n${tokens.map((token) => formatToken(token, style.getPropertyValue(token).trim() || baseline[token])).join('\n')}\n}`)
  }

  const x = (index: number): number => PLOT_PAD + (index / (plot.samples.length - 1)) * (PLOT_WIDTH - PLOT_PAD * 2)
  const y = (value: number): number => PLOT_HEIGHT - PLOT_PAD - value * (PLOT_HEIGHT - PLOT_PAD * 2)
  const peakX = x(Math.round((plot.peakMs / plotDuration) * (plot.samples.length - 1)))

  return <section className="et-panel" aria-label={copy.title}>
    <div className="et-head">
      <span className="et-title">{copy.title}</span>
      <Segmented label={copy.speed} value={speed} onChange={(next) => applySpeed(next)} options={copy.speedOptions} className="et-speed" />
    </div>
    <Tabs label={copy.title} value={kind} onChange={(next) => setKind(next)} items={KINDS.map((item) => ({ value: item.id, label: copy.kinds[item.id] }))} className="et-tabs" />
    <div className="et-rows">
      {current.rows.map((row) => {
        const value = values[row.token]
        const fill = ((value - row.min) / (row.max - row.min)) * 100
        const mark = ((rowStart(row, baseline[row.token]) - row.min) / (row.max - row.min)) * 100
        const shown = row.id === 'bounce'
          ? `+${readCurve(rowTokenValue(row, value), plotDuration).peakPercent.toFixed(1)}%`
          : formatValue(row, value)
        return <div className="et-row" key={row.token}>
          <span className="et-row-name">{copy.rows[row.id]}</span>
          <span className="et-track">
            <input className="et-range" type="range" aria-label={`${copy.kinds[kind]} ${copy.rows[row.id]}`}
              min={row.min} max={row.max} step={row.step} value={value}
              style={{ '--et-fill': `${fill}%` } as CSSProperties}
              onChange={(event) => writeRow(row, Number(event.target.value))}
              onPointerUp={replay} onKeyUp={replay} />
            <span className="et-mark" style={{ left: `${mark}%` }} aria-hidden="true" />
          </span>
          <output className="et-value">{shown}</output>
        </div>
      })}
    </div>
    <div className="et-plot" role="img" aria-label={`${copy.plotLabel} ${plot.overshoot ? copy.plotPeak(plot.peakPercent, plot.peakMs) : copy.plotSettled}`}>
      <svg viewBox={`0 0 ${PLOT_WIDTH} ${PLOT_HEIGHT}`} aria-hidden="true">
        <line className="et-plot-base" x1={PLOT_PAD} y1={y(1)} x2={PLOT_WIDTH - PLOT_PAD} y2={y(1)} />
        <polyline className="et-plot-line" points={plot.samples.map((sample, index) => `${x(index)},${y(sample)}`).join(' ')} />
        {plot.overshoot && <circle className="et-plot-peak" cx={peakX} cy={y(plot.peak)} r={3} />}
        <text className="et-plot-text" x={PLOT_PAD} y={PLOT_HEIGHT - 2}>{plot.overshoot ? copy.plotPeak(plot.peakPercent, plot.peakMs) : copy.plotSettled}</text>
      </svg>
    </div>
    <div className="et-sandbox" aria-label={copy.replay}>{specimen(kind, nonce)}</div>
    <div className="et-actions">
      <Button variant="quiet" size="sm" onClick={replay}>{copy.replay}</Button>
      {moved.includes(kind) && <Button variant="quiet" size="sm" onClick={reset}>{copy.reset}</Button>}
      <Button size="sm" onClick={copyTokens}>{feedback.status.state === 'copied' ? copy.copied : feedback.status.state === 'failed' ? copy.copyFailed : copy.copy}</Button>
    </div>
  </section>
}