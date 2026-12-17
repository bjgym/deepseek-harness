import { describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SessionLogOffset, SessionSeq, SESSION_FORMAT_VERSION,
  type SessionEvent, type SessionHeader, type SessionId,
  type SessionLogOffset as SessionLogOffsetType, type SessionSeqCursor,
} from '@deepseek-ai/dsh-session'
import {
  SessionHandleClosedError, type SessionHandleReadOptions, type SessionReadWindow,
} from '@deepseek-ai/dsh-session-persistence'
import SessionStore from '@deepseek-ai/dsh-session-store'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { HistoryController } from '../src/history/controller.ts'
import {
  historyFromStoredWindow, paginate, paginateWindow, storedHistoryCursor,
} from '../src/history.ts'
import { installSessionReadTestServices, storeSession } from './test-remote.ts'

function header(id: string): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: brandString<SessionId>(id),
    createdAt: 1,
    isSeeded: false,
    cwd: '/workspace',
  }
}

function userEvent(seq: number, text: string): SessionEvent<'user/message'> {
  return {
    type: 'user/message',
    seq: SessionSeq(seq),
    time: seq + 1,
    data: createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
    surfaceOp: 'append',
  }
}

function makeLog(turns = 5, assistants = 3, text = 'message'): SessionEvent[] {
  const events: SessionEvent[] = []
  let seq = 0
  for (let turn = 1; turn <= turns; turn += 1) {
    events.push({ type: 'turn/start', seq: SessionSeq(seq++), time: seq, data: { turn } })
    events.push(userEvent(seq++, `${text} user ${String(turn)}`))
    for (let step = 1; step <= assistants; step += 1) {
      events.push({
        type: 'assistant/message',
        seq: SessionSeq(seq++),
        time: seq,
        data: {
          turn,
          step,
          message: createMessage({
            role: 'assistant',
            content: [{ type: 'text', text: `${text} assistant ${String(turn)}/${String(step)}` }],
            source: { kind: 'model', provider: 'p', model: 'm' },
          }),
          stream: [],
        },
        surfaceOp: 'append',
      })
    }
    events.push({ type: 'turn/end', seq: SessionSeq(seq++), time: seq, data: { turn, reason: { kind: 'completed' } } })
  }
  return events
}

class MemoryReadWindow implements SessionReadWindow {
  readonly inheritedEventCount = SessionLogOffset(0)
  readonly eventCount
  readonly readRanges: Array<readonly [number, number]> = []
  private closed = false

  constructor(readonly header: SessionHeader, private readonly events: readonly SessionEvent[]) {
    this.eventCount = SessionLogOffset(events.length)
  }

  get id(): SessionId {
    return this.header.id
  }

  async read(
    offset = 0,
    length = Number.MAX_SAFE_INTEGER,
    options?: SessionHandleReadOptions,
  ) {
    if (this.closed) throw new SessionHandleClosedError(this.id, 'read')
    options?.signal?.throwIfAborted()
    const end = Math.min(this.eventCount, offset + length)
    this.readRanges.push([offset, end])
    return { eventState: 'detached' as const, events: this.events.slice(offset, end) }
  }

  close(): Promise<void> {
    this.closed = true
    return Promise.resolve()
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }
}

function windowFor(events: readonly SessionEvent[]): MemoryReadWindow {
  return new MemoryReadWindow(header('history-window'), events)
}

type PaginationCase = {
  readonly maxMessages: number
  readonly throughSeq: SessionSeqCursor
  readonly beforeSeq?: SessionLogOffsetType
  readonly turnWindow?: { readonly minMessages: number; readonly minTurns: number }
  readonly maxRecordsBytes?: number
}

