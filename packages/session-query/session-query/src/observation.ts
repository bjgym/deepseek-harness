/** Shared live/prepared observations for Session page and lifecycle consumers. */

import type { Context } from '@deepseek-ai/cordis'
import {
  checkSessionLog, OpenTurnTracker, SessionLogOffset, SessionSeq, validateSeedEvent,
} from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId , SessionLogOffset as SessionLogOffsetType , SessionSeqCursor } from '@deepseek-ai/dsh-session'
import {
  buildForkCreation, SESSION_DATA_CORRUPT, SESSION_EVENT_UNAVAILABLE, SESSION_STATE_HISTORY_UNAVAILABLE,
} from '@deepseek-ai/dsh-session-data'
import type {
  ReadonlySessionData, SessionData, SessionDataService, SessionForkOptions, SessionStateEntry, SessionStateKeySelection,
  SessionStateSnapshot,
} from '@deepseek-ai/dsh-session-data'
import { createStoredSurfaceValidator } from '@deepseek-ai/dsh-session-store'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionPersistenceRevision,
  SessionPersistenceSnapshot,
  SessionReadWindow,
} from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import { SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE, SessionQueryError } from './config.ts'

/** Event bodies read per bounded storage chunk while folding a cold projection baseline. */
const COLD_PROJECTION_CHUNK_EVENTS = 64
/** Estimated event-graph bytes a streaming cold observation may retain for fast range reads. */
const COLD_PROJECTION_RETAIN_LIMIT_BYTES = 26 * 1024 * 1024

/** One exact immutable Session cut retained for the caller's read lifetime. */
export interface SessionObservation extends Disposable {
  /** Whether the cut came from an attached Session or a retained preparation. */
  readonly source: 'live' | 'prepared'
  /** Immutable Session identity metadata. */
  readonly header: SessionHeader
  /** Exact fork-inherited event count paired with {@link header}. */
  readonly inheritedEventCount: SessionLogOffsetType
  /**
   * Cold observations only: how many stored events precede the
   * interrupted-turn repairs the read appended in memory. A live observation
   * omits it; every live event is stored or drained before a sharing fork.
   */
  readonly persistedEventCount?: SessionLogOffsetType
  /**
   * Immutable contiguous events at {@link cursor} when the observation holds
   * the complete resident log. A prepared observation folded through a bounded
   * read window retains events only while its graph stays under a bounded
   * budget; a live observation whose event bodies were released, or a prepared
   * observation without that resident copy, throws.
   * @throws `HarnessError` with code `SESSION_EVENT_UNAVAILABLE` when the
   *   complete event bodies are not resident. Use {@link data}'s `readEvents()`
   *   for explicit ranges.
   * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
   * Compute Session-derived data through its owning Projection state or read event payloads explicitly with `readEvents()`.
   * See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
   */
  readonly events: readonly SessionEvent[]
  /** Last observed event seq, or -1 for an empty log. */
  readonly cursor: SessionSeqCursor
  /** Durable source revision for a cold prepared observation. */
  readonly revision?: SessionPersistenceRevision
  /** Exact projection baseline at {@link cursor}, when the registry is mounted. */
  readonly projections?: ProjectionSnapshot
  /** Read-only data under this observation: a live Session's view, or the data a cold read opened. */
  readonly data: ReadonlySessionData
  /**
   * Retain the same immutable cut for another Host owner.
   * @returns an independently disposable lease over this observation.
   */
  retain(): SessionObservation
}

/** Projection work and cancellation requested for one exact observation. */
export interface SessionObservationOptions {
  /** Optional cancellation while resolving a cold source. */
  readonly signal?: AbortSignal
  /** Whether to compute every projection or leave projection state untouched. */
  readonly projectionMode?: 'all' | 'none'
}

/**
 * One reusable cold observation: read-only data opened over the exact
 * balanced log, valid while the producing persistence instance still reports
 * the same revision.
 */
