/** Shared Session history pagination, address validation and wire conversion. */

import {
  isAppendSurfaceEvent,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import type {
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionLogOffset as SessionLogOffsetType,
  SessionSeqCursor,
} from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-subagent'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type {
  SessionAddress,
  SessionEventEntry,
  SessionHistoryRecord,
  SessionPageRequest,
  SessionWireEvent,
} from './types.ts'

/** Message budget applied when a history request omits `maxMessages`. */
export const DEFAULT_MAX_MESSAGES = 50
/** Default encoded-byte budget for one history page or follow opening. */
export const DEFAULT_HISTORY_PAGE_BYTES = 4 * 1024 * 1024
/** Encoded bytes reserved for the transport envelope around one history-bearing frame. */
const HISTORY_FRAME_OVERHEAD_BYTES = 1024
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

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
  let count = 0
  let turns = 0
  let cut = SessionLogOffset(0)
  for (let index = end - 1; index >= 0; index--) {
    const event = events[index] as SessionEvent
    if (turnWindow !== undefined && event.type === 'turn/start') {
      turns++
      if (count >= turnWindow.minMessages && turns >= turnWindow.minTurns) {
        cut = SessionLogOffset(index)
        break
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
    if (count >= maxMessages) {
      cut = SessionLogOffset(groupStart)
      break
    }
  }
  const limited = maxRecordsBytes === undefined ? cut : cutByRecordBytes(events, end, cut, maxRecordsBytes)
  return { events: events.slice(limited, end), hasMore: limited > 0 }
}

/**
 * Keep the newest record-aligned range that fits the encoded-byte budget.
 * @param events - contiguous events starting at seq 0.
 * @param end - exclusive upper offset.
 * @param baseCut - oldest offset allowed by the message and turn budgets.
 * @param maxBytes - encoded-byte budget for the records array.
 * @returns the chosen inclusive start offset; when only an over-budget tail remains, its newest valid record boundary ships whole.
 */
function cutByRecordBytes(
  events: readonly SessionEvent[],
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
    const event = events[index] as SessionEvent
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
