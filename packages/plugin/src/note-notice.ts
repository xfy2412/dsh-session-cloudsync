/**
 * 注入笔记摘要的消息与去重。
 *
 * 用 `source.hash` 标记最近一次注入的渲染文本；首 turn、hash 变化、或之前注入的
 * 消息被压缩移出可见 surface 时重新注入。消息走 `agent/pre-step`，只在用户 turn
 * 或压缩后的续跑步骤落盘。
 *
 * @module dsh-session-cloudsync/note-notice
 */
import { randomUUID } from 'node:crypto'
import type { NotesContext } from './notes.ts'
import type { SessionEventLike } from './device-notice.ts'

/** 判定注入是否仍可见所需的最小 session 形状。 */
export interface NotesSurfaceSessionLike {
  readonly surface?: { readonly nodes?: readonly number[] }
}

/** 本插件注入消息的 source.kind。 */
export const NOTE_SOURCE_KIND = 'session-cloudsync'

/** 注入消息的 source.form；用 notice 走提示行，不影响会话列表。 */
export const NOTE_SOURCE_FORM = 'notice'

/** 笔记摘要消息。 */
export interface NotesContextMessage {
  readonly role: 'user'
  readonly id: string
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly source: {
    readonly kind: typeof NOTE_SOURCE_KIND
    readonly form: typeof NOTE_SOURCE_FORM
    readonly summary: string
    readonly hash: string
    readonly noteCount: number
  }
}

/**
 * 构造一条 notes 摘要消息。
 * @param context - `renderNotesContext()` 的结果。
 * @param id - 消息 id；测试可传固定值。
 */
export function noteContextMessage(context: NotesContext, id: string = randomUUID()): NotesContextMessage {
  const count = context.count
  return {
    role: 'user',
    id,
    content: [{
      type: 'text',
      text: context.text === ''
        ? '<notes-context version="2">\n当前没有可用笔记。\n</notes-context>'
        : context.text,
    }],
    source: {
      kind: NOTE_SOURCE_KIND,
      form: NOTE_SOURCE_FORM,
      summary: count === 0 ? '当前没有笔记' : `已带入 ${count} 条笔记`,
      hash: context.hash,
      noteCount: count,
    },
  }
}

/**
 * 找最近一条带 hash 的本插件注入消息。
 * @param events - `session.snapshotEvents()`。
 * @returns 索引与 hash；没有时 undefined。
 */
export function lastNotesMarker(events: readonly SessionEventLike[]): { readonly index: number; readonly hash: string } | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined || event.type !== 'user/message') continue
    if (event.data === null || typeof event.data !== 'object') continue
    const source = (event.data as { readonly source?: unknown }).source
    if (source === null || typeof source !== 'object') continue
    const record = source as Record<string, unknown>
    if (record['kind'] !== NOTE_SOURCE_KIND) continue
    if (typeof record['hash'] !== 'string' || record['hash'] === '') continue
    return { index, hash: record['hash'] }
  }
  return undefined
}

/**
 * 最近一条 notes 注入之后是否发生过成功完成的上下文压缩。
 * @param events - 会话事件。
 * @param markerIndex - 注入消息索引。
 */
export function hasCompactionAfter(events: readonly SessionEventLike[], markerIndex: number): boolean {
  for (let index = markerIndex + 1; index < events.length; index += 1) {
    const event = events[index]
    if (event === undefined || event.type !== 'compaction/end') continue
    if (event.data !== null && typeof event.data === 'object') {
      const error = (event.data as { readonly error?: unknown }).error
      if (error !== undefined && error !== null && error !== '') continue
    }
    return true
  }
  return false
}

/**
 * 最近一条笔记注入是否已被上下文压缩移出可见 surface。
 *
 * 有 DSH surface 时按当前活跃节点判断（与系统提示/agent-instructions 的
 * 重注判定一致）；旧宿主没有 surface 时退回扫描原始日志里的 compaction/end。
 * 只新增依赖稳定的 `surface.nodes`，不新增对已弃用 `eventAt()` 的调用。
 * @param session - 当前会话（可选 surface）。
 * @param events - 原始会话日志。
 * @param marker - 最近一条笔记注入；没有注入时 undefined。
 * @returns marker 不再可见（或旧路径确认压过）时为 true。
 */
export function notesMarkerHidden(
  session: NotesSurfaceSessionLike | undefined,
  events: readonly SessionEventLike[],
  marker: { readonly index: number } | undefined,
): boolean {
  if (marker === undefined) return false
  const nodes = session?.surface?.nodes
  const seq = events[marker.index]?.seq
  if (Array.isArray(nodes) && typeof seq === 'number') {
    return !nodes.includes(seq)
  }
  return hasCompactionAfter(events, marker.index)
}

/**
 * 这一步是否值得读取/渲染笔记。
 * 用户 turn 常规检查；非用户续跑步骤只在压缩移除了上一条摘要时检查。
 */
export function shouldCheckNotesNotice(hasHumanMessage: boolean, markerHidden: boolean): boolean {
  return hasHumanMessage || markerHidden
}

/**
 * 是否需要注入。
 * @param events - 会话事件。
 * @param hash - 当前渲染文本的 hash。
 * @param hasNotes - 当前是否有可用笔记（空摘要也允许在删除后注入一次空标记）。
 * @param markerHidden - notesMarkerHidden 的结果；未传时保留仅按原始日志判定的旧语义。
 */
export function shouldInjectNotes(
  events: readonly SessionEventLike[],
  hash: string,
  hasNotes: boolean,
  markerHidden?: boolean,
): boolean {
  const marker = lastNotesMarker(events)
  if (marker === undefined) return hasNotes
  if (markerHidden === true) return true
  if (marker.hash !== hash) return true
  if (markerHidden === false) return false
  return hasCompactionAfter(events, marker.index)
}

/** 把 notes 摘要插到决策消息最前面。 */
export function prependNotes<T extends { readonly messages: readonly unknown[] }>(decision: T, message: NotesContextMessage): T {
  return { ...decision, messages: [message, ...decision.messages] }
}