describe('stored history window pagination', () => {
  it('matches complete-log pagination across request windows and byte budgets', async () => {
    const events = makeLog(5, 4, 'x'.repeat(20))
    const end = SessionSeq(events.length - 1)
    const cases: PaginationCase[] = [
      { maxMessages: 50, throughSeq: end },
      { maxMessages: 2, throughSeq: end },
      { maxMessages: 5, throughSeq: SessionSeq(events.length - 12) },
      { maxMessages: 50, throughSeq: end, beforeSeq: SessionLogOffset(15) },
      { maxMessages: 50, throughSeq: end, beforeSeq: SessionLogOffset(0) },
      { maxMessages: 50, throughSeq: -1 },
      { maxMessages: 50, throughSeq: end, turnWindow: { minMessages: 2, minTurns: 3 } },
      { maxMessages: 50, throughSeq: end, maxRecordsBytes: 300 },
      { maxMessages: 3, throughSeq: end, turnWindow: { minMessages: 2, minTurns: 2 }, maxRecordsBytes: 900 },
    ]
    for (const request of cases) {
      const expected = paginate(
        events,
        request.beforeSeq,
        request.maxMessages,
        request.throughSeq,
        request.turnWindow,
        request.maxRecordsBytes,
      )
      const actual = await paginateWindow(
        windowFor(events),
        request.beforeSeq,
        request.maxMessages,
        request.throughSeq,
        request.turnWindow,
        request.maxRecordsBytes,
      )
      expect(actual).toEqual(expected)
    }
  })

  it('reads only the newest ranges when the message cut is inside the tail chunk', async () => {
    const events = makeLog(20, 6)
    const window = windowFor(events)
    const page = await paginateWindow(window, undefined, 2, SessionSeq(events.length - 1))
    expect(page?.events.length).toBeGreaterThan(0)
    expect(window.readRanges.length).toBeGreaterThan(0)
    expect(window.readRanges.every(([start]) => start > 0)).toBe(true)
  })

  it('expands into older ranges when a source group or an empty tail requires it', async () => {
    const events: SessionEvent[] = [
      userEvent(0, 'old'),
      ...Array.from({ length: 80 }, (_, index) => ({
        type: 'turn/end' as const,
        seq: SessionSeq(index + 1),
        time: index + 2,
        data: { turn: index + 1, reason: { kind: 'completed' as const } },
      })),
    ]
    const window = windowFor(events)
    const page = await paginateWindow(window, undefined, 1, SessionSeq(events.length - 1))
    expect(page).toEqual(paginate(events, undefined, 1, SessionSeq(events.length - 1)))
    expect(window.readRanges.length).toBeGreaterThan(1)

    const sourceEvent = events[0] as SessionEvent
    const sourced: SessionEvent = {
      type: 'user/message',
      seq: SessionSeq(71),
      time: 72,
      data: createUserMessage({ content: [{ type: 'text', text: 'source group' }], source: { kind: 'user' } }),
      surfaceOp: 'append',
      sourceEventSeqs: [sourceEvent.seq],
    }
    const sourcedLog: SessionEvent[] = [sourceEvent, ...Array.from({ length: 70 }, (_, index) => ({
      type: 'turn/end' as const,
      seq: SessionSeq(index + 1),
      time: index + 2,
      data: { turn: index + 1, reason: { kind: 'completed' as const } },
    })), sourced]
    const sourcedWindow = windowFor(sourcedLog)
    const sourcedPage = await paginateWindow(sourcedWindow, undefined, 1, SessionSeq(sourcedLog.length - 1))
    expect(sourcedPage).toEqual(paginate(sourcedLog, undefined, 1, SessionSeq(sourcedLog.length - 1)))
  })
})

describe('stored history cursor and wire pages', () => {
  it('resolves cursors from the pinned count or the request cut', () => {
    expect(storedHistoryCursor(SessionLogOffset(0), {})).toBe(-1)
    expect(storedHistoryCursor(SessionLogOffset(3), {})).toBe(2)
    expect(storedHistoryCursor(SessionLogOffset(3), { throughSeq: -1 })).toBe(-1)
    expect(storedHistoryCursor(SessionLogOffset(3), { throughSeq: 2 })).toBe(2)
    expect(storedHistoryCursor(SessionLogOffset(3), { throughSeq: 3 })).toBeUndefined()
    expect(storedHistoryCursor(SessionLogOffset(0), { throughSeq: 0 })).toBeUndefined()
  })

  it('builds the same wire records as a complete page', async () => {
    const events = makeLog(4, 3)
    const window = windowFor(events)
    const cursor = storedHistoryCursor(window.eventCount, {})
    if (cursor === undefined) throw new Error('expected a stored cursor')
    const request = { maxMessages: 3 }
    const page = await historyFromStoredWindow(window, request, cursor)
    const expected = paginate(events, undefined, request.maxMessages, cursor)
    expect(page?.cursor).toBe(cursor)
    expect(page?.records.map(record => record.event)).toEqual(expected.events)
    expect(page?.hasMore).toBe(expected.hasMore)
  })

  it('defers pages with cross-event surface metadata and empty pages to observation', async () => {
    const events = makeLog(4, 3)
    const window = windowFor(events)
    const cursor = storedHistoryCursor(window.eventCount, {})
    if (cursor === undefined) throw new Error('expected a stored cursor')
    expect(await historyFromStoredWindow(window, { maxMessages: 50, throughSeq: -1 }, -1)).toBeUndefined()

    const sourced = [
      userEvent(0, 'source'),
      {
        ...userEvent(1, 'sourced'),
        sourceEventSeqs: [SessionSeq(0)],
      } as SessionEvent,
    ]
    const sourcedWindow = windowFor(sourced)
    expect(await historyFromStoredWindow(
      sourcedWindow,
      { maxMessages: 50 },
      SessionSeq(1),
    )).toBeUndefined()
  })

  it('defers replacement pages to observation', async () => {
    const replacement = {
      ...userEvent(1, 'replacement'),
      surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) },
    } as SessionEvent
    const window = windowFor([userEvent(0, 'safe'), replacement])
    expect(await historyFromStoredWindow(window, { maxMessages: 50 }, SessionSeq(1))).toBeUndefined()
  })

  it('validates cross-event pages when a complete-surface validator is supplied', async () => {
    const replacement: SessionEvent = {
      ...userEvent(1, 'replacement'),
      surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) },
      sourceEventSeqs: [SessionSeq(0)],
    }
    const events = [userEvent(0, 'source'), replacement]
    const validate = vi.fn(async () => {})
    const page = await historyFromStoredWindow(
      windowFor(events),
      { maxMessages: 50 },
      SessionSeq(1),
      undefined,
      undefined,
      validate,
    )
    expect(validate).toHaveBeenCalledOnce()
    expect(page?.records.map(record => record.event)).toEqual(events)
  })
})