interface PreparedEntry {
  readonly persistedEventCount: SessionLogOffsetType
  /** Stable service identity whose `stat` produced this revision; proxy references are not instance identities. */
  readonly persistenceIdentity: symbol
  /** Durable revision observed by `stat` immediately before the log read. */
  readonly revision: SessionPersistenceRevision
  /** Read-only data opened from the stored log; projection state for this entry is keyed by it. */
  readonly data: ReadonlySessionData
  /** Active observation leases; a pinned entry (`refs > 0`) is never evicted. */
  refs: number
}

/** Thrown when a compact streaming baseline meets a message-projection event and must retry with full bodies. */
class ColdStreamNeedsSurfaceBodies extends Error {}

/** Deep-freeze one JSON event graph without importing a utility dependency into this query service. */
function freezeEventGraph<T>(value: T): T {
  const pending: unknown[] = [value]
  const seen = new WeakSet<object>()
  while (pending.length > 0) {
    const node = pending.pop()
    if (node === null || typeof node !== 'object' || seen.has(node)) continue
    seen.add(node)
    Object.freeze(node)
    const record = node as Record<string, unknown>
    for (const key of Object.keys(record)) pending.push(record[key])
  }
  return value
}

/**
 * Freeze a JSON event graph and conservatively estimate its JavaScript heap
 * usage in one traversal. The exact string weight is UTF-16 code units; object
 * and array entries add their reference slots, so a retained subset stays
 * under the byte cap without serializing the graph.
 * @param value - one event to freeze and estimate.
 * @returns approximate retained bytes.
 */
function freezeAndEstimateEventBytes(value: unknown): number {
  const pending: unknown[] = [value]
  let bytes = 16
  while (pending.length > 0) {
    const node = pending.pop()
    if (node === null) {
      bytes += 8
      continue
    }
    switch (typeof node) {
      case 'string':
        bytes += node.length * 2 + 16
        break
      case 'number':
      case 'bigint':
      case 'boolean':
        bytes += 8
        break
      case 'object': {
        if (Array.isArray(node)) {
          Object.freeze(node)
          bytes += 32 + node.length * 8
          for (const child of node) pending.push(child)
        } else {
          Object.freeze(node)
          bytes += 48
          const record = node as Record<string, unknown>
          for (const key of Object.keys(record)) {
            bytes += key.length * 2 + 16
            pending.push(record[key])
          }
        }
        break
      }
      default:
        break
    }
  }
  return bytes
}

/**
 * Read-only cold data backed by a bounded persistence window. The stored
 * prefix is read through that window on demand; interrupted-turn closers live
 * beside it, state cells were folded while the observation opened, and a
 * bounded retained event subset serves repeated range reads when it fits.
 */
class ColdStreamSessionData implements ReadonlySessionData {
  readonly header: SessionHeader
  readonly inheritedEventCount = SessionLogOffset(0)
  readonly persistedEventCount: SessionLogOffset
  private closers: readonly SessionEvent[] = []
  private retained: SessionEvent[] | undefined = []
  private retainedBytes = 0
  private closed = false

  constructor(
    header: SessionHeader,
    persistedEventCount: SessionLogOffset,
    private readonly service: SessionDataService,
    private readonly window: SessionReadWindow,
  ) {
    this.header = header
    this.persistedEventCount = persistedEventCount
  }

  /**
   * Install the synthetic closer events determined by the streaming scan.
   * @param closers - deterministic closers appended after the stored prefix.
   */
  setClosers(closers: readonly SessionEvent[]): void {
    this.closers = closers
    for (const closer of closers) this.retainEvent(closer)
  }

