/** What the Modern boards page and shell derive from BoardLab's data, kept free of React so the tests can run it. */
import type { Board, BoardCardProps, BoardFilter, NavItem, ShellProps } from 'boardlab/ui'

export const FILTERS: Array<{ key: BoardFilter, label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'free', label: '空闲' },
  { key: 'mine', label: '我的' },
  { key: 'attention', label: '需要处理' },
]

export function hostOf(board: Board): string {
  return board.remote?.peerLabel ?? '本机工作台'
}

function searchText(board: Board): string {
  return [
    board.name,
    board.product,
    board.notes,
    board.lease?.holder,
    board.lease?.purpose,
    board.remote?.peerLabel,
    board.remote?.remoteBoard,
  ].filter(Boolean).join(' ').toLowerCase()
}

/** Whether a board matches what was typed in the search field; an empty query matches every board. */
export function matchesQuery(board: Board, query: string): boolean {
  const text = query.trim().toLowerCase()
  return !text || searchText(board).includes(text)
}

/** How many of the cards on screen each filter would show; `matches` is BoardLab's `matchesBoardFilter`. */
export function filterCounts(
  cards: Array<Pick<BoardCardProps, 'meta'>>,
  matches: (meta: BoardCardProps['meta'], filter: BoardFilter) => boolean,
): Record<BoardFilter, number> {
  return Object.fromEntries(FILTERS.map(({ key }) => [key, cards.filter(card => matches(card.meta, key)).length])) as Record<BoardFilter, number>
}

/** The `/` key focuses the search unless the person is typing somewhere or a dialog is open. */
export function isSearchShortcut(
  event: { key: string, ctrlKey: boolean, metaKey: boolean, altKey: boolean, target: EventTarget | null },
  dialogOpen: boolean,
): boolean {
  if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || dialogOpen) return false
  const target = event.target as { tagName?: string, isContentEditable?: boolean } | null
  if (target?.isContentEditable) return false
  return !['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName ?? '')
}

export interface Notice {
  id: string
  title: string
  body: string
  section?: NavItem['id']
  tone: 'warning' | 'attention' | 'info'
}

/** Notices Modern can know from the shell's props: an interrupted connection and scan proposals to confirm. */
export function noticesOf(props: Pick<ShellProps, 'connected' | 'loaded' | 'nav'>): Notice[] {
  const items: Notice[] = []
  if (!props.connected && props.loaded) {
    items.push({ id: 'connection', title: '连接已中断', body: '正在重试 boardd 连接。', tone: 'warning' })
  }
  for (const item of props.nav) {
    if (item.id === 'scan' && item.badge) {
      items.push({
        id: 'proposals',
        title: '有待处理的发现结果',
        body: `有 ${item.badge} 项设备变更等待确认。`,
        section: 'scan',
        tone: 'attention',
      })
    }
  }
  return items
}
