import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionLogOffset, SessionSeq, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import {
  SessionHandleClosedError, type SessionPersistence, type SessionReadWindow,
} from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { logPath, type JsonlCompression } from '../src/format.ts'
import { JsonlSessionHandle } from '../src/storage.ts'
import { compressZstdFrame } from '../src/zstd.ts'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function mount(compression: JsonlCompression = 'zstd'): Promise<{
  readonly root: string
  readonly persistence: SessionPersistence
}> {
  const ctx = new Context()
  contexts.push(ctx)
  const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-window-'))
  roots.push(root)
  await ctx.plugin(JsonlSessionPersistence, { root, compression })
  return { root, persistence: ctx.sessionPersistence }
}

async function writeLog(
  persistence: SessionPersistence,
  header: SessionHeader,
  events = oneTurnLog(),
  perEvent = false,
): Promise<void> {
  const handle = await persistence.create(header)
  try {
    if (perEvent) {
      for (const event of events) await handle.append([event])
    } else {
      await handle.append(events)
    }
  } finally {
    await handle.close()
  }
}

function requireWindow(window: SessionReadWindow | undefined): SessionReadWindow {
  if (window === undefined) throw new Error('expected a JSONL read window')
  return window
}

describe('JsonlSessionPersistence read windows', () => {
  it('serves pinned ranges from current, unseeded Zstandard frames', async () => {
    const { persistence } = await mount()
    const header = meta('window-current', '/work')
    const events = oneTurnLog()
    await writeLog(persistence, header, events, true)

    const window = requireWindow(await persistence.openReadWindow(header.id))
    expect(window.header).toMatchObject(header)
    expect(window.inheritedEventCount).toBe(0)
    expect(window.eventCount).toBe(events.length)
    expect(await window.read()).toEqual({ eventState: 'detached', events })
    expect((await window.read(2, 2)).events).toEqual(events.slice(2, 4))
    expect((await window.read(events.length - 2, 10)).events).toEqual(events.slice(-2))
    expect((await window.read(events.length, 10)).events).toEqual([])
    await window.close()
    await expect(window.read()).rejects.toBeInstanceOf(SessionHandleClosedError)
  })

  it('pins the cut when another handle appends after the window opens', async () => {
    const { persistence } = await mount()
    const header = meta('window-pinned', '/work')
    const events = oneTurnLog()
    await writeLog(persistence, header, events)
    const window = requireWindow(await persistence.openReadWindow(header.id))
    const next = {
      type: 'turn/start' as const,
      seq: SessionSeq(events.length),
      time: 101,
      data: { turn: 2 },
    }
    const writer = await persistence.open(header.id, 'write')
    try {
      await writer.append([next])
    } finally {
      await writer.close()
    }
    expect(window.eventCount).toBe(events.length)
    expect(await window.read()).toMatchObject({ events })
    expect((await window.read(events.length, 1)).events).toEqual([])
    await window.close()
  })

  it('iterates the complete pinned prefix in order without decompressing a frame twice', async () => {
    const { persistence } = await mount()
    const header = meta('window-iterate', '/work')
    const events = oneTurnLog()
    await writeLog(persistence, header, events, true)

    const window = requireWindow(await persistence.openReadWindow(header.id))
    if (window.iterate === undefined) throw new Error('expected the current JSONL window to iterate')
    const seen: SessionEvent[] = []
    for await (const page of window.iterate()) {
      expect(page.eventState).toBe('detached')
      expect(page.events.length).toBeGreaterThan(0)
      for (const event of page.events) seen.push(event)
    }
    expect(seen).toEqual(events)
    await window.close()
    await expect(window.iterate()[Symbol.asyncIterator]().next())
      .rejects.toBeInstanceOf(SessionHandleClosedError)
  })

  it('serves an active writer durable prefix without its buffered live event', async () => {
    const { persistence } = await mount()
    const header = meta('window-active', '/work')
    const events = oneTurnLog()
    await writeLog(persistence, header, events)
    const writer = await persistence.open(header.id, 'write')
    if (!(writer instanceof JsonlSessionHandle)) throw new Error('expected the JSONL write handle')
    const buffered = {
      type: 'turn/start' as const,
      seq: SessionSeq(events.length),
      time: 101,
      data: { turn: 2 },
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      writer.enqueueLive(buffered, () => {})
      const first = requireWindow(await persistence.openReadWindow(header.id))
      try {
        expect(first.eventCount).toBe(events.length)
        expect((await first.read()).events).toEqual(events)
        await writer.drainLive()
        const second = requireWindow(await persistence.openReadWindow(header.id))
        try {
          expect(second.eventCount).toBe(events.length + 1)
          expect((await second.read(events.length, 1)).events).toEqual([buffered])
          expect(first.eventCount).toBe(events.length)
          expect((await first.read()).events).toEqual(events)
        } finally {
          await second.close()
        }
      } finally {
        await first.close()
      }
    } finally {
      vi.useRealTimers()
      await writer.close()
    }
  })

  it('declines pending creations, raw JSONL, seeded logs, and torn tails', async () => {
    const zstd = await mount()
    const pendingHeader = meta('window-pending', '/work')
    const pending = await zstd.persistence.create(pendingHeader)
    expect(await zstd.persistence.openReadWindow(pendingHeader.id)).toBeUndefined()
    await pending.close()

    const seeded: SessionHeader = {
      ...meta('window-seeded', '/work'),
      parentSession: brandString<SessionId>('window-parent'),
      isSeeded: true,
    }
    const seededHandle = await zstd.persistence.create(seeded, { inheritedEventCount: SessionLogOffset(0) })
    await seededHandle.append([
      { type: 'session/end-seed', seq: SessionSeq(0), time: 1, data: { inherited: true } },
    ])
    await seededHandle.close()
    expect(await zstd.persistence.openReadWindow(seeded.id)).toBeUndefined()

    const raw = await mount('none')
    const rawHeader = meta('window-raw', '/work')
    await writeLog(raw.persistence, rawHeader)
    expect(await raw.persistence.openReadWindow(rawHeader.id)).toBeUndefined()

    const tornHeader = meta('window-torn', '/work')
    await writeLog(zstd.persistence, tornHeader)
    const rawPath = logPath(zstd.root, tornHeader.cwd, tornHeader.id, 'zstd')
    const partial = (await compressZstdFrame('{}\n')).subarray(0, 8)
    await appendFile(rawPath, partial)
    expect(await zstd.persistence.openReadWindow(tornHeader.id)).toBeUndefined()
    const tornWriter = await zstd.persistence.open(tornHeader.id, 'write')
    try {
      expect(await zstd.persistence.openReadWindow(tornHeader.id)).toBeUndefined()
    } finally {
      await tornWriter.close()
    }
  })

  it('returns undefined for a missing Session', async () => {
    const { persistence } = await mount()
    expect(await persistence.openReadWindow(brandString<SessionId>('missing-window'))).toBeUndefined()
  })
})