  /**
   * Close the backing read window once this view is no longer cached or leased.
   * @returns completion of the idempotent window close.
   */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.window.close()
  }

  /**
   * Retain one validated event for fast complete-range reads while the graph
   * remains under the bounded cap; once exceeded, retained events are dropped
   * and later reads use the storage window.
   * @param event - validated event in sequence order.
   */
  retainEvent(event: SessionEvent): void {
    if (this.retained === undefined) return
    if (!this.retainOne(event)) this.retained = undefined
  }

  get seq(): SessionLogOffset {
    return SessionLogOffset(this.persistedEventCount + this.closers.length)
  }

  get isEmpty(): boolean {
    return this.seq === 0
  }

  get allEventsResident(): boolean {
    return false
  }

  async readEvents(
    fromSeq: SessionLogOffset = SessionLogOffset(0),
    toSeqExclusive: SessionLogOffset = this.seq,
  ): Promise<readonly SessionEvent[]> {
    const length = this.seq
    const start = Math.max(0, Math.min(fromSeq, length))
    const end = Math.max(start, Math.min(toSeqExclusive, length))
    if (start === end) return Object.freeze([])
    if (this.retained !== undefined) {
      return Object.freeze(this.retained.slice(start, end))
    }
    const selected: SessionEvent[] = []
    const storedEnd = Math.min(end, this.persistedEventCount)
    if (start < storedEnd) {
      if (this.window.eventCount < this.persistedEventCount) {
        this.eventUnavailable(SessionSeq(start), 'the stored prefix does not cover the observed cut')
      }
      let offset = start
      while (offset < storedEnd) {
        const count = Math.min(COLD_PROJECTION_CHUNK_EVENTS, storedEnd - offset)
        const page = await this.window.read(offset, count)
        if (page.events.length !== count) {
          this.eventUnavailable(SessionSeq(offset), 'the stored prefix read returned fewer events than requested')
        }
        for (const event of page.events) selected.push(freezeEventGraph(event))
        offset += count
      }
    }
    const closerStart = Math.max(0, start - this.persistedEventCount)
    const closerEnd = Math.max(0, end - this.persistedEventCount)
    for (let index = closerStart; index < closerEnd; index += 1) {
      const event = this.closers[index]
      if (event !== undefined) selected.push(freezeEventGraph(event))
    }
    return Object.freeze(selected)
  }

  eventAt(seq: SessionSeq): SessionEvent | undefined {
    if (seq < 0 || seq >= this.seq) return undefined
    if (this.retained !== undefined) return this.retained[seq]
    return this.eventUnavailable(seq)
  }

  snapshotEvents(
    fromSeq: SessionLogOffset = SessionLogOffset(0),
    toSeqExclusive: SessionLogOffset = this.seq,
  ): readonly SessionEvent[] {
    const length = this.seq
    const start = Math.max(0, Math.min(fromSeq, length))
    const end = Math.max(start, Math.min(toSeqExclusive, length))
    if (start === end) return Object.freeze([])
    if (this.retained !== undefined) return Object.freeze(this.retained.slice(start, end))
    return this.eventUnavailable(SessionSeq(start), 'this cold observation holds projection state and stored ranges, not synchronous event bodies')
  }

  getState(key: string): SessionStateEntry<unknown> | undefined {
    return this.service.getState(this, key)
  }

  getStates(keys?: SessionStateKeySelection): SessionStateSnapshot {
    return this.service.getStates(this, keys)
  }

  async fork(childId: SessionId, options: SessionForkOptions): Promise<SessionData> {
    // Both storage-backed data views create the fork child through their bound service.
    /* jscpd:ignore-start */
    const events = await this.readEvents(SessionLogOffset(0), SessionLogOffset(options.at + 1))
    const { header, options: creation } = buildForkCreation(this, childId, options, events)
    return await this.service.create(header, creation)
    /* jscpd:ignore-end */
  }

  private eventUnavailable(seq: SessionSeq, detail = 'the event body is not resident in this cold observation'): never {
    throw new HarnessError(
      `session "${this.header.id}" event ${seq} is unavailable: ${detail}`,
      SESSION_EVENT_UNAVAILABLE,
    )
  }

  /**
   * Append one frozen event when its estimated graph fits the retention cap.
   * @param event - validated event to retain.
   * @returns false when the cap would be exceeded and retention must stop.
   */
  private retainOne(event: SessionEvent): boolean {
    if (this.retained === undefined) return false
    const estimate = freezeAndEstimateEventBytes(event)
    if (this.retainedBytes + estimate > COLD_PROJECTION_RETAIN_LIMIT_BYTES) return false
    this.retainedBytes += estimate
    this.retained.push(event)
    return true
  }
}

/** Release a discarded or retired streaming view's read window. */
function closeColdData(data: ReadonlySessionData): void {
  if (!(data instanceof ColdStreamSessionData)) return
  void data.close().catch((_closeError: unknown) => {
    // The view is already discarded; its cleanup failure cannot change the caller's result.
  })
}

