/** Shared Session history pagination, address validation and wire conversion. */

import {
  isAppendSurfaceEvent,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import type {
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionLogOffset as SessionLogOffsetType,
  SessionSeqCursor,
} from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import type { SessionReadWindow } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-subagent'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type {
  SessionAddress,
  SessionEventEntry,
  SessionEventsPage,
  SessionHistoryRecord,
  SessionPageRequest,
  SessionWireEvent,
} from './types.ts'

/** Message budget applied when a history request omits `maxMessages`. */
export const DEFAULT_MAX_MESSAGES = 50
/** Default encoded-byte budget for one history page or follow opening. */
export const DEFAULT_HISTORY_PAGE_BYTES = 4 * 1024 * 1024
/** Default hard encoded-byte ceiling for one history record or append-origin source group. */
export const DEFAULT_HISTORY_RECORD_BYTES = 32 * 1024 * 1024
/** Encoded bytes reserved for the transport envelope around one history-bearing frame. */
const HISTORY_FRAME_OVERHEAD_BYTES = 1024
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])
const COMPLETE_SURFACE_TYPES = new Set(['compaction/summary', 'compaction/prune', 'image/offload'])
/** Internal backward-scan batch for a stored window; it changes I/O batching, not page semantics. */
const HISTORY_WINDOW_SCAN_EVENTS = 64

/**
 * Compute the encoded budget for one records array inside a transport frame.
 * @param maxFrameBytes - configured complete-frame byte budget.
 * @param frameWithEmptyRecordsBytes - encoded bytes of the complete frame value with `records: []`.
 * @returns encoded bytes available for the records array; never negative.
 */
export function historyRecordBudget(maxFrameBytes: number, frameWithEmptyRecordsBytes: number): number {
  return Math.max(0, maxFrameBytes - HISTORY_FRAME_OVERHEAD_BYTES - (frameWithEmptyRecordsBytes - 2))
}

/**
 * Reject an invalid message budget or turn window.
 * @param request - history window fields.
 */
export function validateHistoryWindow(request: Pick<SessionPageRequest, 'maxMessages' | 'turnWindow'>): void {
  if (request.maxMessages !== undefined
    && (!Number.isSafeInteger(request.maxMessages) || request.maxMessages <= 0)) {
    throw new RemoteError('gateway/bad-request', 'maxMessages must be a positive safe integer', {})
  }
  const window = request.turnWindow
  if (window !== undefined) {
    if (!Number.isSafeInteger(window.minMessages) || window.minMessages <= 0
      || window.minMessages > (request.maxMessages ?? DEFAULT_MAX_MESSAGES)) {
      throw new RemoteError('gateway/bad-request', 'turnWindow.minMessages must be a positive safe integer no greater than maxMessages', {})
    }
    if (!Number.isSafeInteger(window.minTurns) || window.minTurns <= 0) {
      throw new RemoteError('gateway/bad-request', 'turnWindow.minTurns must be a positive safe integer', {})
    }
  }
}

/**
 * Select the Session whose log an address names.
 * @param address - ordinary Session or direct-subagent address.
 * @returns the Session whose log the address reads.
 */
export function addressId(address: SessionAddress): SessionId {
  return address.kind === 'session' ? address.sessionId : address.childSessionId
}

/**
 * Reject an address that does not match the observed Session.
 * @param address - ordinary Session or direct-subagent address.
 * @param header - observed Session header.
 * @param inheritedEventCount - observed fork-inherited event count.
 * @param projections - observed projections; subagent addresses require them.
 */
