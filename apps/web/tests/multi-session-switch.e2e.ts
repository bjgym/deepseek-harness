// Browser coverage for switching between long cold Sessions: each session
// must keep its own Chat/Summary content, old-turn jumps must stay scoped to
// the selected session, and rapid switching must not leak stale history.
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { createChatScrollFixture, type ChatScrollFixture } from './chat-scroll-fixture.ts'
import {
  acknowledgeReloadConnectionLoss, foldStoredSession, launchWebScaffold, seedSession, watchConsole,
  type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const TURNS = 120
const A = await createChatScrollFixture({
  markerPrefix: 'MULTI_A',
  title: 'MULTI_SWITCH A long session',
  turns: TURNS,
})
const B = await createChatScrollFixture({
  markerPrefix: 'MULTI_B',
  title: 'MULTI_SWITCH B long session',
  turns: TURNS,
})
const SEED_A = 'multi-session-switch-web-a'
const SEED_B = 'multi-session-switch-web-b'

async function openSession(page: Page, fixture: ChatScrollFixture): Promise<void> {
  const searchButton = page.getByRole('button', { name: 'Search sessions' })
  if (await searchButton.getAttribute('aria-expanded') !== 'true') await searchButton.click()
  await page.getByRole('textbox', { name: 'Search session names', exact: true }).fill(fixture.markers.user(1))
  const result = page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem')
    .filter({ hasText: fixture.title })
  await result.waitFor({ timeout: 60_000 })
  await result.click()
}

async function openTrajectorySummary(page: Page): Promise<void> {
  await page.getByRole('tab', { name: 'Trajectory', exact: true }).click()
  const summary = page.getByRole('button', { name: 'Summary', exact: true })
  if (await summary.count() > 0) await summary.click()
  await page.getByRole('button', { name: /Open in Chat/ }).first().waitFor({ timeout: 30_000 })
}

function chatUserRow(page: Page, fixture: ChatScrollFixture, turn: number) {
  return page.locator('[data-chat-flow-kind="user"]').filter({ hasText: fixture.markers.user(turn) })
}

async function expectSummaryRows(page: Page, count: number): Promise<void> {
  const rows = page.getByRole('button', { name: /Open in Chat/ })
  await expect.poll(() => rows.count(), { timeout: 30_000 }).toBe(count)
}

describe('web e2e: switching between long stored sessions', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    const a = await seedSession(scaffold, A.log, SEED_A)
    await foldStoredSession(scaffold, a)
    const b = await seedSession(scaffold, B.log, SEED_B)
    await foldStoredSession(scaffold, b)
    browser = await chromium.launch()
    page = await newEnglishPage(browser, 900)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('opens each long session with its own Chat content and Summary rows', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-multi-switch-open'))
    await openSession(page, A)
    await expect.poll(() => page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected'), { timeout: 30_000 }).toBe('true')
    await chatUserRow(page, A, TURNS).waitFor({ timeout: 30_000 })
    expect(await chatUserRow(page, B, TURNS).count()).toBe(0)
    await openTrajectorySummary(page)
    await expectSummaryRows(page, TURNS)
    expect((await page.getByRole('button', { name: /Open in Chat/ }).first().textContent()) ?? '').toContain(`Turn ${TURNS}`)
    await page.getByRole('tab', { name: 'Chat', exact: true }).click()

    await openSession(page, B)
    await expect.poll(() => page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected'), { timeout: 30_000 }).toBe('true')
    await chatUserRow(page, B, TURNS).waitFor({ timeout: 30_000 })
    expect(await chatUserRow(page, A, TURNS).count()).toBe(0)
    await openTrajectorySummary(page)
    await expectSummaryRows(page, TURNS)
    expect((await page.getByRole('button', { name: /Open in Chat/ }).last().textContent()) ?? '').toContain('Turn 1')
    expect(tripwire.pageErrors).toEqual([])
  })

  it('jumps to old turns without leaking the other session into Chat', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-multi-switch-jump'))
    await page.getByRole('button', { name: new RegExp(B.markers.user(50)) }).click()
    await expect.poll(() => page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected'), { timeout: 30_000 }).toBe('true')
    await expect.poll(() => chatUserRow(page, B, 50).count(), { timeout: 60_000 }).toBeGreaterThan(0)
    expect(await chatUserRow(page, A, 50).count()).toBe(0)

    await openSession(page, A)
    await expect.poll(() => page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected'), { timeout: 30_000 }).toBe('true')
    await chatUserRow(page, A, TURNS).waitFor({ timeout: 30_000 })
    expect(await chatUserRow(page, B, 50).count()).toBe(0)
    await openTrajectorySummary(page)
    await expectSummaryRows(page, TURNS)
    await page.getByRole('button', { name: new RegExp(A.markers.user(1)) }).click()
    await expect.poll(() => page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected'), { timeout: 30_000 }).toBe('true')
    await expect.poll(() => chatUserRow(page, A, 1).count(), { timeout: 60_000 }).toBeGreaterThan(0)
    expect(tripwire.pageErrors).toEqual([])
  })

  it('survives rapid A/B switches and a reload', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-multi-switch-rapid'))
    await openSession(page, B)
    await openSession(page, A)
    await openSession(page, B)
    await expect.poll(async () => (
      await chatUserRow(page, B, TURNS).count() + await chatUserRow(page, B, 50).count()
    ), { timeout: 60_000 }).toBeGreaterThan(0)
    expect(await chatUserRow(page, A, TURNS).count()).toBe(0)
    expect(tripwire.pageErrors).toEqual([])

    const warningStart = tripwire.warnings.length
    await page.reload({ waitUntil: 'load' })
    acknowledgeReloadConnectionLoss(tripwire, warningStart)
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openSession(page, B)
    await expect.poll(() => page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected'), { timeout: 30_000 }).toBe('true')
    await expect.poll(async () => (
      await chatUserRow(page, B, TURNS).count() + await chatUserRow(page, B, 50).count()
    ), { timeout: 30_000 }).toBeGreaterThan(0)
    await openTrajectorySummary(page)
    await expectSummaryRows(page, TURNS)
    expect(tripwire.pageErrors).toEqual([])
  })
})