/**
 * Builds point observations without a corpus listing preflight.
 *
 * Cold reads are cached per session id, keyed by the persistence instance and
 * the `stat` revision observed before the log read: an unchanged revision
 * reuses the opened data without re-reading the log. The cache is bounded
 * (least-recently-used unpinned entries are evicted past the capacity), and
 * entries pinned by active leases survive eviction and replacement — a lease's
 * cut stays valid for the lease lifetime even after a newer revision lands.
 * Disposing the owning context clears the cache and closes unpinned streaming
 * windows; pinned windows close when their last lease releases, and a read
 * completing after disposal is returned without being cached.
 */
export class SessionObservationReader {
  private readonly cache = new Map<SessionId, PreparedEntry>()
  private disposed = false

  /**
   * @param ctx - context carrying Session and optional persistence/projection services.
   * @param cacheCapacity - maximum unpinned cold observations retained for reuse.
   * @param isUnderPressure - current soft-pressure check; true skips caching new observations.
   */
  constructor(
    private readonly ctx: Context,
    private readonly cacheCapacity: number = SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
    private readonly isUnderPressure: () => boolean = () => false,
  ) {
    ctx.effect(() => () => this.dispose(), 'sessionQuery.observations()')
  }

  /**
   * Observe one live-preferred Session and retain a cold preparation until disposal.
   * @param sessionId - logical Session identity.
   * @param options - cancellation and all-or-none projection computation for this read.
   * @returns one exact immutable observation.
   * @throws {@link SessionQueryError} with code `SESSION_QUERY_CORRUPT_SESSION` when live or prepared projection computation fails.
   */
  async read(
    sessionId: SessionId,
    options: SessionObservationOptions = {},
  ): Promise<SessionObservation> {
    const { signal, projectionMode = 'all' } = options
    for (;;) {
      throwIfObservationAborted(signal)
      const live = this.ctx.sessions.get(sessionId)
      if (live !== undefined) return this.live(live, projectionMode)
      const persistence = this.ctx.get('sessionPersistence')
      if (persistence === undefined) throw notFound(sessionId)

      const snapshot = await this.statSource(persistence, sessionId, signal)
      const attachedDuringStat = this.ctx.sessions.get(sessionId)
      if (attachedDuringStat !== undefined) {
        return this.live(attachedDuringStat, projectionMode)
      }
      let entry = this.cachedEntry(persistence.identity, sessionId, snapshot.revision)
      if (entry !== undefined && projectionMode === 'none' && entry.data.allEventsResident === false) {
        // A projection-only cold entry carries no resident log; an explicit
        // full-log read must not inherit that representation.
        entry = undefined
      }
      if (
        entry !== undefined
        && projectionMode !== 'none'
        && entry.data.allEventsResident === false
        && this.missingStreamedState(entry.data)
      ) {
        // A state registered after this streaming entry was folded has no cell
        // and cannot fall back to a resident log; restream every live state.
        this.retireCached(sessionId, entry)
        entry = undefined
      }
      if (entry === undefined) {
        let data: ReadonlySessionData
        try {
          data = projectionMode === 'all'
            ? await this.loadStreamingSource(sessionId, signal) ?? await this.loadSource(sessionId, signal)
            : await this.loadSource(sessionId, signal)
        } catch (error: unknown) {
          if (!hasCode(error, SESSION_DATA_CORRUPT)) throw error
          // A live owner that attached meanwhile is the fresher source, so
          // retry the live path. Otherwise the stored log failed restore validation.
          if (this.ctx.sessions.get(sessionId) !== undefined) continue
          throw new SessionQueryError(
            `stored session "${sessionId}" is corrupt: ${error.message}`,
            'SESSION_QUERY_CORRUPT_SESSION',
            { cause: error.cause },
          )
        }
        try {
          throwIfObservationAborted(signal)
        } catch (error: unknown) {
          closeColdData(data)
          throw error
        }
        const attached = this.ctx.sessions.get(sessionId)
        if (attached !== undefined) {
          closeColdData(data)
          return this.live(attached, projectionMode)
        }
        entry = {
          persistedEventCount: data.persistedEventCount ?? data.seq,
          persistenceIdentity: persistence.identity,
          revision: snapshot.revision,
          data,
          refs: 0,
        }
        this.store(sessionId, entry)
      }

      let projections: ProjectionSnapshot | undefined
      try {
        projections = projectionMode === 'none' ? undefined : this.preparedProjections(entry)
        // A unit stopped by a failed transition fails the read as its own fold did.
        if (projections !== undefined && 'error' in projections) throw projections.error
      } catch (error: unknown) {
        if (this.cache.get(sessionId) !== entry) closeColdData(entry.data)
        throw new SessionQueryError(
          `failed to project session "${sessionId}": ${errorMessage(error)}`,
          'SESSION_QUERY_CORRUPT_SESSION',
          { cause: error },
        )
      }
      return this.preparedLease(sessionId, entry, projections)
    }
  }

