import type { ViewTab } from './contract/views.ts'
import { DEFAULT_VIEW_ID } from '../conversation-settings.ts'

/** Registered identity of the trajectory View. */
export const TRAJECTORY_VIEW_ID = 'trajectory'

/** Fallback Views in preference order when the configured default is unregistered. */
const FALLBACK_VIEW_IDS = [DEFAULT_VIEW_ID, 'chat'] as const

/**
 * Resolve a preferred registered View, then the tab marked as the configured
 * default View, then Summary, then Chat, never choosing an arbitrary View.
 * @param tabs - currently registered Views.
 * @param selectedId - preferred View identity, when one is stored.
 * @returns the selected View, a default fallback, or undefined when none is registered.
 */
export function resolveActiveView(
  tabs: readonly ViewTab[],
  selectedId: string | null,
): ViewTab | undefined {
  const selected = selectedId === null ? undefined : tabs.find(view => view.id === selectedId)
  if (selected !== undefined) return selected
  const configured = tabs.find(tab => tab.fallback === true)
  if (configured !== undefined) return configured
  for (const id of FALLBACK_VIEW_IDS) {
    const view = tabs.find(tab => tab.id === id)
    if (view !== undefined) return view
  }
  return undefined
}
