import { describe, expect, it } from 'vitest'
import { resolveActiveView } from '../src/client/view-selection.ts'
import type { ViewTab } from '../src/client/contract/views.ts'

describe('resolveActiveView', () => {
  it('resolves the preferred registered View and Chat fallback when it is absent', () => {
    const tabs: readonly ViewTab[] = [
      { id: 'chat', label: 'Chat' },
      { id: 'custom', label: 'Custom' },
    ]

    expect(resolveActiveView(tabs, 'custom')?.id).toBe('custom')
    expect(resolveActiveView(tabs, 'removed')?.id).toBe('chat')
    expect(resolveActiveView(tabs, null)?.id).toBe('chat')
  })

  it('uses Chat for a missing or removed preference even when other Views are registered', () => {
    const tabs: readonly ViewTab[] = [
      { id: 'overview', label: 'Overview' },
      { id: 'chat', label: 'Chat' },
      { id: 'custom', label: 'Custom' },
    ]

    expect(resolveActiveView(tabs, 'custom')?.id).toBe('custom')
    expect(resolveActiveView(tabs, 'removed')?.id).toBe('chat')
    expect(resolveActiveView(tabs, null)?.id).toBe('chat')
    expect(resolveActiveView([{ id: 'chat', label: 'Chat' }], null)?.id).toBe('chat')
  })

  it('does not choose an arbitrary registered View', () => {
    expect(resolveActiveView([{ id: 'custom', label: 'Custom' }], null)).toBeUndefined()
  })

  it('opens the configured default View before the registered fallback order', () => {
    const tabs: readonly ViewTab[] = [
      { id: 'overview', label: 'Overview' },
      { id: 'chat', label: 'Chat', fallback: true },
      { id: 'custom', label: 'Custom' },
    ]

    expect(resolveActiveView(tabs, null)?.id).toBe('chat')
    expect(resolveActiveView(tabs, 'removed')?.id).toBe('chat')
    expect(resolveActiveView(tabs, 'custom')?.id).toBe('custom')
    // A configured default that is not currently registered keeps the shipped fallback.
    expect(resolveActiveView(tabs.map(({ fallback: _fallback, ...tab }) => tab), null)?.id).toBe('chat')
  })
})
