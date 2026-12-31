# boardlab-modules

Out-of-process modules for [boardlab](../boardlab), organized by capability category.

## Directory Layout

- `console/`: Pluggable serial console workbenches & backends (mutually exclusive single-active category)
  - `console/serial-mux/`: Official Serial-Mux console workbench & backend (`lab.console@1`, v0.1.0; auto-reuses system `serial-mux` or installs into isolated user-space venv)
- `control/`: Board power, reset, and fastboot control providers
  - `control/home-assistant/`: Home Assistant reset/fastboot control & slot discovery (`lab.power@1`, v0.1.1)
  - `control/custom-slots/`: Custom shell script reset/fastboot control (`lab.power@1`, v0.1.1)
- `tools/`: Workbench tools and board discovery
  - `tools/scan/`: One-click board scan with built-in `minor-board-info` probe firmware and configurable interaction rules (`lab.scan@1`, v0.1.0)
  - `tools/human/`: Human requests module exposing MCP tools that ask a person to perform a physical action and wait for the answer (`module.request-answer@1`, v0.2.0; see `tools/human/README.md`)
- `firmware/`: Default bootloader and RAM-boot firmware packs
  - `firmware/default/`: Default K3 `FSBL.bin` and `u-boot-opensbi.itb` used when booting without explicit bootloaders (`lab.firmware@1`, v0.1.0)
- `remote/`: Peer-to-peer remote board sharing and federation
  - `remote/peer/`: Peer-to-peer remote sharing module (`lab.remote@1`, v0.2.1; see `remote/peer/README.md`)
- `frontend/`: Optional looks for the BoardLab workbench, built on BoardLab's version 2 frontend interface
  - `frontend/modern/`: Modern look with top navigation, board cards with artwork, filters, search, three layouts and a board sheet with a side column (`ui.frontend` version 2, v0.1.1; see `frontend/modern/README.md`)

## Module Contract

Each module directory contains:
- `manifest.json`: Module metadata, contracts, optional `ui.navTabs`, `ui.files`, `ui.fields`, `ui.actions`
- `src/index.mjs` (or configured `entry`): Out-of-process JSON-RPC 2.0 server over stdin/stdout

## Building & Publishing the Hub Registry

```sh
node scripts/build-registry.mjs --out dist
```

This packages every module into `dist/packages/<id>-<version>.tgz`, computes SHA-256 checksums, and emits `dist/registry.json`.

- Official hub repository: https://github.com/troy-mitchell/boardlab-hub (BoardLab's built-in official source reads `dist/registry.json` from its `main` branch)
- BoardLab installs modules from the committed `dist/`, so rebuild and commit it whenever a module changes. GitHub Actions (`.github/workflows/ci.yml`) builds the registry from the module sources on every pull request and push to `main`, and fails if the committed `dist/registry.json` lists other module versions or download addresses than the builder generates, or `dist/packages/` does not match its checksums. It also runs each module's `test.mjs`; run them locally with `node --test $(git ls-files '*/test.mjs')`.

## License

The modules are licensed under the GNU General Public License v3.0; see [LICENSE](LICENSE). The firmware images under `firmware/default/assets/` and `tools/scan/assets/` are built from U-Boot and other projects and remain under those projects' own licenses.
