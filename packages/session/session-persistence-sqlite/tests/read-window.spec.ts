/** Bounded read windows over stored SQLite Sessions. */

import { describe, expect, it, vi } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'
import { persistenceFixture } from './fixtures/persistence.ts'
import { SqliteSessionHandle } from '../src/sqlite.ts'

describe('SQLite bounded Session read windows', () => {
  it('reads pinned ranges and reports the stored metadata', async () => {
    const fixture = await persistenceFixture()
    const { persistence } = await fixture.mount('sqlite')
    const header = meta('window-ranges', '/workspace')
    const events = oneTurnLog()
    const writer = await persistence.create(header)
    await writer.append(events)
    await writer.flush()
    await writer.close()

    const window = await persistence.openReadWindow(header.id)
    expect(window).toBeDefined()
    if (window === undefined) throw new Error('expected a bounded read window')
    expect(window.id).toBe(header.id)
    expect(window.header.id).toBe(header.id)
    expect(window.inheritedEventCount).toBe(0)
    expect(window.eventCount).toBe(events.length)
    expect((await window.read()).events).toEqual(events)
    expect((await window.read(1, 2)).events).toEqual(events.slice(1, 3))
    expect((await window.read(events.length)).events).toEqual([])
    expect((await window.read(events.length + 100)).events).toEqual([])
    await expect(window.read(-1)).rejects.toThrow(/non-negative safe integers/)
    await window.close()
    await window.close()
    await expect(window.read()).rejects.toMatchObject({ name: 'SessionHandleClosedError' })
  })

  it('serves an active writer committed prefix and declines providers without bounded support', async () => {
    const fixture = await persistenceFixture()
    const { persistence } = await fixture.mount('sqlite')
    const header = meta('window-writer', '/workspace')
    const writer = await persistence.create(header)
    await writer.append(oneTurnLog())
    expect((await persistence.openReadWindow(header.id))?.eventCount).toBe(oneTurnLog().length)
    await writer.flush()
    await writer.close()
    expect(await persistence.openReadWindow(header.id)).toBeDefined()

    const jsonl = await fixture.mount('jsonl')
    const jsonlHeader = meta('window-jsonl', '/workspace')
    const jsonlWriter = await jsonl.persistence.create(jsonlHeader)
    await jsonlWriter.append(oneTurnLog())
    await jsonlWriter.flush()
    await jsonlWriter.close()
    expect(await jsonl.persistence.openReadWindow(jsonlHeader.id)).toBeUndefined()
  })

  it('iterates the complete pinned prefix in order', async () => {
    const fixture = await persistenceFixture()
    const { persistence } = await fixture.mount('sqlite')
    const header = meta('window-iterate', '/workspace')
    const events = oneTurnLog()
    const writer = await persistence.create(header)
    await writer.append(events)
    await writer.flush()
    await writer.close()

    const window = await persistence.openReadWindow(header.id)
    if (window === undefined) throw new Error('expected a bounded read window')
    if (window.iterate === undefined) throw new Error('expected the SQLite window to iterate')
    const seen: SessionEvent[] = []
    for await (const page of window.iterate()) {
      expect(page.eventState).toBe('detached')
      expect(page.events.length).toBeGreaterThan(0)
      for (const event of page.events) seen.push(event)
    }
    expect(seen).toEqual(events)
    await window.close()
  })

  it('excludes live events a writer still buffers from its committed window', async () => {
    const fixture = await persistenceFixture()
    const { persistence } = await fixture.mount('sqlite')
    const header = meta('window-buffered', '/workspace')
    const events = oneTurnLog()
    const writer = await persistence.create(header)
    if (!(writer instanceof SqliteSessionHandle)) throw new Error('expected the SQLite write handle')
    await writer.append(events)
    const buffered: SessionEvent = {
      type: 'turn/start',
      seq: SessionSeq(events.length),
      time: 7,
      data: { turn: 2 },
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await writer.receive(buffered)
      const first = await persistence.openReadWindow(header.id)
      expect(first?.eventCount).toBe(events.length)
      expect((await first?.read(0, events.length))?.events).toEqual(events)
      await writer.drainLive()
      const second = await persistence.openReadWindow(header.id)
      expect(second?.eventCount).toBe(events.length + 1)
      expect((await second?.read(events.length, 1))?.events).toEqual([buffered])
      expect(first?.eventCount).toBe(events.length)
      expect((await first?.read())?.events).toEqual(events)
      await first?.close()
      await second?.close()
    } finally {
      vi.useRealTimers()
      await writer.close()
    }
  })

  it('keeps the opening event count across later appends', async () => {
    const fixture = await persistenceFixture()
    const { persistence } = await fixture.mount('sqlite')
    const header = meta('window-pinned', '/workspace')
    const events = oneTurnLog()
    const writer = await persistence.create(header)
    await writer.append(events)
    await writer.flush()
    await writer.close()

    const window = await persistence.openReadWindow(header.id)
    if (window === undefined) throw new Error('expected a bounded read window')
    const appended: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(events.length), time: 7, data: { turn: 2 } },
    ]
    const laterWriter = await persistence.open(header.id, 'write')
    await laterWriter.append(appended)
    await laterWriter.flush()
    await laterWriter.close()

    expect(window.eventCount).toBe(events.length)
    expect((await window.read(0, 100)).events).toEqual(events)
    const reopened = await persistence.openReadWindow(header.id)
    expect(reopened?.eventCount).toBe(events.length + appended.length)
    await window.close()
    await reopened?.close()
  })
})
