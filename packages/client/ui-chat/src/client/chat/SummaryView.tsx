/** Default Chat-owned Conversation overview over the Host turn-outline projection. */

import { useMemo } from 'react'
import { IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SummaryViewSlotProps } from '../contract/slots.ts'
import { mergeTurnRailItems, type TurnRailItem } from './turn-rail-items.ts'
import css from './SummaryView.module.css'

interface SummaryListProps {
  readonly items: readonly TurnRailItem[]
  readonly running: boolean
  readonly openView: SummaryViewSlotProps['openView']
  readonly t: SummaryViewSlotProps['t']
  readonly emptyMessage: string
}

/**
 * Render newest-first turn summaries; every row opens the detailed Chat view at that Turn.
 * @param props - summary rows and the Chat-owned navigation callback.
 * @returns the scrollable summary list.
 */
function SummaryList({ items, running, openView, t, emptyMessage }: SummaryListProps) {
  if (items.length === 0) return <p className={css.empty}>{emptyMessage}</p>
  const newest = items.at(-1)?.turn
  return (
    <ol className={css.list}>
      {[...items].reverse().map((item) => {
        const active = running && item.turn === newest && item.response === ''
        const response = item.response === ''
          ? (active ? t('summary.running') : t('summary.noResponse'))
          : item.response
        const placeholder = item.response === ''
        return (
          <li key={item.turn} className={css.item}>
            <button
              type="button"
              className={css.row}
              onClick={() => { openView('chat', { kind: 'turn', turn: item.turn }) }}
            >
              <span className={css.content}>
                <span className={css.turn}>{t('summary.turn', { turn: item.turn })}</span>
                {item.prompt !== '' && <span className={css.prompt}>{item.prompt}</span>}
                <span className={placeholder ? css.placeholder : css.response}>{response}</span>
              </span>
              <IconChevronRightOutlineRegular className={css.chevron} size={16} aria-hidden="true" />
              <span className={css.srOnly}>{t('summary.open')}</span>
            </button>
          </li>
        )
      })}
    </ol>
  )
}

function OutlineSummary({ useProjection, useSession, openView, t }: SummaryViewSlotProps) {
  const outline = useProjection('turnOutline')
  const running = useSession(s => s.running)
  const items = useMemo(() => mergeTurnRailItems([], outline), [outline])
  return (
    <SummaryList
      items={items}
      running={running}
      openView={openView}
      t={t}
      emptyMessage={t('summary.empty')}
    />
  )
}

function FoldedSummary({ useChat, useSession, openView, t }: SummaryViewSlotProps) {
  const loaded = useChat(s => s.navigation.items())
  const running = useSession(s => s.running)
  const items = useMemo(() => mergeTurnRailItems(loaded, undefined), [loaded])
  return (
    <SummaryList
      items={items}
      running={running}
      openView={openView}
      t={t}
      emptyMessage={t('summary.folded')}
    />
  )
}

/**
 * The default Conversation overview: a newest-first list of Turn summaries
 * from the Host `turnOutline` projection. Selecting a row selects Chat and
 * addresses its Turn, so reasoning and tool details are not rendered on this
 * path. A folded inherited-history window uses the loaded Chat turns instead
 * of the whole-log projection, matching the Chat turn rail's withholding.
 * @param props - composed Conversation View props and Chat locale.
 * @returns the summary view.
 */
export function SummaryView(props: SummaryViewSlotProps) {
  const { useConversation, useSession, t } = props
  const inheritedFolded = useConversation(snapshot => snapshot.inheritedHistoryFolded === true)
  const openState = useSession(s => s.openState)
  const openError = useSession(s => s.openError)
  const stateMessage = openState === 'loading'
    ? t('chat.loadingHistory')
    : openState === 'error' && openError !== null
      ? t('chat.loadError', { message: openError.message, code: openError.code })
      : null
  return (
    <div className={css.frame}>
      <div className={css.root}>
        <div className={css.scroll}>
          <div className={css.column}>
            {stateMessage !== null
              ? <p className={openState === 'error' ? css.error : css.hint}>{stateMessage}</p>
              : openState === 'open'
                ? (inheritedFolded ? <FoldedSummary {...props} /> : <OutlineSummary {...props} />)
                : null}
          </div>
        </div>
      </div>
    </div>
  )
}
