/**
 * Durable admission state for the dynamic runtime-context snapshot.
 * @module @deepseek-ai/dsh-agent-loop/runtime-context
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, ContextSnapshotSection } from '@deepseek-ai/dsh-llm'
import { isReplacementSurfaceEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed
  }
}

const SOURCE = 'runtime-context'
const CLEARED = '<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>'

function isOwned(message: UserMessage): boolean {
  return message.source.kind === SOURCE
}

/** Older runtime-context messages may omit the structured snapshot contributions. */
function sectionsOf(message: UserMessage): readonly ContextSnapshotSection[] | undefined {
  return message.source.kind === SOURCE && message.source.form === 'snapshot' ? message.source.sections : undefined
}

const seqSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).transform(SessionSeq)

const runtimeContextStateSchema = z.object({
  ever: z.boolean(),
  snapshots: z.array(z.object({
    seq: seqSchema,
    sections: z.array(z.object({ name: z.string(), text: z.string() }).strict()).optional(),
  }).strict()),
}).strict()

/** Runtime-context state: whether any owned snapshot ever committed and every one still visible. */
export type RuntimeContextProjectionState = z.infer<typeof runtimeContextStateSchema>

/** Host-only projection of runtime-context snapshots still present on the current surface. */
export const runtimeContextProjectionDefinition = {
  key: 'runtimeContext',
  stateVersion: 1,
  stateSchema: runtimeContextStateSchema,
  init: (): RuntimeContextProjectionState => ({ ever: false, snapshots: [] }),
  apply: (state, event) => {
    const owned = event.type === 'user/message' && isOwned(event.data)
    const removed = isReplacementSurfaceEvent(event) && event.sourceEventSeqs !== undefined
      ? new Set(event.sourceEventSeqs)
      : undefined
    let snapshots = state.snapshots
    if (removed !== undefined && snapshots.some(snapshot => removed.has(snapshot.seq))) {
      snapshots = snapshots.filter(snapshot => !removed.has(snapshot.seq))
    }
    if (owned) {
      const sections = sectionsOf(event.data)
      const snapshot = sections === undefined
        ? { seq: event.seq }
        : { seq: event.seq, sections: [...sections] }
      snapshots = [...snapshots, snapshot]
    }
    if (!owned && snapshots === state.snapshots) return state
    return { ever: state.ever || owned, snapshots }
  },
} satisfies ProjectionDefinition<'runtimeContext', RuntimeContextProjectionState>

/** Tracks the last retained runtime-context snapshot without owning its commit. */
export class RuntimeContextProjection {
  /**
   * Create one per-Agent view over the shared runtime-context projection.
   * @param readState - current projected state for this Agent's exact Session.
   */
  constructor(private readonly readState: () => RuntimeContextProjectionState) {}

  /**
   * Create an uncommitted reminder only when the retained value differs.
   * The first snapshot omits supersession; later snapshots also override facts
   * retained in compaction summaries. Proposals do not advance committed state.
   * @param sections - named contributions that formed the current snapshot.
   * @returns a candidate user message, or `undefined` when no update is needed.
   */
  project(sections: readonly ContextSnapshotSection[]): UserMessage | undefined {
    const state = this.readState()
    const previous = state.snapshots.at(-1)?.sections
    if (!state.ever && sections.length === 0) return
    if (previous !== undefined && deepEqualJson(previous, sections)) return
    const intro = !state.ever
      ? 'The following information describes your current session:'
      : 'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.'
    const body = sections.map(section => section.text).join('\n\n')
      .replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`)
    const snapshot = sections.length === 0
      ? CLEARED
      : `<system-reminder>\n${intro}\n\n${body}\n</system-reminder>`
    return createUserMessage({
      content: [{ type: 'text', text: snapshot }],
      source: { kind: SOURCE, form: 'snapshot', sections },
    })
  }
}
