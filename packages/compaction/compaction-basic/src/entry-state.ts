/**
 * Host-only Session projection of compaction entry and marker state.
 * @module @deepseek-ai/dsh-compaction-basic/entry-state
 */

import { z } from 'zod'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

const seqSchema = z.number().int().nonnegative().transform(SessionSeq)

const compactionEntryStateSchema = z.object({
  openTurn: z.number().int().nonnegative().nullable(),
  unmatchedCompactionStartSeq: seqSchema.nullable(),
  latestEndSeedSeq: seqSchema.nullable(),
}).strict()

/** Marker and turn facts used to admit or reject a compaction transaction. */
export type CompactionEntryState = z.infer<typeof compactionEntryStateSchema>

/**
 * The compaction entry-state unit registered on `ctx.sessionProjections`.
 * Registration lets lock checks and entry decisions use current projected
 * state rather than scanning historical events.
 */
export const compactionEntryProjectionDefinition = {
  key: 'compactionEntry',
  stateVersion: 1,
  stateSchema: compactionEntryStateSchema,
  init: (): CompactionEntryState => ({
    openTurn: null,
    unmatchedCompactionStartSeq: null,
    latestEndSeedSeq: null,
  }),
  apply: (state, event) => {
    switch (event.type) {
      case 'turn/start':
        return state.openTurn === event.data.turn ? state : { ...state, openTurn: event.data.turn }
      case 'turn/end':
        return state.openTurn === null ? state : { ...state, openTurn: null }
      case 'compaction/start':
        return { ...state, unmatchedCompactionStartSeq: event.seq }
      case 'compaction/end':
        return state.unmatchedCompactionStartSeq === null ? state : { ...state, unmatchedCompactionStartSeq: null }
      case 'session/end-seed':
        return { ...state, latestEndSeedSeq: event.seq }
      default:
        return state
    }
  },
} satisfies ProjectionDefinition<'compactionEntry', CompactionEntryState>
