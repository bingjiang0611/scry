import type { ReactNode } from 'react'

import './field-message.css'

type FieldMessageProps = {
  id?: string
  /** error: what an action returned; hint: standing guidance; neither: reserved room. */
  tone?: 'error' | 'hint'
  /** Only a message that arrives because of a user action interrupts the reader. */
  role?: 'alert' | 'status'
  children?: ReactNode
}

/**
 * The one line a field or a form keeps for a hint or an error. The room is there
 * in every state — empty, hint, error — so a message appearing never moves the
 * controls below it. A message longer than the room wraps inside it.
 */
export function FieldMessage({ id, tone, role, children }: FieldMessageProps) {
  const empty = children === undefined || children === null || children === '' || children === false
  return (
    <p
      id={id}
      className="field-message"
      data-tone={empty ? undefined : (tone ?? 'hint')}
      role={empty ? undefined : role}
    >
      {empty ? null : children}
    </p>
  )
}