import type { ScRepository } from '@shared/source-control'
import { sourceControlRepositoryCopy as copy } from '../constants/source-control-copy'
import { ModalFrame, requestModalClose } from './Modals'
import { Button } from './primitives/Button'
import { ModalCloseButton } from './primitives/ModalCloseButton'
import { MODAL_COPY } from '../constants/copy'

export function SourceControlRepositoryDialog({ repo, labelledBy, onClose }: {
  repo: ScRepository
  labelledBy: string
  onClose: () => void
}) {
  return <ModalFrame labelledBy={labelledBy} className="sc-repository-dialog" onClose={onClose}>
    <div className="modal-head">
      <b id={labelledBy}>{copy.title}</b>
      <ModalCloseButton aria-label={MODAL_COPY.close} onClick={() => requestModalClose()} />
    </div>
    <div className="modal-body sc-modal-body density-scope">
      <dl className="fact-grid">
        <div className="fact"><dt className="fact-label">路径</dt><dd className="fact-value" title={repo.root}>{repo.root}</dd></div>
        <div className="fact"><dt className="fact-label">HEAD</dt><dd className="fact-value"><code>{repo.head ?? '尚无提交'}</code></dd></div>
        <div className="fact"><dt className="fact-label">分支</dt><dd className="fact-value">{repo.branch ?? 'Detached HEAD'}</dd></div>
        <div className="fact"><dt className="fact-label">上游</dt><dd className="fact-value">{repo.upstream ?? '未设置'}</dd></div>
        <div className="fact"><dt className="fact-label">跟踪引用</dt><dd className="fact-value">↑{repo.ahead ?? '未知'} ↓{repo.behind ?? '未知'}</dd></div>
        <div className="fact"><dt className="fact-label">读取时间</dt><dd className="fact-value">{new Date(repo.observedAt).toLocaleString()}</dd></div>
      </dl>
      <p className="sc-muted">{copy.note}</p>
    </div>
    <div className="modal-foot sc-modal-foot">
      <Button onClick={() => requestModalClose()}>{copy.close}</Button>
    </div>
  </ModalFrame>
}
