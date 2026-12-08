// Renders all 48 icons with the app's own stylesheet, at the three sizes the renderer uses.
// This is a fixture page, not the app shell: it proves stroke, colour tokens and box size
// come from the real CSS once the whole set is on screen at once.
import '../../src/renderer/styles.css'
import '../../src/renderer/motion.css'
import '../../src/renderer/analytics-page.css'
import '../../src/renderer/inventory-evidence.css'
import '../../src/renderer/session-evidence.css'
import '../../src/renderer/codex-alignment.css'
import './icon-fixture.css'
import { createRoot } from 'react-dom/client'
import { ICON_NAMES, Icon } from '../../src/renderer/components/primitives/Icon'

function Sheet() {
  return (
    <div className="fx">
      <header className="fx-head">
        <b>Scry UI icons</b>
        <span>真实 styles.css · svg.ico 基础规则 · 14 / 18 / 11 px</span>
      </header>
      <div className="fx-grid">
        {ICON_NAMES.map((name) => (
          <figure className="fx-cell" key={name}>
            <figcaption>{name}</figcaption>
            <div className="fx-sizes">
              <Icon name={name} />
              <Icon name={name} lg />
              <span className="fx-11"><Icon name={name} /></span>
            </div>
          </figure>
        ))}
      </div>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<Sheet />)