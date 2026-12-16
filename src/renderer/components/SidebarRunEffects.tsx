import { Icon } from './primitives/Icon'

// Share one alpha texture across selections. CSS tints and moves it without a frame loop.
let grainMask: string | undefined

function applyGrain(node: HTMLSpanElement | null): void {
  if (!node) return
  if (!grainMask) {
    const canvas = document.createElement('canvas')
    canvas.width = 320
    canvas.height = 148
    const context = canvas.getContext('2d')
    if (!context) return
    const image = context.createImageData(canvas.width, canvas.height)
    for (let y = 0; y < image.height; y++) {
      const front = .77 + .06 * Math.sin(y / 19) + .03 * Math.cos(y / 7)
      for (let x = 0; x < image.width; x++) {
        const fade = Math.min(1, Math.max(0, (front - x / image.width) * 5))
        image.data[(y * image.width + x) * 4 + 3] = 255 * fade * Math.random() ** 8
      }
    }
    context.putImageData(image, 0, 0)
    grainMask = `url("${canvas.toDataURL()}")`
  }
  node.style.setProperty('--run-grain', grainMask)
}

/**
 * The row's decorative run surface: a drifting gutter for the selected run, an orb for
 * other runs, and the single completion check. The second line carries the accessible
 * state, so these spans stay aria-hidden.
 */
export function SidebarRunEffects({ active, motion, done }: {
  active: boolean
  motion: boolean
  done: boolean
}) {
  return <>
    {motion && (active
      ? <span ref={applyGrain} className="sb-run-fx" aria-hidden="true">
        <span className="sb-run-dust" />
        <span className="sb-run-dust sb-run-dust-fine" />
      </span>
      : <span className="sb-run-orb" aria-hidden="true">
        <svg className="sb-run-wave" viewBox="0 0 40 24" fill="none" stroke="currentColor">
          <path strokeWidth="3" d="M0 13 Q6 9 13 12 T27 12 T41 12" />
          <path strokeWidth="1" d="M0 13 Q6 9 13 12 T27 12 T41 12" />
        </svg>
      </span>)}
    {done && <span className="sb-run-done" aria-hidden="true"><Icon name="check" /></span>}
  </>
}