export function validateAddress(
  address: SessionAddress,
  header: SessionHeader,
  inheritedEventCount: SessionLogOffsetType,
  projections: SessionObservation['projections'],
): void {
  if (address.kind === 'session') {
    if (header.origin === 'subagent') {
      throw new RemoteError('session/agent-busy', 'subagent Sessions require their durable parent address', {
        reason: 'use subagent delivery for this child session',
      })
    }
    return
  }
  if (header.origin !== 'subagent' || header.parentSession !== address.parentSessionId) {
    throw new RemoteError('subagent/unauthorized', 'subagent does not belong to the supplied parent', {
      childSessionId: address.childSessionId,
    })
  }
  const identity = projections?.values.subagent
  if (identity === null) {
    throw new RemoteError('subagent/catalog-diagnostic', 'subagent descriptor is corrupt', {
      parentSessionId: address.parentSessionId,
      childSessionId: address.childSessionId,
      reason: 'corrupt',
    })
  }
  if (identity === undefined || identity.seq < inheritedEventCount) {
    throw new RemoteError('subagent/catalog-diagnostic', 'subagent descriptor is unavailable', {
      parentSessionId: address.parentSessionId,
      childSessionId: address.childSessionId,
      reason: 'unsupported',
    })
  }
  if (address.mode !== 'unknown' && identity.mode !== address.mode) {
    throw new RemoteError('subagent/unauthorized', 'subagent mode does not match the supplied address', {
      childSessionId: address.childSessionId,
    })
  }
}

/**
 * Reject a missing Session using its address-specific error.
 * @param address - ordinary Session or direct-subagent address.
 * @returns never; this operation always throws.
 * @throws RemoteError `session/not-found` or `subagent/not-found`.
 */
export function rejectNotFound(address: SessionAddress): never {
  if (address.kind === 'session') {
    throw new RemoteError('session/not-found', `session "${address.sessionId}" not found`, { sessionId: address.sessionId })
  }
  throw new RemoteError('subagent/not-found', 'subagent is unavailable', {
    parentSessionId: address.parentSessionId,
    childSessionId: address.childSessionId,
  })
}

/**
 * Cut one message-aligned backwards page from a contiguous event prefix.
 * @param events - contiguous events starting at seq 0.
 * @param beforeSeq - exclusive upper offset of an older page.
 * @param maxMessages - message budget.
 * @param throughSeq - inclusive log cut.
 * @param turnWindow - optional turn-boundary stop rule.
 * @param maxRecordsBytes - optional encoded-byte budget for the returned records array; the cut may start at any
 * record boundary and never splits an append-origin message source group; a replacement message's
 * `sourceEventSeqs` list is not one page group.
 * @returns the page events and whether older events remain.
 */
export function paginate(
  events: readonly SessionEvent[],
  beforeSeq: SessionLogOffsetType | undefined,
  maxMessages: number,
  throughSeq: SessionSeqCursor,
  turnWindow?: SessionPageRequest['turnWindow'],
  maxRecordsBytes?: number,
): { readonly events: SessionEvent[]; readonly hasMore: boolean } {
  const end = SessionLogOffset(Math.min(throughSeq + 1, beforeSeq ?? throughSeq + 1))
  const cut = messageCut(events, 0, end, maxMessages, turnWindow)?.cut ?? 0
  const limited = maxRecordsBytes === undefined ? cut : cutByRecordBytes(events, 0, end, cut, maxRecordsBytes)
  return { events: events.slice(limited, end), hasMore: limited > 0 }
}

/**
 * Cut one message-aligned backwards page from a stored window.
 * @param window - pinned bounded history window.
 * @param beforeSeq - exclusive upper offset of an older page.
 * @param maxMessages - message budget.
 * @param throughSeq - inclusive log cut.
 * @param turnWindow - optional turn-boundary stop rule.
 * @param maxRecordsBytes - optional encoded-byte budget for the returned records array.
 * @param signal - read cancellation.
 * @returns the page and whether older events remain, or `undefined` when the
 * window could not provide a complete contiguous range.
 */
