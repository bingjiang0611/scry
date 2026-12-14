import { forwardRef, useRef, type ButtonHTMLAttributes, type HTMLAttributes, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { prefersReducedMotion } from '../../motion'
import { useBrowserLayoutEffect } from '../../hooks/usePresence'
import { Icon } from './Icon'


/**
 * Command menus (WAI-ARIA menu pattern). The primitive owns the surface, the item
 * contract, keyboard movement and the shared open motion; the caller owns placement,
 * open state and dismissal, because those differ per menu (anchored picker, context
 * menu, portal).
 *
 * Pickers with a search field or extra controls in a row are panels, not menus
 * (role="dialog" or a listbox), and do not use this.
 */

const ITEM_SELECTOR = ['menuitem', 'menuitemradio', 'menuitemcheckbox']
  .map((role) => `[role="${role}"]:not(:disabled):not([aria-disabled="true"])`).join(',')

type MenuItemNode = { focus: () => void; textContent: string | null; getAttribute: (name: string) => string | null }
type MenuNode = { querySelectorAll: (selector: string) => ArrayLike<MenuItemNode> } | null

export function menuItems(menu: MenuNode): MenuItemNode[] {
  return Array.from(menu?.querySelectorAll(ITEM_SELECTOR) ?? [])
}

const itemLabel = (item: MenuItemNode): string =>
  (item.getAttribute('aria-label') ?? item.textContent ?? '').trim().toLocaleLowerCase()

/**
 * Index of the item a key moves focus to, or -1 when the key is not a menu key.
 * Arrows wrap; Home/End go to the ends; a printable character moves to the next item
 * whose label starts with it (typeahead), searching forward from the current item.
 */
export function nextMenuIndex(key: string, current: number, labels: readonly string[]): number {
  const count = labels.length
  if (count === 0) return -1
  if (key === 'ArrowDown') return current < 0 ? 0 : (current + 1) % count
  if (key === 'ArrowUp') return current < 0 ? count - 1 : (current - 1 + count) % count
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  if (key.length !== 1 || !key.trim()) return -1
  const char = key.toLocaleLowerCase()
  for (let step = 1; step <= count; step += 1) {
    const index = (current + step + count) % count
    if (labels[index].startsWith(char)) return index
  }
  return -1
}

/**
 * Moves focus inside a menu for a key press. Returns whether the key was handled, so a
 * caller can layer its own keys (Tab, Escape, submenus) around it.
 */
export function menuKeyDown(
  event: { key: string; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; preventDefault: () => void },
  menu: MenuNode
): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey) return false
  const items = menuItems(menu)
  const active: unknown = typeof document === 'undefined' ? null : document.activeElement
  const index = nextMenuIndex(event.key, items.findIndex((item) => item === active), items.map(itemLabel))
  if (index < 0) return false
  event.preventDefault()
  items[index].focus()
  return true
}

type MenuProps = HTMLAttributes<HTMLDivElement> & {
  label: string
}

/** The menu scales out of the corner that touches the box it was opened from. */
function alignOrigin(node: HTMLDivElement): void {
  const box = node.getBoundingClientRect()
  // offsetParent is the anchor wrapper for anchored menus; the viewport centre stands in
  // for cursor- and portal-placed menus, which have no anchor element.
  const anchor = node.offsetParent instanceof HTMLElement ? node.offsetParent.getBoundingClientRect() : null
  const anchorX = anchor ? anchor.left + anchor.width / 2 : window.innerWidth / 2
  const anchorY = anchor ? anchor.top + anchor.height / 2 : window.innerHeight / 2
  const x = anchorX < box.left + box.width / 2 ? 0 : 100
  const y = anchorY < box.top + box.height / 2 ? 0 : 100
  node.style.transformOrigin = `${x}% ${y}%`
}

/** Items fade in with a short interval so the surface reads as one opening, not a swap. */
function stagger(node: HTMLDivElement): void {
  Array.from(node.querySelectorAll<HTMLElement>(ITEM_SELECTOR)).forEach((item, index) => {
    item.style.setProperty('--mi', String(index))
  })
}

/**
 * Marks the labels this menu had to clip, so a row can fade into its edge instead of
 * ending in an ellipsis, and keeps the full text reachable on that row. One pass per
 * open and per resize, never per frame or per row.
 */
