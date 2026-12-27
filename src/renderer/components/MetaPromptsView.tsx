import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { filterMetaPrompts, META_PROMPT_TITLE_LIMIT, readMetaPrompts, writeMetaPrompts, type MetaPrompt } from '../meta-prompts'
import { ModalFrame, requestModalClose } from './Modals'
import type { PresenceCloseReason } from '../hooks/usePresence'
import { Icon } from './primitives/Icon'
import { EmptyState } from './primitives/EmptyState'
import { EmptyStateArtwork } from './primitives/EmptyStateArtwork'
import { useFirstReadyList } from '../hooks/useFirstReadyList'
import { ModalCloseButton } from './primitives/ModalCloseButton'
import { META_PROMPT_COPY, MODAL_COPY } from '../constants/copy'
import './meta-prompts.css'
import { Button } from './primitives/Button'
import { IconButton } from './primitives/IconButton'
import { FieldMessage } from './primitives/FieldMessage'
import { useCopyFeedback } from '../hooks/useCopyFeedback'

type LibraryState = { status: 'ready'; prompts: MetaPrompt[] } | { status: 'error'; error: string }
type Notice = { error: boolean; text: string }

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error)

function loadLibrary(): LibraryState {
  try {
    return { status: 'ready', prompts: readMetaPrompts(window.localStorage) }
  } catch (error) {
    return { status: 'error', error: errorMessage(error) }
  }
}

