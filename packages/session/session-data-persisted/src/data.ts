/**
 * Persisted Session data: event bodies stay in memory until a storage-backed
 * release covers them; writable data stores events through its persistence
 * write handle when it owns one, and bounded storage windows serve released
 * ranges.
 * @module @deepseek-ai/dsh-session-data-persisted/data
 */

import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { CheckSessionLogResult, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { buildForkCreation, ReadonlyArraySessionData } from '@deepseek-ai/dsh-session-data'
import type { SessionData, SessionDataService, SessionForkOptions } from '@deepseek-ai/dsh-session-data'
import type { SessionHandle, SessionReadWindow } from '@deepseek-ai/dsh-session-persistence'

/**
 * Persisted data holding all persisted-data behavior: the bound creating
 * service, an optional persistence write handle with its stored count, and
 * `flush` and `close` serialized in call order (both do nothing without a
 * handle). The inherited `writable` flag alone separates read-only from
 * writable instances: this class is read-only and its `append` throws
 * `HarnessError` with code `SESSION_DATA_READONLY`; the writable
 * {@link PersistedSessionData} only overrides the flag. Capabilities that go
 * through the bound service (fork) attach here. A supplied bounded-window
 * opener lets the data release bodies its stored prefix covers and restore
 * those ranges through {@link readEvents}.
 * Opened for reading, it is a snapshot taken at open with `persistedEventCount`.
 */
export class ReadonlyPersistedSessionData extends ReadonlyArraySessionData {
  /** Events read from storage, excluding in-memory interrupted-turn closers; only data opened for reading has it. */
  readonly persistedEventCount?: SessionLogOffset
  private readonly handle: SessionHandle | undefined
  private readonly openReadWindow: (() => Promise<SessionReadWindow | undefined>) | undefined
  private storedCount: number
  private queue: Promise<void> = Promise.resolve()
  private closing: Promise<void> | undefined
  private released = false

  /**
   * @param log - validated log; the data takes ownership of `log.events`.
   * @param service - the `sessionData` service the data binds: the service that creates or opens it.
   * @param options.handle - owned write handle, released by {@link close}; omitted without a persistence backend or for reading.
   * @param options.storedCount - number of leading events the handle already stores.
   * @param options.persistedEventCount - events read from storage, excluding in-memory interrupted-turn closers; read opens always pass it.
   * @param options.openReadWindow - optional opener for a bounded stored prefix of this Session.
   */
  constructor(
    log: CheckSessionLogResult,
    service: SessionDataService,
    options: {
      readonly handle?: SessionHandle
      readonly storedCount?: number
      readonly persistedEventCount?: SessionLogOffset
      readonly openReadWindow?: () => Promise<SessionReadWindow | undefined>
    } = {},
  ) {
    super(log, service)
    this.handle = options.handle
    this.openReadWindow = options.openReadWindow
    this.storedCount = options.storedCount ?? 0
    if (options.persistedEventCount !== undefined) this.persistedEventCount = options.persistedEventCount
  }

  override get allEventsResident(): boolean {
    return !this.released
  }

  /**
   * Append to the owned handle only the events it has not stored: the seed,
   * inherited or resume markers, and recovery closers buffered before the
   * Session enters the store. Live events committed after entry are stored by
   * the persistence backend's `session/event` listener through the same
   * handle, so flushing after entry can append that batch a second time.
   * Does nothing without a handle.
   * @returns a promise that settles after the buffered prefix reaches the handle.
   */
  override flush(): Promise<void> {
    const handle = this.handle
    if (handle === undefined) return Promise.resolve()
    return this.serial(async () => {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const suffix = this.snapshotEvents(SessionLogOffset(this.storedCount))
      if (suffix.length > 0) await handle.append(suffix)
      this.storedCount += suffix.length
    })
  }

  override close(): Promise<void> {
    const handle = this.handle
    if (handle === undefined) return Promise.resolve()
    return this.closing ??= this.serial(() => handle.close())
  }

  /**
   * Create the fork child through the bound `sessionData` service's `create`; the child binds that same service.
   * @throws `HarnessError` with code `SESSION_DATA_SERVICE_UNAVAILABLE` when the bound service has expired; nothing is stored then.
   */
  override async fork(childId: SessionId, options: SessionForkOptions): Promise<SessionData> {
    const events = await this.readEvents(SessionLogOffset(0), SessionLogOffset(options.at + 1))
    const { header, options: creation } = buildForkCreation(this, childId, options, events)
    return await this.service.create(header, creation)
  }

  /** Run `operation` after every earlier flush or close settles; a failure does not block later ones. */
  private serial(operation: () => Promise<void>): Promise<void> {
    const run = this.queue.then(operation)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Read a range through storage when some bodies are no longer resident.
   * Resident bodies keep their identity; missing contiguous ranges come from
   * one pinned stored-prefix window, which is closed after the read.
   * @param fromSeq - inclusive start.
   * @param toSeqExclusive - exclusive end.
   * @returns a frozen array of deeply frozen events.
   */
  override async readEvents(
    fromSeq: SessionLogOffset = SessionLogOffset(0),
    toSeqExclusive: SessionLogOffset = this.seq,
  ): Promise<readonly SessionEvent[]> {
    const length = this.events.length
    const start = Math.max(0, Math.min(fromSeq, length))
    const end = Math.max(start, Math.min(toSeqExclusive, length))
    let firstHole = -1
    for (let seq = start; seq < end; seq++) {
      if (this.events[seq] === undefined) {
        firstHole = seq
        break
      }
    }
    if (firstHole === -1) return super.readEvents(fromSeq, toSeqExclusive)
    const opener = this.openReadWindow
    if (opener === undefined) this.eventUnavailable(SessionSeq(firstHole), 'no bounded storage reader is configured')
    const window = await opener()
    if (window === undefined) this.eventUnavailable(SessionSeq(firstHole), 'storage does not expose a bounded read window')
    try {
      let highestHole = firstHole
      for (let seq = firstHole + 1; seq < end; seq++) {
        if (this.events[seq] === undefined) highestHole = seq
      }
      if (window.eventCount <= highestHole) {
        this.eventUnavailable(SessionSeq(highestHole), 'the stored prefix does not cover the released event')
      }
      const selected: SessionEvent[] = []
      for (let seq = start; seq < end;) {
        const resident = this.events[seq]
        if (resident !== undefined) {
          selected.push(resident)
          seq += 1
          continue
        }
        const holeStart = seq
        while (seq < end && this.events[seq] === undefined) seq += 1
        const read = await window.read(holeStart, seq - holeStart)
        if (read.events.length !== seq - holeStart) {
          this.eventUnavailable(SessionSeq(holeStart), 'the stored read returned fewer events than requested')
        }
        selected.push(...read.events)
      }
      return Object.freeze(selected)
    } finally {
      await window.close().catch((_closeError: unknown) => {
        // The read result or unavailable error remains primary when closing the temporary window fails.
      })
    }
  }

  /**
   * Release resident bodies after a stored prefix covers every resident sequence
   * requested. Used by the writable subclass's public capability.
   * @param seqs - requested committed sequences.
   * @returns whether every requested body is now non-resident.
   */
  protected async releaseResident(seqs: readonly SessionSeq[]): Promise<boolean> {
    const requested = new Set<SessionSeq>()
    for (const seq of seqs) {
      if (!Number.isSafeInteger(seq) || seq < 0 || seq >= this.events.length) return false
      requested.add(seq)
    }
    const resident = [...requested].filter(seq => this.events[seq] !== undefined)
    if (resident.length === 0) return true
    const opener = this.openReadWindow
    if (opener === undefined) return false
    const window = await opener()
    if (window === undefined) return false
    try {
      let highest = -1
      for (const seq of resident) if (seq > highest) highest = seq
      if (window.eventCount <= highest) return false
      for (const seq of resident) this.events[seq] = undefined
      this.eventsSnapshot = undefined
      this.released = true
      return true
    } finally {
      await window.close().catch((_closeError: unknown) => {
        // A failed temporary-window close does not undo an already-established release.
      })
    }
  }
}

/** Writable persisted data: {@link ReadonlyPersistedSessionData} with its `writable` flag set. */
export class PersistedSessionData extends ReadonlyPersistedSessionData implements SessionData {
  /**
   * Release event bodies covered by this Session's bounded stored prefix; see
   * {@link SessionData.releaseEvents}.
   * @param seqs - committed event sequences to release.
   * @returns whether every requested body is now non-resident.
   */
  async releaseEvents(seqs: readonly SessionSeq[]): Promise<boolean> {
    return this.releaseResident(seqs)
  }

  protected override get writable(): boolean {
    return true
  }
}