function useClippedLabels(ref: RefObject<HTMLElement | null>): void {
  useBrowserLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const mark = (): void => {
      for (const label of node.querySelectorAll<HTMLElement>('.mitem-label')) {
        const clipped = label.scrollWidth > label.clientWidth + 1
        label.toggleAttribute('data-cut', clipped)
        const item = label.closest<HTMLElement>('.mitem')
        if (!item) continue
        if (!clipped) {
          if (item.dataset.menuTitle !== 'true') continue
          item.removeAttribute('title')
          delete item.dataset.menuTitle
        } else if (!item.title) {
          item.title = label.textContent ?? ''
          item.dataset.menuTitle = 'true'
        }
      }
    }
    mark()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(mark)
    observer.observe(node)
    return () => observer.disconnect()
  }, [ref])
}

/** The menu surface. `className` carries placement and test hooks only. */
export const Menu = forwardRef<HTMLDivElement, MenuProps>(function Menu({ label, className, onKeyDown, children, ...rest }, ref) {
  const surface = useRef<HTMLDivElement | null>(null)
  const spotlightRef = useRef<HTMLSpanElement | null>(null)
  useClippedLabels(surface)
  const attach = (node: HTMLDivElement | null): void => {
    surface.current = node
    if (typeof ref === 'function') ref(node)
    else if (ref) ref.current = node
  }
  // Origin and stagger are read before paint: the entry keyframes then start from the
  // trigger's corner with every item still hidden.
  useBrowserLayoutEffect(() => {
    const node = surface.current
    if (!node || prefersReducedMotion()) return
    alignOrigin(node)
    stagger(node)
  }, [])
  const moveSpotlight = (target: EventTarget | null): void => {
    const node = surface.current
    const spotlight = spotlightRef.current
    if (!node || !spotlight || prefersReducedMotion()) return
    const item = target instanceof Element ? target.closest(ITEM_SELECTOR) : null
    if (!(item instanceof HTMLElement) || !node.contains(item)) return
    const box = item.getBoundingClientRect()
    const surfaceBox = node.getBoundingClientRect()
    spotlight.style.width = `${box.width}px`
    spotlight.style.height = `${box.height}px`
    spotlight.style.transform = `translate(${box.left - surfaceBox.left}px, ${box.top - surfaceBox.top}px)`
    node.dataset.spotlight = 'on'
  }
  const hideSpotlight = (): void => { delete surface.current?.dataset.spotlight }
  const keyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    onKeyDown?.(event)
    if (event.defaultPrevented) return
    if (menuKeyDown(event, event.currentTarget)) moveSpotlight(document.activeElement)
  }
  return <div {...rest} ref={attach} role="menu" aria-label={label} className={className ? `menu-surface ${className}` : 'menu-surface'} onKeyDown={keyDown}
    onPointerOver={(event) => moveSpotlight(event.target)} onPointerLeave={hideSpotlight} onBlur={hideSpotlight}>
    <span ref={spotlightRef} className="menu-spotlight" aria-hidden="true" />
    {children}
  </div>
})

/**
 * Single-select menus keep a check column on every item, selected or not, so labels start
 * in the same column. The selected state is aria-checked; the mark is only visual.
 */
export function MenuCheck({ selected }: { selected: boolean }) {
  return <span className="menu-check" aria-hidden="true">{selected ? <Icon name="check" /> : null}</span>
}

type MenuItemProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'role'> & {
  /** Present for single-select items: renders the check column and role="menuitemradio". */
  checked?: boolean
  /** Destructive action: red label; place it last in the menu. */
  danger?: boolean
  /** Leading icon. Give every item in a menu an icon, or none. */
  icon?: ReactNode
  /** Trailing note such as a shortcut or a short state; pushed to the end of the row. */
  trailing?: ReactNode
}

export const MenuItem = forwardRef<HTMLButtonElement, MenuItemProps>(function MenuItem(
  { checked, danger, icon, trailing, className, type = 'button', children, ...rest },
  ref
) {
  const classes = ['mitem', danger && 'danger', className].filter(Boolean).join(' ')
  return <button ref={ref} type={type} role={checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={checked} className={classes} {...rest}>
    {checked !== undefined && <MenuCheck selected={checked} />}
    {icon}
    <span className="mitem-label">{children}</span>
    {trailing !== undefined && trailing !== null && <span className="mitem-trailing">{trailing}</span>}
  </button>
})

export function MenuSeparator() {
  return <div className="mdiv" role="separator" />
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <div className="mhdr" role="none">{children}</div>
}