  /** Observe the stored snapshot, mapping absence and backend failures to the query taxonomy. */
  private async statSource(
    persistence: SessionPersistence,
    sessionId: SessionId,
    signal: AbortSignal | undefined,
  ): Promise<SessionPersistenceSnapshot> {
    let snapshot: SessionPersistenceSnapshot | undefined
    try {
      snapshot = await persistence.stat(sessionId, signal === undefined ? undefined : { signal })
    } catch (error: unknown) {
      throwIfObservationAborted(signal)
      throw mapPersistenceFailure(sessionId, error)
    }
    throwIfObservationAborted(signal)
    if (snapshot === undefined) throw notFound(sessionId)
    if (snapshot.header.id !== sessionId) {
      throw new SessionQueryError(
        `session persistence returned "${snapshot.header.id}" for "${sessionId}"`,
        'SESSION_QUERY_SOURCE_CONFLICT',
      )
    }
    return snapshot
  }

  /** Open the complete balanced cold log for reading, mapping backend failures to the query taxonomy; validation failures pass through. */
  private async loadSource(
    sessionId: SessionId,
    signal: AbortSignal | undefined,
  ): Promise<ReadonlySessionData> {
    const service = this.ctx.get('sessionData')
    if (service === undefined) {
      throw new SessionQueryError(
        `failed to observe session "${sessionId}": no SessionData provider is mounted`,
        'SESSION_QUERY_PERSISTENCE_FAILED',
      )
    }
    try {
      return await service.open(sessionId, { mode: 'read', ...signal === undefined ? {} : { signal } })
    } catch (error: unknown) {
      throwIfObservationAborted(signal)
      throw hasCode(error, SESSION_DATA_CORRUPT) ? error : mapPersistenceFailure(sessionId, error)
    }
  }

