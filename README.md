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

## Building & Publishing the Hub Registry

```sh
node scripts/build-registry.mjs --out dist
```

This packages every module into `dist/packages/<id>-<version>.tgz`, computes SHA-256 checksums, and emits `dist/registry.json`.

- Official GitLab hub repository: `git@gitlab.dc.com:troy/boardlab-hub.git`
- `.gitlab-ci.yml` automatically builds packages and uploads both `.tgz` archives and `registry.json` to the GitLab Generic Package Registry on `main` and tags.

