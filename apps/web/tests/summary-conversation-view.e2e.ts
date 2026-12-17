// Browser coverage for the shipped Summary-first opening: a Session without a
// stored View selection lists its turns from the Host turnOutline projection,
// and selecting a row opens Chat at that turn.
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import {
  acknowledgeReloadConnectionLoss, launchWebScaffold, seedSession, watchConsole, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const FIXTURE = await createChatScrollFixture({
  markerPrefix: 'SUMMARY_VIEW',
  title: 'SUMMARY_VIEW short session',
  turns: 5,
})
const SEED_ID = 'summary-conversation-view-web-e2e'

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

describe('web e2e: summary-first conversation view', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({ defaultView: 'summary' })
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

  it('opens on the Summary tab with newest-first turn rows and no transcript', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-summary-default'))
    const summary = page.getByRole('tab', { name: 'Summary', exact: true })
    await summary.waitFor({ timeout: 30_000 })
    expect(await summary.getAttribute('aria-selected')).toBe('true')
    expect(await page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected')).toBe('false')
    await page.getByText(FIXTURE.markers.user(FIXTURE.turns), { exact: false }).waitFor({ timeout: 15_000 })
    await page.getByText(FIXTURE.markers.assistant(FIXTURE.turns), { exact: false }).waitFor({ timeout: 15_000 })
    expect(await page.locator('[data-chat-flow-kind="user"]').count()).toBe(0)
    const rows = page.getByRole('button', { name: /Open in Chat/ })
    await rows.first().waitFor({ timeout: 15_000 })
    const texts = await rows.allTextContents()
    expect(texts).toHaveLength(FIXTURE.turns)
    expect(texts[0]).toContain(`Turn ${FIXTURE.turns}`)
    expect(texts.at(-1)).toContain('Turn 1')
    expect(tripwire.pageErrors).toEqual([])
  })

  it('opens Chat at the chosen turn and keeps that selection after reload', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-summary-open-turn'))
    await page.getByRole('button', { name: new RegExp(FIXTURE.markers.user(1)) }).click()
    const chatTab = page.getByRole('tab', { name: 'Chat', exact: true })
    await expect.poll(() => chatTab.getAttribute('aria-selected'), { timeout: 15_000 }).toBe('true')
    const userRows = page.locator('[data-chat-flow-kind="user"]')
    await userRows.filter({ hasText: FIXTURE.markers.user(1) }).waitFor({ timeout: 30_000 })
    expect(await userRows.count()).toBe(FIXTURE.turns)

    const warningStart = tripwire.warnings.length
    await page.reload({ waitUntil: 'load' })
    acknowledgeReloadConnectionLoss(tripwire, warningStart)
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openSeededSession(page)
    await expect.poll(() => page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected'), { timeout: 30_000 }).toBe('true')
    await page.locator('[data-chat-flow-kind="user"]').filter({ hasText: FIXTURE.markers.user(1) }).waitFor({ timeout: 30_000 })
    expect(tripwire.pageErrors).toEqual([])
  })
})
