# boardlab-modules

Out-of-process modules for [boardlab](../boardlab), organized by capability category.

## Directory Layout

- `power/`: Power and reset control providers
  - `power/home-assistant/`: Home Assistant power/fastboot control & slot discovery (`lab.power@1`)
  - `power/custom-slots/`: Custom shell script power/fastboot control (`lab.power@1`)
- `consoles/`: Serial console providers (reserved)
- `flash/`: Flashing and boot providers (reserved)
- `labs/`: Remote lab providers (reserved)

## Module Contract

Each module lives in `<category>/<module-name>/` with a `manifest.json` declaring:
- `id`, `name`, `category`, `version`, `description`
- `entry`: executable command started by `boardd` as an isolated child process
- `contracts`: versioned contracts offered (e.g. `["lab.power@1"]`)
- `ui`: declarative settings fields and actions rendered in the boardlab web UI

Communication uses line-delimited JSON-RPC 2.0 over stdin/stdout.
