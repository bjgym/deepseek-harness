/** Cold observation streaming over the real SQLite persistence read window. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage, createUserMessage, type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as sqlitePersistence from '@deepseek-ai/dsh-session-persistence-sqlite'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { installSessionReadTestServices, storeSession } from './test-remote.ts'

const sid = (id: string): SessionId => brandString<SessionId>(id)

function header(id: string): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id: sid(id), createdAt: 1000, isSeeded: false, cwd: '/workspace' }
}

/** A stored turn stopped after recording one started tool call and before any result. */
function openToolTurn(): SessionEvent[] {
  const callId = brandString<ToolCallId>('sqlite-cold-call')
  return [
    { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
    { type: 'step/start', seq: SessionSeq(1), time: 2, data: { turn: 1, step: 1 } },
    {
      type: 'user/message', seq: SessionSeq(2), time: 3,
      data: createUserMessage({ content: [{ type: 'text', text: 'inspect' }], source: { kind: 'user' } }),
      surfaceOp: 'append',
    },
    {
      type: 'assistant/message', seq: SessionSeq(3), time: 4,
      data: {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: '{}' }],
          source: { provider: 'p', model: 'm' },
        }),
        stream: [],
      },
      surfaceOp: 'append',
    },
    {
      type: 'tool/call', seq: SessionSeq(4), time: 5,
      data: { turn: 1, step: 1, callId, name: 'bash', arguments: '{}' },
    },
  ]
}

describe('SQLite cold observation streaming', () => {
  it('streams an interrupted tool turn through the read window without a complete open', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cold-sqlite-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(sqlitePersistence, { root, compression: 'none' })
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await installSessionReadTestServices(ctx)

    const meta = header('sqlite-cold-open-turn')
    const stored = openToolTurn()
    await storeSession(ctx, meta, stored)
    const open = vi.spyOn(ctx.sessionPersistence, 'open')
    const openReadWindow = vi.spyOn(ctx.sessionPersistence, 'openReadWindow')

    using observed = await ctx.sessionQuery.observeSession(meta.id, { projectionMode: 'all' })

    expect(openReadWindow).toHaveBeenCalledOnce()
    expect(open).not.toHaveBeenCalled()
    expect(observed.persistedEventCount).toBe(stored.length)
    expect(observed.projections).toBeDefined()
    const events = await observed.data.readEvents()
    expect(events.slice(0, stored.length)).toEqual(stored)
    expect(events.slice(stored.length).map(event => event.type))
      .toEqual(['tool/result', 'step/end', 'turn/end'])
    expect(events.at(-1)).toMatchObject({
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'interrupted' } },
    })
    const handle = await ctx.sessionPersistence.open(meta.id, 'read')
    try {
      expect((await handle.read()).events).toEqual(stored)
    } finally {
      await handle.close()
    }
  })

  it('serves a multi-chunk range from a long SQLite read window without opening the complete log', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cold-sqlite-range-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(sqlitePersistence, { root, compression: 'none' })
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await installSessionReadTestServices(ctx)

    const meta = header('sqlite-cold-long-range')
    const stored: SessionEvent[] = []
    for (let turn = 1; turn <= 100; turn += 1) {
      stored.push(
        { type: 'turn/start', seq: SessionSeq(stored.length), time: stored.length + 1, data: { turn } },
        {
          type: 'user/message',
          seq: SessionSeq(stored.length + 1),
          time: stored.length + 2,
          data: createUserMessage({
            content: [{ type: 'text', text: `turn ${String(turn)}` }],
            source: { kind: 'user' },
          }),
          surfaceOp: 'append',
        },
        {
          type: 'turn/end',
          seq: SessionSeq(stored.length + 2),
          time: stored.length + 3,
          data: { turn, reason: { kind: 'completed' } },
        },
      )
    }
    await storeSession(ctx, meta, stored)
    const open = vi.spyOn(ctx.sessionPersistence, 'open')
    const openReadWindow = vi.spyOn(ctx.sessionPersistence, 'openReadWindow')

    using observed = await ctx.sessionQuery.observeSession(meta.id, { projectionMode: 'all' })

    expect(openReadWindow).toHaveBeenCalledOnce()
    expect(open).not.toHaveBeenCalled()
    expect(observed.persistedEventCount).toBe(stored.length)
    expect(await observed.data.readEvents(SessionLogOffset(100), SessionLogOffset(250)))
      .toEqual(stored.slice(100, 250))
  })
})
