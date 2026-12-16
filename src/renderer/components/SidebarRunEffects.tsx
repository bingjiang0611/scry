import { Icon } from './primitives/Icon'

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
      ? <span className="sb-run-fx" aria-hidden="true">
        <span className="sb-run-dust" />
        <span className="sb-run-dust sb-run-dust-fine" />
      </span>
      : <span className="sb-run-orb" aria-hidden="true">
        <svg className="sb-run-wave" viewBox="0 0 32 32" fill="none" stroke="currentColor">
          <path opacity=".55" strokeWidth="4" d="M-4 18C3 13 9 23 16 18S29 13 36 18" />
          <path strokeWidth="1" d="M-4 18C3 13 9 23 16 18S29 13 36 18" />
        </svg>
      </span>)}
    {done && <span className="sb-run-done" aria-hidden="true"><Icon name="check" /></span>}
  </>
}