export function MetaPromptsView({ onBack, onInsert }: {
  onBack: () => void
  onInsert?: (body: string) => void
}) {
  const [library, setLibrary] = useState<LibraryState>(loadLibrary)
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [editor, setEditor] = useState<{ prompt: MetaPrompt | null } | null>(null)
  const [deleting, setDeleting] = useState<MetaPrompt | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const deleteTitleId = useId()
  const listMotion = useFirstReadyList(library.status === 'ready')
  useEffect(() => { searchRef.current?.focus() }, [])

  const prompts = library.status === 'ready' ? library.prompts : []
  const visible = filterMetaPrompts(prompts, query)
  const selected = visible.find(prompt => prompt.id === selectedId) ?? visible[0]

  const persist = (next: MetaPrompt[]): boolean => {
    try {
      writeMetaPrompts(window.localStorage, next)
      setLibrary({ status: 'ready', prompts: next })
      setNotice(null)
      return true
    } catch (error) {
      setNotice({ error: true, text: `保存失败：${errorMessage(error)}。原提示词未被更改。` })
      return false
    }
  }
  const save = (title: string, body: string): void => {
    if (!editor || library.status !== 'ready') return
    const prompt: MetaPrompt = { id: editor.prompt?.id ?? crypto.randomUUID(), title, body }
    const next = editor.prompt
      ? prompts.map(item => item.id === prompt.id ? prompt : item)
      : [prompt, ...prompts]
    if (!persist(next)) return
    setQuery('')
    setSelectedId(prompt.id)
    setEditor(null)
    setNotice({ error: false, text: '提示词已保存' })
  }
  const remove = (): void => {
    if (!deleting || library.status !== 'ready') return
    if (!persist(prompts.filter(prompt => prompt.id !== deleting.id))) return
    setDeleting(null)
    setNotice({ error: false, text: '提示词已删除' })
  }

  return (
    <section className="meta-prompts-view" aria-label="Meta Prompts 提示词库">
      <header className="mp-header">
        <div><h1>Meta Prompts</h1></div>
        <div className="mp-actions">
          <Button variant="quiet" onClick={onBack}>返回会话</Button>
          <Button variant={prompts.length ? 'primary' : 'secondary'} disabled={library.status !== 'ready'} onClick={() => { setNotice(null); setEditor({ prompt: null }) }}><Icon name="plus" /> {META_PROMPT_COPY.create}</Button>
        </div>
      </header>
      {library.status === 'error' ? (
        <EmptyState size="page" title={META_PROMPT_COPY.readFailed} picture="alert" announcement="alert"
          description={META_PROMPT_COPY.readFailedDetail}
          actions={[{ label: META_PROMPT_COPY.readAgain, intent: 'secondary', icon: 'refresh', onClick: () => setLibrary(loadLibrary()) }]} />
      ) : (
        <div className="mp-layout">
          <aside className="mp-list" aria-label="提示词列表">
            <label className="mp-search"><Icon name="search" /><input ref={searchRef} type="search" aria-label="搜索提示词" placeholder="搜索标题或正文…" value={query} onChange={event => setQuery(event.target.value)} /></label>
            <div className="mp-list-count">{query.trim() ? `${visible.length} 条匹配` : `${prompts.length} 条提示词`}</div>
            <div className={`mp-rows ${listMotion.className}`}>
              {visible.map((prompt, index) => (
                <div key={prompt.id} className={`mp-row motion-stagger-item${selected?.id === prompt.id ? ' selected' : ''}`} style={listMotion.itemStyle(index)}>
                  <button type="button" className="mp-row-select" aria-pressed={selected?.id === prompt.id} onClick={() => setSelectedId(prompt.id)}>
                    <strong>{prompt.title}</strong><span>{prompt.body.split('\n')[0]}</span>
                  </button>
                  <RowCopyButton prompt={prompt} />
                </div>
              ))}
            </div>
          </aside>
          <article className="mp-detail" aria-label="提示词详情">
            {selected ? <>
              <header className="mp-detail-header"><h2>{selected.title}</h2><div className="mp-actions">
                <IconButton label="编辑提示词" title="编辑" onClick={() => { setNotice(null); setEditor({ prompt: selected }) }}><Icon name="edit" /></IconButton>
                <IconButton label="删除提示词" title="删除" onClick={() => { setNotice(null); setDeleting(selected) }}><Icon name="trash" /></IconButton>
              </div></header>
              <pre className="mp-body">{selected.body}</pre>
              <PromptFooter key={selected.id} prompt={selected} onInsert={onInsert} />
            </> : query.trim() ? <EmptyState size="page" announcement="polite" title={META_PROMPT_COPY.noResults(query)}
              description={META_PROMPT_COPY.noResultsDetail}
              actions={[{ label: META_PROMPT_COPY.clearSearch, intent: 'secondary', onClick: () => { setQuery(''); searchRef.current?.focus() } }]} />
              : <EmptyState size="page" title={META_PROMPT_COPY.libraryEmpty} description={META_PROMPT_COPY.libraryEmptyDetail}
                picture={<EmptyStateArtwork scene="prompt-library" />}
                actions={[{ label: META_PROMPT_COPY.create, onClick: () => { setNotice(null); setEditor({ prompt: null }) } }]} />}
          </article>
        </div>
      )}
      {/* Saving and deleting already show their result (the editor closes, the list changes);
          the outcome is only announced. Errors stay inside the dialog that caused them. */}
      {notice && !notice.error && !editor && !deleting && <p className="visually-hidden" role="status">{notice.text}</p>}
      {editor && <PromptEditor prompt={editor.prompt} error={notice?.error ? notice.text : null} onSave={save} onClose={() => { setEditor(null); setNotice(null) }} />}
      {deleting && <ModalFrame labelledBy={deleteTitleId} className="mp-delete-modal" onClose={reason => { setDeleting(null); if (reason !== 'button') setNotice(null) }}>
        <div className="modal-head"><b id={deleteTitleId}>删除这条提示词？</b><ModalCloseButton aria-label={MODAL_COPY.cancelDelete} onClick={() => requestModalClose()} /></div>
        <div className="mp-delete-content"><p>「{deleting.title}」将从本机提示词库移除，无法撤销。</p><FieldMessage tone="error" role="alert">{notice?.error ? notice.text : null}</FieldMessage></div>
        <footer className="modal-foot mp-modal-footer"><Button onClick={() => requestModalClose()}>取消</Button><Button variant="danger" onClick={remove}>删除</Button></footer>
      </ModalFrame>}
    </section>
  )
}

/**
 * Copy feedback sits next to the copy button: the icon turns into a check and a short
 * status says what was copied; a failure stays, with its reason, until the next try.
 * Keyed by prompt, so a result never carries over to another prompt.
 */
