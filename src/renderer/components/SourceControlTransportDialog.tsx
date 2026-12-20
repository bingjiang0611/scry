import type { ScRemote, ScRepository } from '@shared/source-control'
import { sourceControlTransportCopy as copy } from '../constants/source-control-copy'
import { ModalFrame, requestModalClose } from './Modals'
import { Notice } from './primitives/Notice'
import { Button } from './primitives/Button'
import { ModalCloseButton } from './primitives/ModalCloseButton'
import { MODAL_COPY } from '../constants/copy'

export function SourceControlTransportDialog({
  repo, action, remote, destination, disabled, blocker, labelledBy,
  onRemoteChange, onClose, onConfirm
}: {
  repo: ScRepository
  action: 'push' | 'fetch'
  remote: string
  destination?: ScRemote
  disabled: boolean
  blocker: string | null | undefined
  labelledBy: string
  onRemoteChange: (remote: string) => void
  onClose: () => void
  onConfirm: () => void
}) {
  return <ModalFrame labelledBy={labelledBy} className="sc-transport-dialog" onClose={onClose}>
    <div className="modal-head">
      <b id={labelledBy}>{copy.title(action)}</b>
      <ModalCloseButton aria-label={MODAL_COPY.close} onClick={() => requestModalClose()} />
    </div>
    <div className="modal-body sc-modal-body">
      <label>{copy.remote}<select value={remote} onChange={event => onRemoteChange(event.target.value)}>
        <option value="" disabled>{copy.chooseRemote}</option>
        {repo.remotes.map(item => <option key={item.name}>{item.name}</option>)}
      </select></label>
      <pre className="sc-confirm-detail">{(action === 'push' ? destination?.pushUrls : destination?.fetchUrls)?.join('\n') ?? copy.noRemote}</pre>
      <p>{copy.detail(action, repo)}</p>
      {blocker && <Notice tone="warn" className="sc-notice" role="alert">{blocker}</Notice>}
      {!repo.remotes.length && <Notice tone="warn" className="sc-notice">{copy.missingRemote}</Notice>}
    </div>
    <div className="modal-foot sc-modal-foot">
      <Button onClick={() => requestModalClose()}>{copy.cancel}</Button>
      <Button variant="primary"
        disabled={disabled || !!blocker || !remote || (action === 'push' && (!repo.branch || !repo.head))}
        onClick={onConfirm}>{copy.confirm(action, repo.branch)}</Button>
    </div>
  </ModalFrame>
}