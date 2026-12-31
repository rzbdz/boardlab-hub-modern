/** Modern: a version 2 frontend that overrides the shell, the board card, the boards page and the board sheet. */
import { defineFrontend } from 'boardlab/ui'
import { BoardSheet } from './board-sheet.tsx'
import { BoardCard, BoardsPage } from './boards.tsx'
import { Shell } from './shell.tsx'

export default defineFrontend({
  components: { Shell, BoardCard, BoardsPage, BoardSheet },
})