function PromptFooter({ prompt, onInsert }: { prompt: MetaPrompt; onInsert?: (body: string) => void }) {
  const promptCopy = useCopyFeedback()
  const { state } = promptCopy.status
  const copyStatus = state === 'copied' ? `已复制「${prompt.title}」`
    : promptCopy.status.state === 'failed' ? `复制失败：${promptCopy.status.reason}。可以选择正文手动复制。`
      : onInsert ? '' : META_PROMPT_COPY.targetUnavailable
  return <footer className="mp-detail-footer">
    <span>{Array.from(prompt.body).length} 字 · 纯文本</span>
    {/* One line, always present: the status grows inside its room instead of pushing the actions. */}
    <p className={state === 'failed' ? 'mp-copy-status error' : 'mp-copy-status'} role={state === 'failed' ? 'alert' : 'status'} title={copyStatus || undefined}>
      {copyStatus}
    </p>
    <div className="mp-actions">
      <Button disabled={!onInsert} title={onInsert ? undefined : META_PROMPT_COPY.targetUnavailable}
        onClick={() => onInsert?.(prompt.body)}>放入当前会话</Button>
      <Button variant="primary" onClick={() => promptCopy.copy(prompt.body)}><Icon name={state === 'copied' ? 'check' : 'copy'} /> 复制提示词</Button>
    </div>
  </footer>
}

/**
 * The list's copy shortcut confirms on itself: the icon turns into a check and the result is
 * announced. A failure stays visible under the row until the next try. The live regions only
 * exist while there is something to say, so an idle list adds no empty status elements.
 */
function RowCopyButton({ prompt }: { prompt: MetaPrompt }) {
  const rowCopy = useCopyFeedback()
  const { status } = rowCopy
  return <>
    <IconButton label={`复制：${prompt.title}`} title="复制提示词" onClick={() => rowCopy.copy(prompt.body)}>
      <Icon name={status.state === 'copied' ? 'check' : 'copy'} />
    </IconButton>
    {status.state === 'copied' && <span className="visually-hidden" role="status">{`已复制「${prompt.title}」`}</span>}
    {status.state === 'failed' && <p className="mp-row-copy-error motion-grow" role="alert">{`复制失败：${status.reason}`}</p>}
  </>
}

function PromptEditor({ prompt, error, onSave, onClose }: {
  prompt: MetaPrompt | null
  error: string | null
  onSave: (title: string, body: string) => void
  onClose: () => void
}) {
  const titleId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [title, setTitle] = useState(prompt?.title ?? '')
  const [body, setBody] = useState(prompt?.body ?? '')
  const [discarding, setDiscarding] = useState(false)
  const changed = title !== (prompt?.title ?? '') || body !== (prompt?.body ?? '')
  const canClose = (reason: PresenceCloseReason): boolean => {
    if (changed && reason !== 'confirm') { setDiscarding(true); return false }
    return true
  }
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    onSave(title.trim(), body)
  }
  return (
    <ModalFrame labelledBy={titleId} initialFocusRef={inputRef} className="mp-editor-modal" canClose={canClose} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="modal-head"><b id={titleId}>{prompt ? '编辑提示词' : '新建提示词'}</b><ModalCloseButton aria-label={MODAL_COPY.closePromptEditor} onClick={() => requestModalClose()} /></div>
        <div className="mp-editor-fields">
          <label>标题<input ref={inputRef} required maxLength={META_PROMPT_TITLE_LIMIT} value={title} placeholder="例如：先写方案，再开始实现" onChange={event => setTitle(event.target.value)} /></label>
          <label>提示词正文<textarea required value={body} placeholder="写下你希望重复使用的指令…" onChange={event => setBody(event.target.value)} /></label>
          <div className="mp-editor-meta"><span>{Array.from(body).length} 字</span></div>
          <FieldMessage tone="error" role="alert">{error}</FieldMessage>
        </div>
        {discarding
          ? <div className="mp-discard" role="alert"><strong>{META_PROMPT_COPY.discardTitle}</strong><p>{META_PROMPT_COPY.discardDescription}</p><div className="mp-actions"><Button onClick={() => setDiscarding(false)}>{META_PROMPT_COPY.continueEditing}</Button><Button variant="danger" onClick={() => requestModalClose('confirm')}>{META_PROMPT_COPY.discardChanges}</Button></div></div>
          : <footer className="modal-foot mp-modal-footer"><Button onClick={() => requestModalClose()}>{META_PROMPT_COPY.cancel}</Button><Button variant="primary" type="submit" disabled={!title.trim() || !body.trim()}>{META_PROMPT_COPY.save}</Button></footer>}
      </form>
    </ModalFrame>
  )
}
