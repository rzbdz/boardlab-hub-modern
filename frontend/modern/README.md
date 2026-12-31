# Modern

An optional BoardLab workbench frontend built on BoardLab's version 2 frontend interface. It overrides only what makes it Modern:

- `Shell`: navigation along the top, a notice drawer and the top bar controls, without the sidebar.
- `BoardCard`: a card with board artwork, host and state.
- `BoardsPage`: filters, search and three layouts (cards, hosts, list) laid out from `useBoardsPage()` and `matchesBoardFilter()`.
- `BoardSheet`: the board details with a side column on 概览 and 连接, laid out from `useBoardSheet()` and `BoardConsolePane`; a console or the log takes the full width of the sheet.

The history, scan, modules and settings pages, dialogs, menus and consoles stay BoardLab's own. The style sheet sets BoardLab's tokens and styles this module's own classes.

Install and enable the module, then open BoardLab with `?frontend=modern-workbench` or select Modern under 设置 → 工作台外观. It needs BoardLab with the version 2 frontend interface (`docs/frontend.md`), where `manifest.json` declares `ui.frontend.version: 2`, boardd lists it at `GET /api/frontends`, and the files under `ui/` are served from `/api/modules/<id>/ui/`.

## Build

Run `pnpm install --frozen-lockfile && pnpm run build` from this directory with Node.js 24. `ui/` holds the committed build output and assets. To typecheck, `pnpm run typecheck` uses the BoardLab `boardlab/ui` types pinned in `package.json`.

## License

Modern is part of boardlab-hub and is licensed under the GNU General Public License v3.0; see [LICENSE](LICENSE).
