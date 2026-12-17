// Browser coverage for a long stored Session: Chat opens by default, while the
// Summary list inside Trajectory renders the full turn outline without a
// transcript and lets old rows load the corresponding Chat history on demand.
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import {
  acknowledgeReloadConnectionLoss, launchWebScaffold, seedSession, watchConsole, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const TURNS = 150
const FIXTURE = await createChatScrollFixture({
  markerPrefix: 'SUMMARY_LONG',
  title: 'SUMMARY_LONG long session',
  turns: TURNS,
})
const SEED_ID = 'summary-long-history-web-e2e'

async function openSeededSession(page: Page): Promise<void> {
  const searchButton = page.getByRole('button', { name: 'Search sessions' })
  if (await searchButton.getAttribute('aria-expanded') !== 'true') await searchButton.click()
  await page.getByRole('textbox', { name: 'Search session names', exact: true }).fill(FIXTURE.markers.user(1))
  const results = page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem')
  const deadline = Date.now() + 60_000
  while (await results.count() !== 1) {
    if (Date.now() > deadline) throw new Error('seeded session never appeared in the sidebar search results')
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

describe('web e2e: summary inside trajectory for long history', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    await seedSession(scaffold, FIXTURE.log, SEED_ID)
    browser = await chromium.launch()
    page = await newEnglishPage(browser, 900)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openSeededSession(page)
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('shows all 150 turns newest-first on the Trajectory Summary without rendering Chat', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-summary-long-default'))
    expect(await page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected')).toBe('true')
    expect(await page.getByRole('tab', { name: 'Summary', exact: true }).count()).toBe(0)
    await openTrajectorySummary(page)
    const rows = page.getByRole('button', { name: /Open in Chat/ })
    await expect.poll(() => rows.count(), { timeout: 30_000 }).toBe(TURNS)
    const texts = await rows.allTextContents()
    expect(texts[0]).toContain(`Turn ${TURNS}`)
    expect(texts.at(-1)).toContain('Turn 1')
    expect(await page.locator('[data-chat-flow-kind="user"]').count()).toBe(0)
    expect(tripwire.pageErrors).toEqual([])
  })

  it('jumps from the oldest Summary row to Chat and back across old turns', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-summary-long-chat'))
    const chatTab = page.getByRole('tab', { name: 'Chat', exact: true })
    const started = Date.now()
    await page.getByRole('button', { name: new RegExp(FIXTURE.markers.user(1)) }).click()
    await expect.poll(() => chatTab.getAttribute('aria-selected'), { timeout: 30_000 }).toBe('true')
    await expect.poll(() => chatUserRow(page, 1).count(), { timeout: 60_000 }).toBeGreaterThan(0)
    const oldestJumpMs = Date.now() - started
    console.info(`SUMMARY_LONG_JUMP ${JSON.stringify({ turn: 1, oldestJumpMs })}`)

    await openTrajectorySummary(page)
    await expect.poll(() => page.getByRole('button', { name: /Open in Chat/ }).count(), { timeout: 30_000 }).toBe(TURNS)
    const resumed = Date.now()
    await page.getByRole('button', { name: new RegExp(FIXTURE.markers.user(50)) }).click()
    await expect.poll(() => chatTab.getAttribute('aria-selected'), { timeout: 30_000 }).toBe('true')
    await expect.poll(() => chatUserRow(page, 50).count(), { timeout: 60_000 }).toBeGreaterThan(0)
    console.info(`SUMMARY_LONG_JUMP ${JSON.stringify({ turn: 50, jumpMs: Date.now() - resumed })}`)
    expect(tripwire.pageErrors).toEqual([])
  })

  it('reopens the long Summary inside Trajectory after reload while Chat remains the stored view', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-summary-long-reload'))
    const warningStart = tripwire.warnings.length
    await page.reload({ waitUntil: 'load' })
    acknowledgeReloadConnectionLoss(tripwire, warningStart)
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openSeededSession(page)
    await expect.poll(
      () => page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected'),
      { timeout: 30_000 },
    ).toBe('true')
    await expect.poll(() => chatUserRow(page, TURNS).count(), { timeout: 60_000 }).toBeGreaterThan(0)

    await openTrajectorySummary(page)
    const rows = page.getByRole('button', { name: /Open in Chat/ })
    await expect.poll(() => rows.count(), { timeout: 30_000 }).toBe(TURNS)
    const texts = await rows.allTextContents()
    expect(texts[0]).toContain(`Turn ${TURNS}`)
    expect(texts.at(-1)).toContain('Turn 1')
    expect(tripwire.pageErrors).toEqual([])
  })
})
