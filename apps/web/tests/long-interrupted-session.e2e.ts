// Browser and Host coverage for a long stored Session whose writer crashed
// during a tool-calling turn: cold observation must synthesize deterministic
// closers, Summary must include the interrupted turn, and reloading must keep
// Chat, the stopped notice, and older pages reachable.
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import {
  acknowledgeReloadConnectionLoss, launchWebScaffold, readPersistedEvents, seedSession, watchConsole,
  type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const TURNS = 160
const FIXTURE = await createChatScrollFixture({
  markerPrefix: 'LONG_INTERRUPT',
  title: 'LONG_INTERRUPT crashed tool turn',
  turns: TURNS,
})
const SEED_ID = 'long-interrupted-session-web-e2e'

interface RawEvent {
  readonly type: string
  readonly data?: { readonly turn?: unknown }
}

/**
 * Keep every completed turn, then truncate the final tool turn immediately
 * after its second recorded `tool/call`, leaving an open turn and step with
 * one completed tool result and one started call without a durable result.
 * @param log - complete generated chat-scroll JSONL.
 * @param turns - number of turns in the fixture.
 * @returns JSONL ending inside the last turn's tool step.
 */
function openToolTail(log: string, turns: number): string {
  const lines = log.trimEnd().split('\n')
  const header = lines[0]
  if (header === undefined) throw new Error('fixture has no header')
  const events = lines.slice(1).map(line => JSON.parse(line) as RawEvent)
  const start = events.findIndex(event => event.type === 'turn/start' && event.data?.turn === turns)
  if (start === -1) throw new Error(`fixture has no turn ${String(turns)}`)
  let calls = 0
  let end = -1
  for (let index = start; index < events.length; index += 1) {
    if (events[index]?.type !== 'tool/call') continue
    calls += 1
    if (calls === 2) {
      end = index
      break
    }
  }
  if (end === -1) throw new Error('fixture final turn did not record two tool calls')
  return [header, ...lines.slice(1, end + 2), ''].join('\n')
}

const OPEN_LOG = openToolTail(FIXTURE.log, TURNS)

async function openSeededSession(page: Page): Promise<void> {
  const searchButton = page.getByRole('button', { name: 'Search sessions' })
  if (await searchButton.getAttribute('aria-expanded') !== 'true') await searchButton.click()
  await page.getByRole('textbox', { name: 'Search session names', exact: true }).fill(FIXTURE.markers.user(1))
  const results = page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem')
  const deadline = Date.now() + 60_000
  while (await results.count() !== 1) {
    if (Date.now() > deadline) throw new Error('crashed long session never appeared in the sidebar search results')
    await page.waitForTimeout(200)
  }
  await results.click()
}

async function openTrajectorySummary(page: Page): Promise<void> {
  await page.getByRole('tab', { name: 'Trajectory', exact: true }).click()
  const summary = page.getByRole('button', { name: 'Summary', exact: true })
  if (await summary.count() > 0) await summary.click()
  await page.getByRole('button', { name: /Open in Chat/ }).first().waitFor({ timeout: 30_000 })
}

function chatUserRow(page: Page, turn: number) {
  return page.locator('[data-chat-flow-kind="user"]').filter({ hasText: FIXTURE.markers.user(turn) })
}

describe('web e2e: long crash-interrupted tool turn', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let storedBefore: readonly unknown[]

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    const sessionId: SessionId = await seedSession(
      scaffold, OPEN_LOG, SEED_ID, undefined, { allowOpenTurn: true },
    )
    storedBefore = await readPersistedEvents(scaffold, sessionId)
    using observed = await scaffold.ctx.sessionQuery.observeSession(brandString<SessionId>(SEED_ID), { projectionMode: 'all' })
    expect(observed.persistedEventCount).toBe(storedBefore.length)
    const events = await observed.data.readEvents()
    expect(events.slice(0, observed.persistedEventCount)).toEqual(storedBefore)
    const closers = events.slice(observed.persistedEventCount)
    expect(closers.map(event => event.type)).toEqual(['tool/result', 'step/end', 'turn/end'])
    expect(closers[0]).toMatchObject({
      type: 'tool/result',
      data: {
        error: { code: 'TOOL_OUTCOME_UNKNOWN' },
        message: { source: { callId: 'chat-scroll-160-2' } },
      },
    })
    expect(closers[2]).toMatchObject({
      type: 'turn/end',
      data: { turn: TURNS, reason: { kind: 'interrupted' } },
    })
    expect(await readPersistedEvents(scaffold, brandString<SessionId>(SEED_ID))).toEqual(storedBefore)

    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openSeededSession(page)
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('opens the crashed tool turn in Chat with a stopped notice', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-long-interrupted-chat'))
    await expect.poll(() => page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected'), { timeout: 30_000 }).toBe('true')
    await chatUserRow(page, TURNS).waitFor({ timeout: 30_000 })
    const notice = page.getByRole('status').filter({ hasText: 'Task stopped' })
    await notice.waitFor({ timeout: 15_000 })
    expect(await notice.textContent()).toContain('The DSH process exited before this turn finished')
    expect(await page.locator(`[data-turn-process="${String(TURNS)}"]`).textContent()).toBe('Stopped')
    expect(tripwire.pageErrors).toEqual([])
  })

  it('shows the interrupted turn in Summary and jumps to the oldest Chat turn', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-long-interrupted-summary'))
    await openTrajectorySummary(page)
    const rows = page.getByRole('button', { name: /Open in Chat/ })
    await expect.poll(() => rows.count(), { timeout: 30_000 }).toBe(TURNS)
    const texts = await rows.allTextContents()
    expect(texts[0]).toContain(`Turn ${TURNS}`)
    expect(texts.at(-1)).toContain('Turn 1')
    await page.getByRole('button', { name: new RegExp(FIXTURE.markers.user(1)) }).click()
    await expect.poll(() => page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected'), { timeout: 30_000 }).toBe('true')
    await expect.poll(() => chatUserRow(page, 1).count(), { timeout: 60_000 }).toBeGreaterThan(0)
    expect(tripwire.pageErrors).toEqual([])
  })

  it('keeps the stopped turn and Summary after reload without duplicating durable closers', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-long-interrupted-reload'))
    const warningStart = tripwire.warnings.length
    await page.reload({ waitUntil: 'load' })
    acknowledgeReloadConnectionLoss(tripwire, warningStart)
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openSeededSession(page)
    await expect.poll(() => page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected'), { timeout: 30_000 }).toBe('true')
    await chatUserRow(page, TURNS).waitFor({ timeout: 30_000 })
    await page.getByRole('status').filter({ hasText: 'Task stopped' }).waitFor({ timeout: 15_000 })
    await openTrajectorySummary(page)
    const rows = page.getByRole('button', { name: /Open in Chat/ })
    await expect.poll(() => rows.count(), { timeout: 30_000 }).toBe(TURNS)
    const persisted = await readPersistedEvents(scaffold, brandString<SessionId>(SEED_ID))
    const interruptedEnds = persisted.filter(event => event.type === 'turn/end'
      && event.data.turn === TURNS && event.data.reason.kind === 'interrupted')
    expect(interruptedEnds).toHaveLength(1)
    expect(tripwire.pageErrors).toEqual([])
  })
})