  /**
   * Try a bounded cold projection observation: fold every live state and fold
   * the surface while streaming through a stored read window, retaining only
   * state cells, closers, and the data view. A compact surface pass restarts
   * with full surface bodies when a message-projection event needs them;
   * seeded logs, historical formats, backends without a read window, and a
   * state registered mid-fold use the complete read instead.
   * @param sessionId - stored Session identity.
   * @param signal - optional cancellation.
   * @returns data with folded state cells, or `undefined` when the complete read is required.
   */
  private async loadStreamingSource(
    sessionId: SessionId,
    signal: AbortSignal | undefined,
  ): Promise<ReadonlySessionData | undefined> {
    const persistence = this.ctx.get('sessionPersistence')
    const service = this.ctx.get('sessionData')
    if (persistence === undefined || service === undefined) return undefined
    let window: SessionReadWindow | undefined
    try {
      window = await persistence.openReadWindow(sessionId, signal === undefined ? undefined : { signal })
    } catch (error: unknown) {
      throwIfObservationAborted(signal)
      throw mapPersistenceFailure(sessionId, error)
    }
    if (window === undefined) return undefined
    const source = window
    let retainedWindow = false
    try {
      if (source.header.id !== sessionId) {
        throw new SessionQueryError(
          `session persistence returned "${source.header.id}" for "${sessionId}"`,
          'SESSION_QUERY_SOURCE_CONFLICT',
        )
      }
      if (source.header.isSeeded || source.inheritedEventCount !== 0) {
        return undefined
      }
      let header: SessionHeader
      try {
        header = checkSessionLog(sessionId, source.header, [], SessionLogOffset(0), 'detached').header
      } catch (error: unknown) {
        throw new HarnessError(
          `stored session "${sessionId}" is corrupt: ${errorMessage(error)}`,
          SESSION_DATA_CORRUPT,
          { cause: error },
        )
      }
      const messageProjections = this.ctx.sessions.messageProjections
      const stream = async (compact: boolean, iterate: boolean): Promise<ReadonlySessionData | undefined> => {
        const data = new ColdStreamSessionData(header, source.eventCount, service, source)
        const projectionTypes = new Set(messageProjections.map(projection => projection.type))
        const validator = createStoredSurfaceValidator(
          messageProjections,
          compact ? { compactSurfaceBodies: true } : undefined,
        )
        const tracker = new OpenTurnTracker({ kind: 'interrupted' })
        const chunks = (async function* (): AsyncGenerator<readonly SessionEvent[]> {
          let expected = 0
          const accept = (events: readonly SessionEvent[]): SessionEvent[] => {
            const validated: SessionEvent[] = []
            for (const event of events) {
              if (compact && projectionTypes.has(event.type)) throw new ColdStreamNeedsSurfaceBodies()
              const checked = validateSeedEvent(event, expected, 'detached')
              validator.validate(checked)
              tracker.observe(checked)
              data.retainEvent(checked)
              validated.push(checked)
              expected += 1
            }
            return validated
          }
          if (iterate && source.iterate !== undefined) {
            for await (const page of source.iterate(signal === undefined ? undefined : { signal })) {
              const validated = accept(page.events)
              if (validated.length > 0) yield validated
            }
          } else {
            for (let offset = 0; offset < source.eventCount; offset += COLD_PROJECTION_CHUNK_EVENTS) {
              signal?.throwIfAborted()
              const length = Math.min(COLD_PROJECTION_CHUNK_EVENTS, source.eventCount - offset)
              const page = await source.read(offset, length, signal === undefined ? undefined : { signal })
              if (page.events.length !== length) {
                throw new Error(
                  `stored session "${sessionId}" returned ${String(page.events.length)} events at seq ${String(offset)} where ${String(length)} were required`,
                )
              }
              const validated = accept(page.events)
              if (validated.length > 0) yield validated
            }
          }
          if (expected !== source.eventCount) {
            throw new Error(
              `stored session "${sessionId}" streamed ${String(expected)} events where ${String(source.eventCount)} were required`,
            )
          }
          const closers = tracker.closers()
          const checkedClosers: SessionEvent[] = []
          for (let index = 0; index < closers.length; index += 1) {
            const closer = closers[index] as SessionEvent
            const checked = validateSeedEvent(closer, source.eventCount + index, 'detached')
            validator.validate(checked)
            checkedClosers.push(checked)
          }
          data.setClosers(checkedClosers)
          if (checkedClosers.length > 0) yield checkedClosers
        })()
        try {
          await service.foldStatesFromEvents(data, chunks)
        } catch (error: unknown) {
          if (error instanceof ColdStreamNeedsSurfaceBodies) throw error
          throwIfObservationAborted(signal)
          if (error instanceof SessionQueryError || hasCode(error, SESSION_DATA_CORRUPT)) throw error
          throw new HarnessError(
            `stored session "${sessionId}" is corrupt: ${errorMessage(error)}`,
            SESSION_DATA_CORRUPT,
            { cause: error },
          )
        }
        if (this.missingStreamedState(data)) {
          // A state registered while the stream was folding has no cell in this
          // baseline; the complete read folds every state registered now.
          return undefined
        }
        return data
      }
      let data: ReadonlySessionData | undefined
      try {
        data = await stream(true, true)
      } catch (error: unknown) {
        if (!(error instanceof ColdStreamNeedsSurfaceBodies)) throw error
        throwIfObservationAborted(signal)
        data = await stream(false, false)
      }
      if (data === undefined) return undefined
      retainedWindow = true
      return data
    } finally {
      if (!retainedWindow) {
        await source.close().catch((_closeError: unknown) => {
          // The completed baseline or its primary read/validation failure owns the result.
        })
      }
    }
  }