describe('HistoryController stored-window reads', () => {
  it('serves an ordinary cold page from the stored window and releases it', async () => {
    const stored = header('controller-window')
    const events = makeLog(3, 2)
    const window = new MemoryReadWindow(stored, events)
    const close = vi.spyOn(window, 'close')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await installSessionReadTestServices(ctx)
    try {
      const history = new HistoryController(ctx)
      const open = vi.spyOn(ctx.sessionQuery, 'openStoredHistoryWindow').mockResolvedValue(window)
      const validate = vi.spyOn(ctx.sessionQuery, 'validateStoredHistorySurface')
      const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
      const signal = new AbortController().signal
      const page = await history.events({ address: { kind: 'session', sessionId: stored.id } }, signal)
      expect(open).toHaveBeenCalledWith(stored.id, signal)
      expect(validate).not.toHaveBeenCalled()
      expect(observe).not.toHaveBeenCalled()
      expect(page.cursor).toBe(events.length - 1)
      expect(page.records.map(record => record.event)).toEqual(events)
      expect(page.hasMore).toBe(false)
      expect(close).toHaveBeenCalledOnce()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('serves a cross-event page from the stored window after streaming surface validation', async () => {
    const stored = header('controller-window-validated')
    const replacement: SessionEvent = {
      ...userEvent(1, 'replacement'),
      surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) },
      sourceEventSeqs: [SessionSeq(0)],
    }
    const events: SessionEvent[] = [userEvent(0, 'source'), replacement]
    const window = new MemoryReadWindow(stored, events)
    const close = vi.spyOn(window, 'close')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await installSessionReadTestServices(ctx)
    try {
      const history = new HistoryController(ctx)
      const open = vi.spyOn(ctx.sessionQuery, 'openStoredHistoryWindow').mockResolvedValue(window)
      const validate = vi.spyOn(ctx.sessionQuery, 'validateStoredHistorySurface')
      const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
      const signal = new AbortController().signal
      const page = await history.events(
        { address: { kind: 'session', sessionId: stored.id } },
        signal,
      )
      expect(open).toHaveBeenCalledOnce()
      expect(validate).toHaveBeenCalledWith(window, signal)
      expect(observe).not.toHaveBeenCalled()
      expect(page.cursor).toBe(1)
      expect(page.records.map(record => record.event)).toEqual(events)
      expect(close).toHaveBeenCalledOnce()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('falls back to observation when stored surface validation fails', async () => {
    const stored = header('controller-window-invalid')
    const base = makeLog(20, 2)
    const invalid: SessionEvent = {
      ...userEvent(base.length, 'invalid replacement'),
      surfaceOp: { op: 'replace', startSeq: SessionSeq(1), endSeq: SessionSeq(1) },
    }
    const events: SessionEvent[] = [...base, invalid]
    const window = new MemoryReadWindow(stored, events)
    const close = vi.spyOn(window, 'close')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await installSessionReadTestServices(ctx)
    try {
      const history = new HistoryController(ctx)
      const open = vi.spyOn(ctx.sessionQuery, 'openStoredHistoryWindow').mockResolvedValue(window)
      const validate = vi.spyOn(ctx.sessionQuery, 'validateStoredHistorySurface')
      const sentinel = new Error('observation fallback')
      const observe = vi.spyOn(ctx.sessionQuery, 'observeSession').mockRejectedValue(sentinel)
      await expect(history.events(
        { address: { kind: 'session', sessionId: stored.id } },
        new AbortController().signal,
      )).rejects.toBe(sentinel)
      expect(open).toHaveBeenCalledOnce()
      expect(validate).toHaveBeenCalledOnce()
      expect(observe).toHaveBeenCalledOnce()
      expect(close).toHaveBeenCalledOnce()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('serves a live ordinary page from its pinned data range without materializing observation events', async () => {
    const stored = header('controller-live-window')
    const window = new MemoryReadWindow(stored, makeLog(3, 2))
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await installSessionReadTestServices(ctx)
    try {
      const live = await createLiveSession(ctx, { id: stored.id, meta: { cwd: '/workspace' } })
      live.append('turn/start', { turn: 1 })
      live.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'live page' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      const snapshots = vi.spyOn(live, 'snapshotEvents')
      const history = new HistoryController(ctx)
      const open = vi.spyOn(ctx.sessionQuery, 'openStoredHistoryWindow').mockResolvedValue(window)
      const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
      const page = await history.events(
        { address: { kind: 'session', sessionId: live.id } },
        new AbortController().signal,
      )
      expect(open).not.toHaveBeenCalled()
      expect(observe).toHaveBeenCalledOnce()
      expect(page.cursor).toBe(live.seq - 1)
      expect(page.records.map(record => record.event.type)).toEqual(['turn/start', 'user/message'])
      expect(snapshots).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('serves a live page with surface references through the streaming validator', async () => {
    const stored = header('controller-live-window-fallback')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await installSessionReadTestServices(ctx)
    try {
      const live = await createLiveSession(ctx, { id: stored.id, meta: { cwd: '/workspace' } })
      const first = live.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'source' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      live.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'sourced' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append', sourceEventSeqs: [first.seq] })
      const snapshots = vi.spyOn(live, 'snapshotEvents')
      const validate = vi.spyOn(ctx.sessionQuery, 'validateStoredHistorySurface')
      const history = new HistoryController(ctx)
      const open = vi.spyOn(ctx.sessionQuery, 'openStoredHistoryWindow')
      const signal = new AbortController().signal
      const page = await history.events({ address: { kind: 'session', sessionId: live.id } }, signal)
      expect(open).not.toHaveBeenCalled()
      expect(page.records.map(record => record.event.type)).toEqual(['user/message', 'user/message'])
      expect(snapshots).not.toHaveBeenCalled()
      expect(validate).toHaveBeenCalledOnce()
      expect(validate.mock.calls[0]?.[1]).toBe(signal)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('uses the real current-format JSONL window for a cold ordinary page', async () => {
    const ctx = new Context()
    const root = await mkdtemp(join(tmpdir(), 'dsh-history-window-'))
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd' })
      await installSessionReadTestServices(ctx)
      const stored = header('controller-jsonl-window')
      const events = makeLog(3, 2)
      await storeSession(ctx, stored, events)
      const history = new HistoryController(ctx)
      const open = vi.spyOn(ctx.sessionQuery, 'openStoredHistoryWindow')
      const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
      const page = await history.events(
        { address: { kind: 'session', sessionId: stored.id } },
        new AbortController().signal,
      )
      expect(open).toHaveBeenCalledOnce()
      expect(observe).not.toHaveBeenCalled()
      expect(page.cursor).toBe(events.length - 1)
      expect(page.records.map(record => record.event)).toEqual(events)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('validates a real JSONL replacement page without a complete observation', async () => {
    const ctx = new Context()
    const root = await mkdtemp(join(tmpdir(), 'dsh-history-window-replacement-'))
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd' })
      await installSessionReadTestServices(ctx)
      const stored = header('controller-jsonl-replacement')
      const replacement: SessionEvent = {
        ...userEvent(1, 'replacement'),
        surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) },
        sourceEventSeqs: [SessionSeq(0)],
      }
      const events: SessionEvent[] = [userEvent(0, 'source'), replacement]
      await storeSession(ctx, stored, events)
      const history = new HistoryController(ctx)
      const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
      const page = await history.events(
        { address: { kind: 'session', sessionId: stored.id } },
        new AbortController().signal,
      )
      expect(observe).not.toHaveBeenCalled()
      expect(page.cursor).toBe(1)
      expect(page.records.map(record => record.event)).toEqual(events)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})