export async function paginateWindow(
  window: SessionReadWindow,
  beforeSeq: SessionLogOffsetType | undefined,
  maxMessages: number,
  throughSeq: SessionSeqCursor,
  turnWindow?: SessionPageRequest['turnWindow'],
  maxRecordsBytes?: number,
  signal?: AbortSignal,
): Promise<{ readonly events: SessionEvent[]; readonly hasMore: boolean } | undefined> {
  const end = Math.min(throughSeq + 1, beforeSeq ?? throughSeq + 1)
  if (end <= 0) return { events: [], hasMore: false }
  let baseSeq = Math.max(0, end - HISTORY_WINDOW_SCAN_EVENTS)
  let events = await readWindowRange(window, baseSeq, end, signal)
  if (events === undefined) return undefined
  for (;;) {
    const cut = messageCut(events, baseSeq, end, maxMessages, turnWindow)
    if (cut === undefined) {
      if (baseSeq === 0) {
        const limited = maxRecordsBytes === undefined ? 0 : cutByRecordBytes(events, baseSeq, end, 0, maxRecordsBytes)
        return { events: events.slice(limited - baseSeq, end - baseSeq), hasMore: limited > 0 }
      }
      const nextBase = Math.max(0, baseSeq - HISTORY_WINDOW_SCAN_EVENTS)
      const older = await readWindowRange(window, nextBase, baseSeq, signal)
      if (older === undefined) return undefined
      events = [...older, ...events]
      baseSeq = nextBase
      continue
    }
    if (cut.cut < baseSeq) {
      const older = await readWindowRange(window, cut.cut, baseSeq, signal)
      if (older === undefined) return undefined
      events = [...older, ...events]
      baseSeq = cut.cut
      continue
    }
    const limited = maxRecordsBytes === undefined ? cut.cut : cutByRecordBytes(events, baseSeq, end, cut.cut, maxRecordsBytes)
    return { events: events.slice(limited - baseSeq, end - baseSeq), hasMore: limited > 0 }
  }
}

/**
 * Resolve a stored window's response cursor against a request cut.
 * @param eventCount - pinned stored event count.
 * @param request - page request carrying an optional inclusive cut.
 * @returns the cursor, or `undefined` when the requested cut is beyond the stored log.
 */
export function storedHistoryCursor(
  eventCount: SessionLogOffsetType,
  request: Pick<SessionPageRequest, 'throughSeq'>,
): SessionSeqCursor | undefined {
  const last: SessionSeqCursor = eventCount === 0 ? -1 : SessionSeq(eventCount - 1)
  const cursor: SessionSeqCursor = request.throughSeq === undefined
    ? last
    : request.throughSeq === -1 ? -1 : SessionSeq(request.throughSeq)
  return cursor > last ? undefined : cursor
}

/**
 * Convert one stored window range to a history page.
 * @param window - pinned bounded history window.
 * @param request - validated page window and optional cut.
 * @param cursor - page cursor resolved against the window's stored event count.
 * @param maxRecordsBytes - optional encoded-byte budget for the records array.
 * @param signal - read cancellation.
 * @param validateCompleteSurface - optional complete-prefix surface validator used when the page carries cross-event metadata.
 * @returns the page, or `undefined` when the caller must use the complete observation path.
 */
export async function historyFromStoredWindow(
  window: SessionReadWindow,
  request: Omit<SessionPageRequest, 'address'> & { readonly maxMessages: number },
  cursor: SessionSeqCursor,
  maxRecordsBytes?: number,
  signal?: AbortSignal,
  validateCompleteSurface?: () => Promise<void>,
): Promise<SessionEventsPage | undefined> {
  const page = await paginateWindow(
    window,
    request.beforeSeq === undefined ? undefined : SessionLogOffset(request.beforeSeq),
    request.maxMessages,
    cursor,
    request.turnWindow,
    maxRecordsBytes,
    signal,
  )
  if (page === undefined || page.events.length === 0) return undefined
  if (page.events.some(requiresCompleteSurfaceValidation)) {
    if (validateCompleteSurface === undefined) return undefined
    await validateCompleteSurface()
  }
  return { cursor, records: pageRecords(page.events), hasMore: page.hasMore }
}

/**
 * Select the newest message- or turn-aligned cut while scanning a contiguous suffix.
 * @param events - contiguous suffix.
 * @param baseSeq - absolute sequence of the suffix's first event.
 * @param end - exclusive absolute end offset.
 * @param maxMessages - message budget.
 * @param turnWindow - optional turn-boundary stop rule.
 * @returns the selected cut, or `undefined` when neither budget identifies one.
 */
function messageCut(
  events: readonly SessionEvent[],
  baseSeq: number,
  end: number,
  maxMessages: number,
  turnWindow: SessionPageRequest['turnWindow'],
): { readonly cut: number } | undefined {
  let count = 0
  let turns = 0
  for (let index = end - 1; index >= baseSeq; index--) {
    const event = events[index - baseSeq] as SessionEvent
    if (turnWindow !== undefined && event.type === 'turn/start') {
      turns++
      if (count >= turnWindow.minMessages && turns >= turnWindow.minTurns) {
        return { cut: index }
      }
    }
    if (!MESSAGE_TYPES.has(event.type) || !isAppendSurfaceEvent(event)) continue
    count++
    const sources = event.sourceEventSeqs
    let groupStart = event.seq
    if (sources !== undefined) {
      for (const source of sources) {
        if (source < groupStart) groupStart = source
      }
    }
    if (count >= maxMessages) return { cut: groupStart }
  }
  return undefined
}

