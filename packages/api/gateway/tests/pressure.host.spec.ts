/** Gateway stream production pauses through the optional Host memory-pressure signal. */

import { Context } from '@deepseek-ai/cordis'
import type { MemoryPressureSnapshot } from '@deepseek-ai/dsh-memory-pressure'
import { afterEach, describe, expect, it } from 'vitest'
import { bindStreamPressure, StreamPressureGateController } from '../src/pressure.ts'

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

function snapshot(level: MemoryPressureSnapshot['level']): MemoryPressureSnapshot {
  return {
    level,
    heapUsedBytes: 800,
    heapLimitBytes: 1000,
    sampledAt: 1,
    samples: 1,
    softTransitions: level === 'soft' ? 1 : 0,
    resumedTransitions: level === 'normal' ? 1 : 0,
  }
}

describe('Gateway stream pressure gate', () => {
  it('pauses on a current soft snapshot and resumes when the service is withdrawn', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const gate = new StreamPressureGateController()
    const release = ctx.provide('memoryPressure', { snapshot: snapshot('soft') } as never)
    const binding = bindStreamPressure(ctx, gate)
    await binding

    let released = false
    const waiting = gate.wait(new AbortController().signal).then(() => { released = true })
    await Promise.resolve()
    expect(released).toBe(false)

    release()
    await waiting
    expect(released).toBe(true)
    await binding.dispose()
  })

  it('pauses and resumes from transition events', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const gate = new StreamPressureGateController()
    const release = ctx.provide('memoryPressure', { snapshot: snapshot('normal') } as never)
    const binding = bindStreamPressure(ctx, gate)
    await binding

    await gate.wait(new AbortController().signal)
    ctx.emit('memory-pressure/transition', snapshot('soft'))
    let released = false
    const waiting = gate.wait(new AbortController().signal).then(() => { released = true })
    await Promise.resolve()
    expect(released).toBe(false)

    ctx.emit('memory-pressure/transition', snapshot('normal'))
    await waiting
    expect(released).toBe(true)
    release()
    await binding.dispose()
  })

  it('releases a paused wait when its stream is cancelled', async () => {
    const gate = new StreamPressureGateController(true)
    const abort = new AbortController()
    let released = false
    const waiting = gate.wait(abort.signal).then(() => { released = true })
    await Promise.resolve()
    expect(released).toBe(false)

    abort.abort()
    await waiting
    expect(released).toBe(true)
  })
})