  /** Return a still-valid cached entry and mark it most recently used. */
  private cachedEntry(
    persistenceIdentity: symbol,
    sessionId: SessionId,
    revision: SessionPersistenceRevision,
  ): PreparedEntry | undefined {
    const cached = this.cache.get(sessionId)
    if (cached === undefined || cached.persistenceIdentity !== persistenceIdentity || cached.revision !== revision) {
      return undefined
    }
    this.cache.delete(sessionId)
    this.cache.set(sessionId, cached)
    return cached
  }

  /** Insert or replace the entry for one id, then evict past the capacity. */
  private store(sessionId: SessionId, entry: PreparedEntry): void {
    if (this.disposed || this.isUnderPressure()) return
    const previous = this.cache.get(sessionId)
    if (previous !== undefined && previous !== entry) this.retireCached(sessionId, previous)
    this.cache.set(sessionId, entry)
    this.evictPastCapacity(entry)
  }

  /**
   * Remove one entry from the cache and release its streaming window when no
   * lease pins it. A pinned entry closes when its last lease releases.
   * @param sessionId - id whose cache mapping is removed.
   * @param entry - exact cached entry being retired.
   */
  private retireCached(sessionId: SessionId, entry: PreparedEntry): void {
    if (this.cache.get(sessionId) !== entry) return
    this.cache.delete(sessionId)
    if (entry.refs === 0) closeColdData(entry.data)
  }

  /**
   * Close one entry's backing stream after it leaves the cache.
   * @param entry - retired entry no longer reachable from the cache.
   */
  private closeEntry(entry: PreparedEntry): void {
    closeColdData(entry.data)
  }

  /**
   * Evict oldest unpinned entries until the cache fits its capacity again.
   * Runs on store and whenever a lease release unpins an entry, so leases
   * that pinned every candidate cannot leave the cache over budget for good.
   * @param keep - the entry being stored, about to be leased; never evicted.
   */
  private evictPastCapacity(keep?: PreparedEntry): void {
    if (this.cache.size <= this.cacheCapacity) return
    for (const [id, candidate] of this.cache) {
      if (candidate === keep || candidate.refs > 0) continue
      this.cache.delete(id)
      this.closeEntry(candidate)
      if (this.cache.size <= this.cacheCapacity) return
    }
  }

  /**
   * Drop every unpinned cached observation while retaining entries pinned by
   * active leases. A later read reloads an evicted Session when it is needed.
   * @returns the number of cached entries removed.
   */
  evictUnpinned(): number {
    let evicted = 0
    for (const [id, entry] of this.cache) {
      if (entry.refs > 0) continue
      this.cache.delete(id)
      this.closeEntry(entry)
      evicted += 1
    }
    return evicted
  }

  /**
   * Discard cached observations and close unpinned streaming windows.
   * The owning context calls this automatically; a pinned window closes when its last lease releases.
   * @returns completion of the immediate window closes.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    const entries = [...this.cache.values()]
    this.cache.clear()
    await Promise.all(entries.map(async (entry) => {
      if (entry.refs > 0 || !(entry.data instanceof ColdStreamSessionData)) return
      await entry.data.close().catch((_closeError: unknown) => {
        // The owning context is gone; its discarded views cannot report closure failures.
      })
    }))
  }

  /** Build one disposable lease over a cached entry, pinning it until every lease releases. */
  private preparedLease(
    sessionId: SessionId,
    entry: PreparedEntry,
    projections: ProjectionSnapshot | undefined,
  ): SessionObservation {
    entry.refs += 1
    const lease = (): SessionObservation => {
      let disposed = false
      const cursor: SessionSeqCursor = entry.data.seq === 0 ? -1 : SessionSeq(entry.data.seq - 1)
      return {
        source: 'prepared',
        header: entry.data.header,
        inheritedEventCount: entry.data.inheritedEventCount,
        persistedEventCount: entry.persistedEventCount,
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        get events() {
          // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
          return entry.data.snapshotEvents()
        },
        cursor,
        revision: entry.revision,
        ...projections === undefined ? {} : { projections },
        data: entry.data,
        retain: () => {
          if (disposed) throw new Error(`session observation "${sessionId}" is disposed`)
          entry.refs += 1
          return lease()
        },
        [Symbol.dispose]: () => {
          if (disposed) return
          disposed = true
          entry.refs -= 1
          if (entry.refs === 0) {
            if (this.cache.get(sessionId) === entry) this.evictPastCapacity()
            else this.closeEntry(entry)
          }
        },
      }
    }
    return lease()
  }