/**
 * Keep the newest record-aligned range that fits the encoded-byte budget.
 * @param events - contiguous suffix.
 * @param baseSeq - absolute sequence of `events[0]`.
 * @param end - exclusive upper offset.
 * @param baseCut - oldest offset allowed by the message and turn budgets.
 * @param maxBytes - encoded-byte budget for the records array.
 * @returns the chosen inclusive start offset; when only an over-budget tail remains, its newest valid record boundary ships whole.
 */
function cutByRecordBytes(
  events: readonly SessionEvent[],
  baseSeq: number,
  end: number,
  baseCut: number,
  maxBytes: number,
): number {
  let bytes = 2
  let records = 0
  let minGroupStart = Number.POSITIVE_INFINITY
  const groupStarts = new Set<number>()
  let chosenAligned: number | undefined
  let chosen: number | undefined
  for (let index = end - 1; index >= baseCut; index--) {
    const event = events[index - baseSeq] as SessionEvent
    const encoded = Buffer.byteLength(JSON.stringify(entryFor(event)), 'utf8')
    bytes += encoded + (records > 0 ? 1 : 0)
    records++
    // Only append-origin messages count toward the page window, so only their
    // source groups bound a record cut. A replacement message's sourceEventSeqs
    // lists the whole range it shadows; treating that list as one contiguous
    // group would skip the budget check across thousands of older records.
    if (MESSAGE_TYPES.has(event.type) && isAppendSurfaceEvent(event)) {
      let groupStart = event.seq
      const sources = event.sourceEventSeqs
      if (sources !== undefined) {
        for (const source of sources) {
          if (source >= baseCut && source < groupStart) groupStart = source
        }
      }
      if (groupStart < minGroupStart) minGroupStart = groupStart
      groupStarts.add(groupStart)
    }
    if (index !== baseCut && index > minGroupStart) continue
    if (bytes > maxBytes) return chosenAligned ?? chosen ?? index
    if (index === baseCut || event.type === 'turn/start' || groupStarts.has(index)) chosenAligned = index
    chosen = index
    if (index === baseCut) break
  }
  return chosenAligned ?? chosen ?? baseCut
}

/**
 * Read one exact contiguous range from a pinned window.
 * @param window - pinned history window.
 * @param start - inclusive start sequence.
 * @param end - exclusive end sequence.
 * @param signal - read cancellation.
 * @returns the range events, or `undefined` when the backend returned a shorter range.
 */
async function readWindowRange(
  window: SessionReadWindow,
  start: number,
  end: number,
  signal: AbortSignal | undefined,
): Promise<SessionEvent[] | undefined> {
  if (end === start) return []
  signal?.throwIfAborted()
  const page = await window.read(start, end - start, signal === undefined ? undefined : { signal })
  return page.events.length === end - start ? [...page.events] : undefined
}

/**
 * Whether a page event needs full-log surface relationships to be validated.
 * @param event - selected page event.
 * @returns true when the page must use the complete observation path.
 */
function requiresCompleteSurfaceValidation(event: SessionEvent): boolean {
  if (event.sourceEventSeqs !== undefined) return true
  if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return true
  return COMPLETE_SURFACE_TYPES.has(event.type)
}

/**
 * Convert a committed event to its wire entry.
 * @param event - committed Session event.
 * @returns the wire event entry.
 */
export function entryFor(event: SessionEvent): SessionEventEntry {
  return {
    type: 'event',
    // Session.append validates and freezes event data as JSON before publication.
    event: event as unknown as SessionWireEvent,
  }
}

/**
 * Encode one bounded logical page without changing its pagination cut.
 * @param events - page events.
 * @returns the wire records.
 */
export function pageRecords(events: readonly SessionEvent[]): SessionHistoryRecord[] {
  return events.map(entryFor)
}

