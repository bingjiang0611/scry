// 累积会话 diff 快照每轮都重写同一份文件清单与 patch 正文，是大会话 archive 体积的主因
// （用户真实会话 407 MB / 40 轮里 369 MB 是同一份快照的两份拷贝）。这里把 patch 正文写入
// 内容寻址的 trace-content 库，turn 文件只留引用与一段有界预览：证据不删，重复字节去重。
//
// 只有 session 级快照（`session_diff` / `session_diff_preview`）与从不展示的
// `turnEvidence.diff` 走引用；单轮 `turn_diff` 仍保持 inline，因为历史页会按轮展示它。
// 读取端恢复页面内单轮的旧引用，以及最新一条 session 快照；不展开历史累积快照。
import { SESSION_DIFF_PREVIEW_STAGE, SESSION_DIFF_STAGE, TURN_DIFF_PREVIEW_STAGE, TURN_DIFF_STAGE, type DiffFile } from '../shared/turn-diff'
import type { ToolContent } from '../shared/tool-content'
import type { TraceEvent } from '../shared/trace'
import { readRecorderContent, writeRecorderContentBatch } from '../shared/turn-capture/content-store'
import { APP_TRACE_CONTENT_SOURCE, appTraceContentRoot } from './trace-tool-content'
import type { TraceArchiveTurn } from './transcript-archive'


function isSessionSnapshotStage(stage: string): boolean {
  return stage === SESSION_DIFF_STAGE || stage === SESSION_DIFF_PREVIEW_STAGE
}

/** 终态 TurnDiffSnapshot 与 canonical TurnDiffSnapshotRecord 都只靠文件清单承载 patch 正文。 */
interface PatchBearingSnapshot {
  files: DiffFile[]
}

function needsReference(file: DiffFile, thresholdBytes: number): boolean {
  return typeof file.patch === 'string' &&
    file.patch.length >= thresholdBytes &&
    !file.patchContent?.contentRef
}

// 这些快照的正文没有任何内联展示路径：终态快照只在页面最新一条被按引用读回，
// evidence 从不进入渲染页。留 2 KB 预览等于把同一份快照在每轮再存一遍。
function needsPreviewDrop(file: DiffFile): boolean {
  return Boolean(file.patchContent?.contentRef && file.patchContent.content)
}

async function externalizeSnapshot(
  root: string,
  snapshot: PatchBearingSnapshot | undefined,
  thresholdBytes: number,
  copies: WeakMap<DiffFile, DiffFile>
): Promise<boolean> {
  if (!snapshot || !Array.isArray(snapshot.files)) return false
  let changed = false
  // Canonical evidence may share its file list with turn_diff. Replacing those patches
  // must not strip the inline evidence from the per-turn snapshot.
  snapshot.files = snapshot.files.map(file => {
    let copy = copies.get(file)
    if (!copy) {
      copy = { ...file }
      copies.set(file, copy)
    }
    return copy
  })
  for (const file of snapshot.files) {
    if (needsPreviewDrop(file)) {
      file.patchContent = { ...file.patchContent!, content: '', savedBytes: 0 }
      changed = true
    }
  }
  // Only this already-held snapshot is a batch. File bytes and each published link still
  // get their durability barriers; common ancestor preparation is not repeated per patch.
  const pending = [...new Set(snapshot.files.filter(file => needsReference(file, thresholdBytes)))]
  const refs = await writeRecorderContentBatch(root, pending.map(file => file.patch!), 'utf8')
  for (const [index, file] of pending.entries()) {
    const patchContent: ToolContent = {
      content: '',
      contentRef: refs[index],
      encoding: 'utf8',
      savedBytes: 0,
      source: APP_TRACE_CONTENT_SOURCE,
      sourceCompleteness: 'complete',
      redaction: 'not_run',
      storage: 'complete',
      reasons: []
    }
    file.patchContent = patchContent
    delete file.patch
    changed = true
  }
  return changed
}

/**
 * 把一轮里 session 级 diff 快照与 turnEvidence diff 的 patch 正文转成内容引用。
 * `turn_diff` 保持 inline：历史页会按轮展示它，换引用会让既有 UI 失去正文。
 */
export async function externalizeTraceDiffPatches(
  userDataDir: string,
  cwd: string,
  turn: TraceArchiveTurn
): Promise<{ turn: TraceArchiveTurn; changed: boolean }> {
  const root = appTraceContentRoot(userDataDir, cwd)
  // Preserve sharing within the archived copies, without mutating the original turn files
  // or publishing the same shared file twice.
  const copies = new WeakMap<DiffFile, DiffFile>()
  let changed = false
  for (const item of turn.items) {
    if (isSessionSnapshotStage(item.stage)) {
      // 这些快照不进渲染页，不必为小 patch 保留 inline。
      changed = await externalizeSnapshot(root, item.turnDiff, 1, copies) || changed
    }
  }
  // Canonical evidence 从不进入渲染页，两份快照都可以只留引用。
  const evidenceDiffs = turn.turnEvidence?.diff.value
  if (Array.isArray(evidenceDiffs)) {
    for (const snapshot of evidenceDiffs) {
      changed = await externalizeSnapshot(root, snapshot, 1, copies) || changed
    }
  }
  return { turn, changed }
}

/** 取回并校验 patch 正文；内容缺失或损坏时传播读取错误，不伪造空白 patch。 */
const PATCH_HYDRATION_CONCURRENCY = 16

async function hydrateSnapshot(root: string, snapshot: PatchBearingSnapshot | undefined): Promise<void> {
  if (!snapshot || !Array.isArray(snapshot.files)) return
  const pending = snapshot.files.flatMap(file => {
    const ref = file.patchContent?.contentRef
    return file.patch === undefined && ref ? [{ file, ref }] : []
  })
  for (let index = 0; index < pending.length; index += PATCH_HYDRATION_CONCURRENCY) {
    await Promise.all(pending.slice(index, index + PATCH_HYDRATION_CONCURRENCY).map(async ({ file, ref }) => {
      file.patch = await readRecorderContent(root, ref)
    }))
  }
}

/**
 * 页面组装后恢复每轮旧引用及最新终态/预览 session 快照的正文。
 * 其余轮次的累积快照不出现在跨 IPC 的页里，因此不必读回。
 */
export async function hydrateNewestSessionSnapshots(
  userDataDir: string,
  cwd: string,
  turns: readonly TraceArchiveTurn[]
): Promise<void> {
  const root = appTraceContentRoot(userDataDir, cwd)
  const hydrated = new Set<string>()
  for (let index = turns.length - 1; index >= 0; index--) {
    for (let itemIndex = turns[index].items.length - 1; itemIndex >= 0; itemIndex--) {
      const item: TraceEvent = turns[index].items[itemIndex]
      // Older archives may have reference-only turn patches from shared canonical file lists.
      if (item.stage === TURN_DIFF_STAGE || item.stage === TURN_DIFF_PREVIEW_STAGE) {
        await hydrateSnapshot(root, item.turnDiff)
      } else if (isSessionSnapshotStage(item.stage) && !hydrated.has(item.stage)) {
        hydrated.add(item.stage)
        await hydrateSnapshot(root, item.turnDiff)
      }
    }
  }
}
