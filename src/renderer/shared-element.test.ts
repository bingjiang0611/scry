import { describe, expect, it } from 'vitest'
import { originFrame, type MotionOrigin } from './shared-element'

const box = (left: number, top: number, width: number, height: number): MotionOrigin => ({ left, top, width, height })

describe('originFrame', () => {
  it('travels between centres so a centred scale lands on the origin box', () => {
    // 40x40 thumbnail centred at (320, 270); 200x200 surface centred at (500, 400).
    // A top-left delta would report (-100, -50) and land the start box 60px short on x.
    expect(originFrame(box(400, 300, 200, 200), box(300, 250, 40, 40))).toBe(
      'translate(-180px, -130px) scale(0.35, 0.35)'
    )
  })

  it('keeps a floor on the scale so a tiny origin does not collapse the surface', () => {
    const frame = originFrame(box(0, 0, 400, 400), box(190, 190, 20, 20))
    expect(frame).toContain('scale(0.35, 0.35)')
    expect(frame).not.toContain('scale(0.05')
  })

  it('says nothing when the two boxes are already the same place', () => {
    expect(originFrame(box(10, 20, 120, 40), box(10, 20, 120, 40))).toBeNull()
  })

  it('refuses a guessed origin that is far from or much smaller than the surface', () => {
    // A settings dialog guessed from a small sidebar button.
    expect(originFrame(box(400, 200, 480, 500), box(12, 500, 24, 24), 'auto')).toBeNull()
    // Same box, but the caller knows both are the same thing.
    expect(originFrame(box(400, 200, 480, 500), box(12, 500, 24, 24), 'explicit')).not.toBeNull()
  })

  it('accepts a guessed origin when the boxes nearly coincide', () => {
    expect(originFrame(box(400, 200, 200, 200), box(410, 205, 180, 190), 'auto')).not.toBeNull()
  })

  it('never travels further than the surface is large', () => {
    expect(originFrame(box(0, 0, 100, 100), box(5000, 5000, 100, 100))).toBe(
      'translate(100px, 100px) scale(1, 1)'
    )
  })
})