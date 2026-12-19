// 图标共用一套 keyline：24 网格、live area 2..22、闭合箱体 3..21 圆角 r2、圆 r9、stroke 1.5。
// icon-geometry.test.ts 校验坐标不越界、只有 square 实心、每个图标都在 24 网格上；改形状前先读那份测试。
const PATHS = {
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  copy: (
    <>
      <rect x="9" y="9" width="12" height="12" rx="2.5" />
      <path d="M15 6.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h.5" />
    </>
  ),
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="7.5" />
      <path d="m16 16 4.5 4.5" />
    </>
  ),
  folder: <path d="M3 8.5V7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.6.8l1.3 1.7H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />,
  file: (
    <>
      <path d="M13 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V10Z" />
      <path d="M13 3v7h7" />
    </>
  ),
  box: (
    <>
      <path d="m12 3.5 8.5 4.2-8.5 4.2-8.5-4.2Z" />
      <path d="m3.5 12 8.5 4.2 8.5-4.2" />
      <path d="m3.5 16.4 8.5 4.2 8.5-4.2" />
    </>
  ),
  cube: (
    <>
      <path d="M12 3.2 20.6 7.6v8.8L12 20.8 3.4 16.4V7.6Z" />
      <path d="M12 12 20.6 7.6M12 12 3.4 7.6M12 12v8.8" />
    </>
  ),
  tool: <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />,
  bulb: (
    <>
      <path d="M12 3a6.5 6.5 0 0 0-3.6 11.9c.7.5 1.1 1.4 1.1 2.2v.4h5v-.4c0-.8.4-1.7 1.1-2.2A6.5 6.5 0 0 0 12 3Z" />
      <path d="M9.5 20.5h5" />
    </>
  ),
  message: <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />,
  chart: (
    <>
      <path d="M3.5 3.5v17h17" />
      <path d="m7 15 4-4.5 3.5 3L20 6" />
    </>
  ),
  grid: (
    <>
      <rect x="3" y="3" width="8" height="8" rx="2" />
      <rect x="13" y="3" width="8" height="8" rx="2" />
      <rect x="3" y="13" width="8" height="8" rx="2" />
      <rect x="13" y="13" width="8" height="8" rx="2" />
    </>
  ),
  refresh: (
    <>
      <path d="M20 12a8 8 0 1 1-2.4-5.7" />
      <path d="M20.4 3.9v4.5H16" />
    </>
  ),
  filter: <path d="M3.5 5.5h17l-6.5 7v6.5l-4 2.5v-9Z" />,
  check: <path d="m5 13 4 4L19 7" />,
  x: <path d="M18 6 6 18M6 6l12 12" />,
  chevronRight: <path d="m9 6 6 6-6 6" />,
  chevronDown: <path d="m6 9 6 6 6-6" />,
  chevronUp: <path d="m6 15 6-6 6 6" />,
  alert: (
    <>
      <path d="M12 3.6 20.6 19.4H3.4Z" />
      <path d="M12 9.4v4" />
      <path d="M12 16.6h.01" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5.5" />
      <path d="M12 7.8h.01" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5.2l3.2 2.4" />
    </>
  ),
  lock: (
    <>
      <rect x="4" y="10.5" width="16" height="10.5" rx="2" />
      <path d="M7.5 10.5V7.6a4.5 4.5 0 0 1 9 0v2.9" />
    </>
  ),
  unlock: (
    <>
      <rect x="4" y="10.5" width="16" height="10.5" rx="2" />
      <path d="M7.5 10.5V7.6a4.5 4.5 0 0 1 8.4-2.2" />
    </>
  ),
  square: <rect x="6" y="6" width="12" height="12" rx="3" fill="currentColor" stroke="none" />,
  image: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <circle cx="8.5" cy="9.5" r="1.6" />
      <path d="m3.5 17.5 5-5 3.5 3.5L16.5 11 20.5 15" />
    </>
  ),
  send: (
    <>
      <path d="m21 3-6.6 18-3.6-7.8L3 9.6Z" />
      <path d="M21 3 10.8 13.2" />
    </>
  ),
  arrowUp: <path d="M12 19V5m-7 7 7-7 7 7" />,
  arrowLeft: <path d="M19 12H5m7-7-7 7 7 7" />,
  settings: (
    <>
      <path d="M3.5 7.5h8.5M17 7.5h3.5M3.5 16.5h3.5M12 16.5h8.5" />
      <circle cx="14.5" cy="7.5" r="2.5" />
      <circle cx="9.5" cy="16.5" r="2.5" />
    </>
  ),
  overview: (
    <>
      <rect x="3" y="3" width="8" height="11" rx="2" />
      <rect x="13" y="3" width="8" height="6" rx="2" />
      <rect x="13" y="11" width="8" height="10" rx="2" />
      <rect x="3" y="16" width="8" height="5" rx="2" />
    </>
  ),
  summary: (
    <>
      <path d="M9 6.5h11.5M9 12h11.5M9 17.5h11.5" />
      <path d="M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01" />
    </>
  ),
  diff: (
    <>
      <path d="M12 3.5v17" />
      <path d="M5 8.5h4.5M7.25 6.25v4.5" />
      <path d="M14.5 15.5h4.5" />
    </>
  ),
  terminal: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="m7.5 9.5 3 2.5-3 2.5" />
      <path d="M13 15h4" />
    </>
  ),
  agents: (
    <>
      <rect x="3.5" y="7" width="17" height="11.5" rx="3.5" />
      <path d="M12 3.5V7" />
      <circle cx="12" cy="3.5" r="1.2" />
      <path d="M9 11.5h.01M15 11.5h.01M9.5 15h5" />
    </>
  ),
  panel: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M15.5 4v16" />
    </>
  ),
  sidebar: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M8.5 4v16" />
    </>
  ),
  activity: <path d="M4 7h16M7.5 12h9M10.5 17h3" />,
  laptop: (
    <>
      <rect x="4" y="5.5" width="16" height="10.5" rx="1.5" />
      <path d="M2 18.5h20" />
    </>
  ),
  server: (
    <>
      <rect x="3" y="4" width="18" height="7" rx="2" />
      <rect x="3" y="13" width="18" height="7" rx="2" />
      <path d="M7 7.5h.01M7 16.5h.01" />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <ellipse cx="12" cy="12" rx="4" ry="9" />
    </>
  ),
  plug: (
    <>
      <path d="M9 3.5v4M15 3.5v4" />
      <path d="M6.5 7.5h11v2.8a5.5 5.5 0 0 1-11 0Z" />
      <path d="M12 15.8v4.7" />
    </>
  ),
  expand: <path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" />,
  collapse: <path d="M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5" />,
  trash: (
    <>
      <path d="M4 7h16" />
      <path d="M9.5 7V4.5h5V7" />
      <path d="M6.5 7l.9 11.6A2 2 0 0 0 9.4 20.5h5.2a2 2 0 0 0 2-1.9L17.5 7" />
    </>
  ),
  pin: (
    <>
      <path d="M9 3.5h6l-.8 6.6a2 2 0 0 0 .5 1.7l3.3 3a1 1 0 0 1-.7 1.7H6.7A1 1 0 0 1 6 14.8l3.3-3a2 2 0 0 0 .5-1.7Z" />
      <path d="M12 16.5V21" />
    </>
  ),
  archive: (
    <>
      <rect x="3" y="4.5" width="18" height="5" rx="1.5" />
      <path d="M5 9.5v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8" />
      <path d="M10 13.5h4" />
    </>
  ),
  undo: (
    <>
      <path d="M4 9.5h11.5a4.5 4.5 0 0 1 0 9H9.5" />
      <path d="m8 5.5-4 4 4 4" />
    </>
  ),
  edit: (
    <>
      <path d="M12.5 20H21" />
      <path d="M16.4 3.6a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </>
  ),
  compose: (
    <>
      <path d="M12 3.5H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7" />
      <path d="M18.4 2.6a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4Z" />
    </>
  ),
  branch: (
    <>
      <circle cx="7" cy="5.5" r="2" />
      <circle cx="7" cy="18.5" r="2" />
      <circle cx="17" cy="5.5" r="2" />
      <path d="M7 7.5v9" />
      <path d="M17 7.5v2.5a4 4 0 0 1-4 4H7" />
    </>
  )
}

export type IconName = keyof typeof PATHS

export const ICON_NAMES = Object.keys(PATHS) as IconName[]

export function Icon({ name, lg, className }: { name: IconName; lg?: boolean; className?: string }) {
  return (
    <svg className={`ico${lg ? ' ico-lg' : ''}${className ? ' ' + className : ''}`} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {PATHS[name]}
    </svg>
  )
}