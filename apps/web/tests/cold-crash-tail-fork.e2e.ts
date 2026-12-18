// Host coverage for forking a cold Session stored with an open tool turn.
import { describe, expect, it, afterAll, beforeAll } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { launchWebScaffold, readPersistedEvents, seedSession, type WebScaffold } from './scaffold.ts'

const TURNS = 8
const FIXTURE = await createChatScrollFixture({
  markerPrefix: 'CRASH_FORK',
  title: 'CRASH_FORK open tool tail',
  turns: TURNS,
})
const SEED_ID = 'cold-crash-tail-fork-e2e'

interface RawEvent {
  readonly type: string
  readonly data?: { readonly turn?: unknown }
}

function openToolTail(log: string, turns: number): string {
  const lines = log.trimEnd().split('\n')
  const header = lines[0]
  if (header === undefined) throw new Error('fixture has no header')
  const events = lines.slice(1).map(line => JSON.parse(line) as RawEvent)
  const start = events.findIndex(event => event.type === 'turn/start' && event.data?.turn === turns)
  if (start === -1) throw new Error(`fixture has no turn ${String(turns)}`)
  const call = events.findIndex((event, index) => index > start && event.type === 'tool/call')
  if (call === -1) throw new Error('fixture final turn has no tool call')
  return [header, ...lines.slice(1, call + 2), ''].join('\n')
}

const OPEN_LOG = openToolTail(FIXTURE.log, TURNS)

describe('web host: fork a cold crash-tail Session', () => {
  let scaffold: WebScaffold

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
  }, 120_000)

  afterAll(async () => {
    await scaffold?.close()
  })

  it('forks the last recovered turn through the cold observation path', async () => {
    const parentId: SessionId = await seedSession(scaffold, OPEN_LOG, SEED_ID, undefined, { allowOpenTurn: true })
    const storedParent = await readPersistedEvents(scaffold, parentId)
    const response = await scaffold.hostFetch('/api/session/fork', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: 'cold-crash-tail-fork', method: 'session/fork',
        payload: { args: { request: { sessionId: SEED_ID } } },
      }),
    })
    expect(response.ok).toBe(true)
    const body = await response.json() as { result: { ok: boolean; value?: { sessionId: string } } }
    if (!body.result.ok) throw new Error(`fork failed: ${JSON.stringify(body.result)}`)
    const childId = brandString<SessionId>(body.result.value!.sessionId)
    const childEvents = await readPersistedEvents(scaffold, childId)
    expect(childEvents.slice(0, storedParent.length)).toEqual(storedParent)
    expect(childEvents.every((event, index) => event.seq === index)).toBe(true)
    expect(childEvents.some(event => event.type === 'tool/result')).toBe(true)
    expect(childEvents.at(-1)).toMatchObject({ type: 'session/end-seed', data: { inherited: true } })
    expect(await readPersistedEvents(scaffold, parentId)).toEqual(storedParent)
  })
})