  private live(
    session: Session,
    projectionMode: NonNullable<SessionObservationOptions['projectionMode']>,
  ): SessionObservation {
    // The cut is the log length now. The log only appends, so the prefix
    // below `seq` is the same array whenever a consumer first reads `events`.
    const seq = session.seq
    let materialized: readonly SessionEvent[] | undefined
    let projections: ProjectionSnapshot | undefined
    try {
      projections = projectionMode === 'none'
        ? undefined
        : this.ctx.get('sessionProjections')?.getProjections(session)
      // A unit stopped by a failed transition fails the read as its own fold did.
      if (projections !== undefined && 'error' in projections) throw projections.error
    } catch (error: unknown) {
      throw new SessionQueryError(
        `failed to project session "${session.id}": ${errorMessage(error)}`,
        'SESSION_QUERY_CORRUPT_SESSION',
        { cause: error },
      )
    }
    const lease = (): SessionObservation => {
      let disposed = false
      return {
        source: 'live',
        header: session.header,
        inheritedEventCount: session.inheritedEventCount,
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        get events() {
          // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
          materialized ??= session.snapshotEvents(SessionLogOffset(0), seq)
          return materialized
        },
        cursor: seq === 0 ? -1 : SessionSeq(seq - 1),
        ...projections === undefined ? {} : { projections },
        data: session.readonlyView(),
        retain: () => {
          if (disposed) throw new Error(`session observation "${session.id}" is disposed`)
          return lease()
        },
        [Symbol.dispose]: () => { disposed = true },
      }
    }
    return lease()
  }

  private preparedProjections(entry: PreparedEntry): ProjectionSnapshot | undefined {
    return this.ctx.get('sessionProjections')?.getProjections(entry.data)
  }

  /**
   * Whether a streaming cold data view lacks a cell for any live state. The
   * read creates an unavailable cell for a missing state; that cell is
   * discarded with the entry before the restreamed replacement installs one.
   * @param data - streaming cold data from the observation cache.
   * @returns true when at least one live state reports unavailable history.
   */
  private missingStreamedState(data: ReadonlySessionData): boolean {
    const states = data.getStates()
    if (states.error === undefined) return false
    for (const key of Object.keys(states.meta)) {
      if (!states.meta[key]?.error) continue
      if (hasCode(data.getState(key)?.error, SESSION_STATE_HISTORY_UNAVAILABLE)) return true
    }
    return false
  }
}

function throwIfObservationAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return
  throw new SessionQueryError(
    'session observation was aborted',
    'SESSION_QUERY_ABORTED',
    { cause: signal.reason },
  )
}

function mapPersistenceFailure(sessionId: SessionId, error: unknown): SessionQueryError {
  if (hasErrorName(error, 'SessionPersistenceNotFoundError')) return notFound(sessionId, error)
  if (hasErrorName(error, 'SessionPersistenceCorruptionError')) {
    return new SessionQueryError(
      `stored session "${sessionId}" is corrupt: ${error.message}`,
      'SESSION_QUERY_CORRUPT_SESSION',
      { cause: error },
    )
  }
  return new SessionQueryError(
    `failed to observe session "${sessionId}": ${errorMessage(error)}`,
    'SESSION_QUERY_PERSISTENCE_FAILED',
    { cause: error },
  )
}

function notFound(sessionId: SessionId, cause?: unknown): SessionQueryError {
  return new SessionQueryError(
    `session "${sessionId}" not found`,
    'SESSION_QUERY_SESSION_NOT_FOUND',
    cause === undefined ? undefined : { cause },
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error'
}

function hasCode(error: unknown, code: string): error is Error & { readonly code: string } {
  return error instanceof Error && 'code' in error && error.code === code
}

function hasErrorName(error: unknown, name: string): error is Error {
  return error instanceof Error && error.name === name
}
