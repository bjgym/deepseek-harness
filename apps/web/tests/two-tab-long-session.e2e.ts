// Browser coverage for two independent tabs observing the same long Session:
// one navigates old history and reloads while the other continues to show its
// Chat content, without cross-tab errors or lost transcript data.
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import {
  acknowledgeReloadConnectionLoss, launchWebScaffold, seedSession, watchConsole, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const TURNS = 120
const FIXTURE = await createChatScrollFixture({
  markerPrefix: 'TWO_TAB',
  title: 'TWO_TAB long session',
  turns: TURNS,
})
const SEED_ID = 'two-tab-long-session-web-e2e'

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

function chatUserRow(page: Page, turn: number) {
  return page.locator('[data-chat-flow-kind="user"]').filter({ hasText: FIXTURE.markers.user(turn) })
}

describe('web e2e: two tabs on one long Session', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let first: Page
  let second: Page
  let firstTripwire: ReturnType<typeof watchConsole>
  let secondTripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    await seedSession(scaffold, FIXTURE.log, SEED_ID)
    browser = await chromium.launch()
    first = await newEnglishPage(browser, 900)
    second = await newEnglishPage(browser, 900)
    firstTripwire = watchConsole(first)
    secondTripwire = watchConsole(second)
    await Promise.all([
      first.goto(scaffold.authenticatedUrl, { waitUntil: 'load' }),
      second.goto(scaffold.authenticatedUrl, { waitUntil: 'load' }),
    ])
    await Promise.all([
      first.waitForSelector('[class*="frame"]', { timeout: 30_000 }),
      second.waitForSelector('[class*="frame"]', { timeout: 30_000 }),
    ])
    await Promise.all([openSeededSession(first), openSeededSession(second)])
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('keeps both tabs usable while one navigates old history and reloads', async () => {
    onTestFailed(() => saveFailureShot(first, 'web-e2e-two-tab-first'))
    await Promise.all([
      chatUserRow(first, TURNS).waitFor({ timeout: 30_000 }),
      chatUserRow(second, TURNS).waitFor({ timeout: 30_000 }),
    ])
    await first.getByRole('tab', { name: 'Trajectory', exact: true }).click()
    const summary = first.getByRole('button', { name: 'Summary', exact: true })
    if (await summary.count() > 0) await summary.click()
    const rows = first.getByRole('button', { name: /Open in Chat/ })
    await expect.poll(() => rows.count(), { timeout: 30_000 }).toBe(TURNS)
    await first.getByRole('button', { name: new RegExp(FIXTURE.markers.user(1)) }).click()
    await expect.poll(() => chatUserRow(first, 1).count(), { timeout: 60_000 }).toBeGreaterThan(0)
    await expect.poll(() => chatUserRow(second, TURNS).count(), { timeout: 30_000 }).toBeGreaterThan(0)

    const warningStart = secondTripwire.warnings.length
    await second.reload({ waitUntil: 'load' })
    acknowledgeReloadConnectionLoss(secondTripwire, warningStart)
    await second.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openSeededSession(second)
    await expect.poll(() => chatUserRow(second, TURNS).count(), { timeout: 60_000 }).toBeGreaterThan(0)
    expect(firstTripwire.pageErrors).toEqual([])
    expect(secondTripwire.pageErrors).toEqual([])
  }, 120_000)
})
