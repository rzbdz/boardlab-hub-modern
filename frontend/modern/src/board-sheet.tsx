/** Modern board sheet: the board's facts, queue and lock buttons in a side column beside the console. */
import {
  BoardConnections,
  BoardConsolePane,
  BoardLockActions,
  BoardLogs,
  BoardQueue,
  BoardSheetFrame,
  BoardStatusList,
  useBoardSheet,
  type BoardSheetProps,
} from 'boardlab/ui'
import { boardArtwork } from './artwork.ts'

export function BoardSheet({ board, tab, onTabChange, onClose, onPrompt }: BoardSheetProps) {
  const sheet = useBoardSheet({ board, tab, onTabChange, onPrompt })
  const title = sheet.tab === 'overview' ? '板子工作区' : undefined
  return (
    <BoardSheetFrame
      board={board}
      subtitle={sheet.subtitle}
      menu={sheet.menu}
      tabs={sheet.tabs}
      tab={sheet.tab}
      onTabChange={onTabChange}
      consoleMode={sheet.consoleMode}
      onClose={onClose}
    >
      <div className="modern-sheet">
        <section className="modern-sheet-main" aria-label="板子工作区">
          {sheet.tab === 'overview' && (
            <div className="modern-welcome">
              <div className="modern-welcome-art" aria-hidden="true">
                <img src={boardArtwork(board.product, board.soc)} alt="" />
              </div>
              <h3>{title}</h3>
              <p>从上方切换到串口或日志，查看这块板子的实时工作状态。</p>
            </div>
          )}
          {sheet.console && <BoardConsolePane board={board} console={sheet.console} canSend={sheet.canSend} />}
          {sheet.tab === 'conn' && <BoardConnections board={board} items={sheet.connections} />}
          {sheet.tab === 'logs' && <BoardLogs key={board.name} board={board} />}
        </section>

        <aside className="modern-sheet-side" aria-label="板子信息">
          <div className="modern-sheet-hero">
            <div className={`modern-sheet-art ${sheet.meta.tone}`} aria-hidden="true">
              <img src={boardArtwork(board.product, board.soc)} alt="" />
            </div>
            <div>
              <p className="modern-sheet-eyebrow">{board.product ?? '开发板'} · {board.soc ?? 'SOC 未知'}</p>
              <p className="modern-sheet-location">{sheet.subtitle}</p>
            </div>
          </div>
          <BoardStatusList board={board} items={sheet.status} />
          <BoardQueue board={board} entries={sheet.queue} />
          <BoardLockActions board={board} actions={sheet.actions} />
        </aside>
      </div>
    </BoardSheetFrame>
  )
}
