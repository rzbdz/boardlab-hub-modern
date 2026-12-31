/** Modern boards page: host groups, three layouts, filters, search and the board sheet; and the artwork card. */
import { useEffect, useId, useRef, useState } from 'react'
import {
  BoardCardActions,
  BoardEmptySlotRow,
  BoardPromptDialog,
  BoardSheet,
  BoardsNoBoards,
  BoardsNoSlots,
  Button,
  EmptyState,
  GroupedList,
  IconModules,
  IconSearch,
  Panel,
  Row,
  Segmented,
  SlotGlyph,
  StatusDot,
  emptySlotHint,
  holderOn,
  matchesBoardFilter,
  useBoardsPage,
  useShell,
  type BoardCardProps,
  type BoardFilter,
  type BoardGroup,
} from 'boardlab/ui'
import { boardArtwork } from './artwork.ts'
import { FILTERS, filterCounts, hostOf, isSearchShortcut, matchesQuery } from './model.ts'

type BoardLayout = 'cards' | 'hosts' | 'list'

const LAYOUT_KEY = 'boardlab.modern.layout'

const LAYOUTS: Array<{ key: BoardLayout, label: string }> = [
  { key: 'cards', label: '卡片' },
  { key: 'hosts', label: '按主机' },
  { key: 'list', label: '列表' },
]

function readLayout(): BoardLayout {
  try {
    const value = localStorage.getItem(LAYOUT_KEY)
    return value === 'hosts' || value === 'list' ? value : 'cards'
  } catch {
    return 'cards'
  }
}

/** One board as a picture card with its state and its one button plus menu. */
export function BoardCard({ board, meta, action, menu, onOpen }: BoardCardProps) {
  return (
    <Row
      className={`modern-board-card ${meta.tone}`}
      data-board={board.name}
      onActivate={() => onOpen()}
    >
      <div className="modern-board-art" aria-hidden="true">
        <img src={boardArtwork(board.product, board.soc)} alt="" loading="lazy" />
      </div>
      <div className="modern-board-head">
        <div className="modern-board-place">{hostOf(board)} · {meta.glyphText}</div>
        <div className="modern-board-name" title={board.name}>{board.name}</div>
        <div className="modern-board-product">{board.product ?? '型号未知'}</div>
      </div>
      <div className="modern-board-status">
        <StatusDot tone={meta.tone} label={meta.stateLabel} title={meta.stateTooltip} />
      </div>
      <div className="modern-board-actions">
        <BoardCardActions board={board} action={action} menu={menu} />
      </div>
    </Row>
  )
}

/** One board as a row of the list layout. */
function BoardListRow({ card, you }: { card: BoardCardProps, you: string }) {
  const { board, meta, action, menu, onOpen } = card
  const holder = board.lease ? holderOn(board, board.lease.holder, you).label : '—'
  return (
    <Row className={`modern-board-row ${meta.tone}`} data-board={board.name} onActivate={() => onOpen()}>
      <SlotGlyph label={meta.glyphText} tone={meta.tone} />
      <span className="modern-row-main">
        <strong title={board.name}>{board.name}</strong>
        <small title={meta.secondaryLine}>{hostOf(board)} · {meta.secondaryLine}</small>
      </span>
      <span className="modern-row-state">{meta.stateLabel}</span>
      <span className="modern-row-holder" title={holder}>{holder}</span>
      <span className="modern-row-actions">
        <BoardCardActions board={board} action={action} menu={menu} />
      </span>
    </Row>
  )
}

interface CardGroup {
  key: string
  label: string
  hint: string | null
  cards: BoardCardProps[]
}

function groupCards(cards: BoardCardProps[], groups: BoardGroup[]): CardGroup[] {
  const byBoard = new Map(cards.map(card => [card.board.name, card]))
  return groups
    .map(group => ({
      ...group,
      cards: group.boards.flatMap(board => {
        const card = byBoard.get(board.name)
        return card ? [card] : []
      }),
    }))
    .filter(group => group.cards.length > 0)
}

/** One host's heading and the grid of its cards; the 按主机 layout marks the host and frames the group. */
function HostGroup({ group, headingId, marked }: { group: CardGroup, headingId: string, marked: boolean }) {
  return (
    <section className="modern-group" aria-labelledby={headingId}>
      <h2 className="modern-group-heading" id={headingId}>
        {marked ? <span className="modern-host-mark" aria-hidden="true"><IconModules size={14} /></span> : null}
        <span>{group.label}</span>
        {group.hint ? <span className="modern-group-hint">{group.hint}</span> : null}
        <span className="modern-group-count">{group.cards.length}</span>
      </h2>
      <div className="modern-card-grid">
        {group.cards.map(card => <BoardCard key={card.board.name} {...card} />)}
      </div>
    </section>
  )
}