/**
 * Conservatively count serialized JSON bytes without allocating the encoded
 * string, stopping once the count exceeds the caller's limit. Escaping and
 * omitted-value behavior only make this lower bound smaller than the actual
 * encoding, so exceeding the limit here proves the record cannot fit.
 * @param value - JSON-safe record or group value.
 * @param limit - maximum bytes the caller allows.
 * @returns a value greater than `limit` when the lower bound exceeds it; otherwise a lower bound at most `limit`.
 */
function jsonBytesLowerBound(value: unknown, limit: number): number {
  const state = { bytes: 0 }
  const visit = (item: unknown): void => {
    if (state.bytes > limit) return
    if (typeof item === 'string') {
      state.bytes += Buffer.byteLength(item, 'utf8') + 2
      return
    }
    if (item === null) {
      state.bytes += 4
      return
    }
    if (typeof item === 'number' || typeof item === 'boolean') {
      state.bytes += String(item).length
      return
    }
    if (Array.isArray(item)) {
      state.bytes += 2
      for (let index = 0; index < item.length; index += 1) {
        if (index > 0) state.bytes += 1
        visit(item[index])
        if (state.bytes > limit) return
      }
      return
    }
    if (typeof item === 'object') {
      state.bytes += 2
      const record = item as Record<string, unknown>
      let first = true
      for (const key of Object.keys(record)) {
        if (!first) state.bytes += 1
        first = false
        state.bytes += Buffer.byteLength(key, 'utf8') + 3
        visit(record[key])
        if (state.bytes > limit) return
      }
    }
  }
  visit(value)
  return state.bytes
}

/**
 * Reject one history page when any record or append-origin source group
 * exceeds the hard transport ceiling. This is a recoverable structured error,
 * not truncation: the caller receives no shortened or partial record.
 * @param records - chronological wire records selected for one page or opening.
 * @param maxBytes - hard encoded-byte ceiling for one record or source group.
 * @param sessionId - Session being read, carried in the structured error.
 * @throws RemoteError `session/history-record-too-large` when a record or append-origin source group exceeds `maxBytes`.
 */
export function assertHistoryRecordLimit(
  records: readonly SessionHistoryRecord[],
  maxBytes: number,
  sessionId: SessionId,
): void {
  const sizes: number[] = []
  const indexBySeq = new Map<number, number>()
  for (const [index, record] of records.entries()) {
    const event = record.event
    if (jsonBytesLowerBound(record, maxBytes) > maxBytes) {
      throw new RemoteError(
        'session/history-record-too-large',
        `Session history record exceeds the configured ${maxBytes}-byte limit`,
        { sessionId, maxBytes, kind: 'record' },
      )
    }
    const encoded = Buffer.byteLength(JSON.stringify(record), 'utf8')
    if (encoded > maxBytes) {
      throw new RemoteError(
        'session/history-record-too-large',
        `Session history record exceeds the configured ${maxBytes}-byte limit`,
        { sessionId, maxBytes, kind: 'record' },
      )
    }
    sizes.push(encoded)
    indexBySeq.set(event.seq, index)
  }
  const firstSeq = records[0]?.event.seq
  for (const [index, record] of records.entries()) {
    const event = record.event
    if (!MESSAGE_TYPES.has(event.type) || event.surfaceOp !== 'append') continue
    let groupStart = event.seq
    if (Array.isArray(event.sourceEventSeqs)) {
      for (const source of event.sourceEventSeqs) {
        if (typeof source !== 'number' || !Number.isSafeInteger(source)) continue
        if (firstSeq !== undefined && source >= firstSeq && source < groupStart) groupStart = source
      }
    }
    if (groupStart === event.seq) continue
    const startIndex = indexBySeq.get(groupStart)
    if (startIndex === undefined) continue
    let bytes = 0
    for (let groupIndex = startIndex; groupIndex <= index; groupIndex += 1) {
      bytes += (sizes[groupIndex] as number) + (groupIndex > startIndex ? 1 : 0)
    }
    if (bytes > maxBytes) {
      throw new RemoteError(
        'session/history-record-too-large',
        `Session history append-origin source group exceeds the configured ${maxBytes}-byte limit`,
        { sessionId, maxBytes, kind: 'source-group' },
      )
    }
  }
}
