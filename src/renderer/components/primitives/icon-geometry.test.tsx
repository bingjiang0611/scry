import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ICON_NAMES, Icon } from './Icon'

// The keyline these icons are drawn on. Both the draft and this file use the same numbers,
// so a new icon that ignores them fails here instead of looking wrong at 11px in the app.
const LIVE_MIN = 2
const LIVE_MAX = 22

const ELEMENT = /<([a-z]+)((?:\s+[a-z-]+="[^"]*")*)\s*(?:\/>|><\/[a-z]+>)/g
const ATTRIBUTE = /([a-z-]+)="([^"]*)"/g

type Element = { tag: string, attributes: Record<string, string> }

function elementsOf(name: (typeof ICON_NAMES)[number]): Element[] {
  const markup = renderToStaticMarkup(<Icon name={name} />)
  return [...markup.matchAll(ELEMENT)].map((match) => ({
    tag: match[1],
    attributes: Object.fromEntries([...match[2].matchAll(ATTRIBUTE)].map(([, key, value]) => [key, value]))
  }))
}

const ARGUMENT_COUNT: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 }
const TOKEN = /([A-Za-z])|([-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?)/g

// Endpoints only. Control points of a curve may legally sit outside the live area; where a
// stroke actually lands may not.
function endpointsOf(data: string): Array<{ x: number, y: number }> {
  const tokens = [...data.matchAll(TOKEN)]
  const points: Array<{ x: number, y: number }> = []
  let index = 0
  let cursorX = 0
  let cursorY = 0
  let startX = 0
  let startY = 0
  let command = ''
  let firstGroup = false
  let guard = 0

  while (index < tokens.length && guard++ < 512) {
    if (tokens[index][1]) {
      command = tokens[index][1]
      firstGroup = true
      index += 1
    }
    const count = ARGUMENT_COUNT[command.toUpperCase()]
    expect(count, `unsupported path command "${command}" in ${data}`).toBeDefined()
    if (count === 0) {
      cursorX = startX
      cursorY = startY
      if (tokens[index] && !tokens[index][1]) break
      continue
    }
    if (index + count > tokens.length) break
    const args = tokens.slice(index, index + count).map((token) => Number(token[2]))
    index += count

    const kind = command.toUpperCase()
    const relative = command !== kind
    if (kind === 'H') cursorX = relative ? cursorX + args[0] : args[0]
    else if (kind === 'V') cursorY = relative ? cursorY + args[0] : args[0]
    else {
      cursorX = relative ? cursorX + args[count - 2] : args[count - 2]
      cursorY = relative ? cursorY + args[count - 1] : args[count - 1]
    }
    if (kind === 'M' && firstGroup) {
      startX = cursorX
      startY = cursorY
      firstGroup = false
      command = relative ? 'l' : 'L'
    }
    points.push({ x: cursorX, y: cursorY })
  }
  return points
}

// Every coordinate a primitive can place ink at, so shapes are checked alongside paths.
function footprintOf(element: Element): Array<{ x: number, y: number }> {
  const number = (key: string): number => Number(element.attributes[key] ?? 0)
  if (element.tag === 'path') return endpointsOf(element.attributes.d ?? '')
  if (element.tag === 'rect') {
    const x = number('x')
    const y = number('y')
    return [{ x, y }, { x: x + number('width'), y: y + number('height') }]
  }
  if (element.tag === 'circle') {
    const radius = number('r')
    return [{ x: number('cx') - radius, y: number('cy') - radius }, { x: number('cx') + radius, y: number('cy') + radius }]
  }
  if (element.tag === 'ellipse') {
    return [{ x: number('cx') - number('rx'), y: number('cy') - number('ry') }, { x: number('cx') + number('rx'), y: number('cy') + number('ry') }]
  }
  return []
}

describe('icon keyline', () => {
  it('draws every icon inside the 2..22 live area on the 24 grid', () => {
    const bleed: string[] = []
    for (const name of ICON_NAMES) {
      const elements = elementsOf(name)
      // Guards the parser itself: an empty parse would make every coordinate check vacuous.
      expect(elements.length, `${name} parsed no geometry`).toBeGreaterThan(0)
      for (const element of elements) {
        for (const point of footprintOf(element)) {
          const outside = point.x < LIVE_MIN - 0.01 || point.x > LIVE_MAX + 0.01 || point.y < LIVE_MIN - 0.01 || point.y > LIVE_MAX + 0.01
          if (outside) bleed.push(`${name} <${element.tag}> reaches ${point.x},${point.y}`)
        }
      }
    }
    expect(bleed).toEqual([])
  })

  it('keeps the outline language: stroke-only except the solid stop glyph', () => {
    const filled = ICON_NAMES.filter((name) => elementsOf(name).some((element) => element.attributes.fill !== undefined))
    expect(filled).toEqual(['square'])
  })

  it('leaves weight and cap to the shared stylesheet instead of per-icon overrides', () => {
    const overrides = ICON_NAMES.flatMap((name) => elementsOf(name)
      .filter((element) => element.attributes['stroke-width'] !== undefined)
      .map((element) => `${name} <${element.tag}>`))
    expect(overrides).toEqual([])
  })

  it('gives every name real geometry on the same 24 viewBox', () => {
    for (const name of ICON_NAMES) {
      const markup = renderToStaticMarkup(<Icon name={name} />)
      expect(markup).toContain('viewBox="0 0 24 24"')
      expect(elementsOf(name).length, `${name} has no geometry`).toBeGreaterThan(0)
    }
  })
})