export function BoardsPage() {
  const page = useBoardsPage()
  const { you } = useShell()
  const groupIdBase = useId()
  const searchRef = useRef<HTMLInputElement>(null)
  const [filter, setFilter] = useState<BoardFilter>('all')
  const [layout, setLayout] = useState<BoardLayout>(readLayout)
  const [query, setQuery] = useState('')

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !searchRef.current) return
      if (!isSearchShortcut(event, document.querySelector('[aria-modal="true"]') !== null)) return
      event.preventDefault()
      searchRef.current.focus()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const cards = page.boards.map(page.card)
  const counts = filterCounts(cards, matchesBoardFilter)
  const shownCards = cards.filter(card => matchesBoardFilter(card.meta, filter) && matchesQuery(card.board, query))
  const filteredGroups = groupCards(shownCards, page.groups)

  const setLayoutAndStore = (next: BoardLayout) => {
    setLayout(next)
    try { localStorage.setItem(LAYOUT_KEY, next) } catch {}
  }

  const header = (
    <div className="modern-page-head">
      <div className="modern-page-title">
        <h1>板子</h1>
        <span>{page.summary}</span>
      </div>
      {page.proposals > 0 && (
        <Button variant="plain" onClick={page.openScan}>{page.proposals} 条扫描建议待确认</Button>
      )}
    </div>
  )

  if (page.empty) {
    return (
      <div className="modern-boards-page">
        {header}
        <BoardsNoSlots onOpenModules={page.openModules} />
      </div>
    )
  }

  const noMatches = query.trim() !== '' || filter !== 'all'
  const emptyDescription = noMatches
    ? '没有符合筛选条件的板子。'
    : page.view === 'local' ? '还没有发现本地板子。' : '这个实验室里还没有板子。'

  return (
    <div className="modern-boards-page">
      {header}

      <div className="modern-board-toolbar">
        {page.tabs.length > 1 && (
          <Segmented
            label="槽位视图"
            options={page.tabs.map(tab => ({ key: tab.key, label: tab.label, count: tab.count }))}
            value={page.view}
            onChange={page.setView}
          />
        )}
        <div className="modern-segment" role="group" aria-label="板子筛选">
          {FILTERS.map(({ key, label }) => (
            <button
              key={key}
              type="button"
              className={filter === key ? 'is-active' : ''}
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {label}<span>{counts[key]}</span>
            </button>
          ))}
        </div>
        <div className="modern-segment" role="group" aria-label="排列">
          {LAYOUTS.map(({ key, label }) => (
            <button
              key={key}
              type="button"
              className={layout === key ? 'is-active' : ''}
              aria-pressed={layout === key}
              onClick={() => setLayoutAndStore(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="modern-search">
          <IconSearch size={15} />
          <input
            ref={searchRef}
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder="板子、主机、持有人、目的"
            aria-label="搜索板子"
          />
          <kbd aria-hidden="true">/</kbd>
        </label>
      </div>

      {page.view !== 'empty' ? (
        shownCards.length > 0 ? (
          layout === 'list' ? (
            <div className="modern-board-list">
              {shownCards.map(card => <BoardListRow key={card.board.name} card={card} you={you} />)}
            </div>
          ) : (
            <div className={`modern-groups${layout === 'hosts' ? ' modern-host-lanes' : ''}`}>
              {filteredGroups.map((group, index) => (
                <HostGroup key={group.key} group={group} headingId={`${groupIdBase}-${index}`} marked={layout === 'hosts'} />
              ))}
            </div>
          )
        ) : (
          <Panel>
            <EmptyState
              description={emptyDescription}
              action={noMatches ? undefined : (
                <Button variant="primary" onClick={page.view === 'local' ? page.openScan : page.openModules}>
                  {page.view === 'local' ? '去扫描' : '去模块'}
                </Button>
              )}
            />
          </Panel>
        )
      ) : (
        <Panel>
          <GroupedList>
            {page.emptySlots.map(slot => (
              <BoardEmptySlotRow key={slot.slot} slot={slot} hint={emptySlotHint(slot)} onOpenScan={page.openScan} />
            ))}
          </GroupedList>
        </Panel>
      )}

      {page.sheet && (
        <BoardSheet
          board={page.sheet.board}
          tab={page.sheet.tab}
          onTabChange={page.setSheetTab}
          onClose={page.closeSheet}
          onPrompt={page.openPrompt}
        />
      )}
      {page.prompt && <BoardPromptDialog prompt={page.prompt} onClose={page.closePrompt} />}
    </div>
  )
}
