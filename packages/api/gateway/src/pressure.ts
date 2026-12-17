/** Host memory-pressure gating for Gateway stream source production. */

import type { Context } from '@deepseek-ai/cordis'
import type { MemoryPressureLevel } from '@deepseek-ai/dsh-memory-pressure'

/** Read abort state without narrowing a mutable property across an await. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

/** A gate stream pumps await before producing or sending each item. */
export interface StreamPressureGate {
  /**
   * Resolve when pressure is clear, or when the stream is cancelled.
   * @param signal - cancellation signal of the waiting stream.
   * @returns a promise that never rejects for pressure or cancellation.
   */
  wait(signal: AbortSignal): Promise<void>
}

/** Pause and resume stream production from Host memory-pressure transitions. */
export class StreamPressureGateController implements StreamPressureGate {
  private pausedState = false
  private readonly waiters = new Set<() => void>()

  /**
   * @param paused - start paused when pressure is already soft.
   */
  constructor(paused = false) {
    this.pausedState = paused
  }

  /** Pause future waits until {@link resume} or stream cancellation. */
  pause(): void {
    this.pausedState = true
  }

  /** Release every paused wait; a gate that is already open is unchanged. */
  resume(): void {
    if (!this.pausedState) return
    this.pausedState = false
    for (const wake of [...this.waiters]) wake()
  }

  /** @inheritdoc */
  async wait(signal: AbortSignal): Promise<void> {
    if (isAborted(signal)) return
    while (this.pausedState && !isAborted(signal)) {
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          this.waiters.delete(wake)
          signal.removeEventListener('abort', wake)
          resolve()
        }
        this.waiters.add(wake)
        signal.addEventListener('abort', wake, { once: true })
      })
    }
  }
}

/**
 * Bind one gate to the optional Host memory-pressure service for the Gateway
 * context's lifetime. Losing the service resumes the gate, so streams are not
 * paused by a signal source that is no longer present.
 * @param ctx - owning Gateway context.
 * @param gate - gate shared with accepted stream connections.
 * @returns the injection fiber that owns the binding.
 */
export function bindStreamPressure(ctx: Context, gate: StreamPressureGateController): ReturnType<Context['inject']> {
  return ctx.inject(['memoryPressure'], (pressureCtx) => {
    const apply = (level: MemoryPressureLevel): void => {
      if (level === 'soft') gate.pause()
      else gate.resume()
    }
    apply(pressureCtx.memoryPressure.snapshot.level)
    pressureCtx.on('memory-pressure/transition', (state) => { apply(state.level) })
    pressureCtx.effect(() => () => { gate.resume() }, 'gateway.memory-pressure()')
  })
}
