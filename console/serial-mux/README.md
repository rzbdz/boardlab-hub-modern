# Serial-Mux 控制台 (`console-serial-mux`)

BoardLab 官方默认的**控制台分类（`category: "console"`）**模块，提供基于 [serial-mux](https://github.com/TroyMitchell911/serial-mux) 的串口后端驱动与网页串口工作台。

## 功能特性

- **系统优先复用**：自动探测 `PATH` 中已安装的 `serial-mux`，如果用户已经安装过，直接复用并共享默认的 `~/.serial-mux` 运行目录，用户原有的 `smtty` 与网页控制台零冲突、完全互通。
- **用户态自动安装**：如果系统未安装 `serial-mux`，模块会在自身数据目录（`~/.local/state/troy-boards/module-data/console-serial-mux/serial-mux/.venv`）内创建独立 Python venv 安装，无需 `sudo`，不污染系统 Python，并在不覆盖已有文件的前提下安全软链 `serial-mux` 与 `smtty` 到 `~/.local/bin/`。
- **单活互斥**：`console` 分类同一时间仅允许启用 1 个控制台模块；启用其他第三方控制台模块时会自动停用当前控制台。
- **全场景统一工作台**：同时支持本机串口、实验室 BMC 串口以及 `remote-peer` 远端板子串口，带多芯片切换、清屏与锁控输入。

## 设置项（可选设置）

| 参数 | 说明 | 默认值 |
| --- | --- | --- |
| `serialMuxBin` | 手动指定 `serial-mux` 可执行文件路径 | 留空（系统优先 → 模块托管兜底） |
| `serialMuxHome` | `SERIAL_MUX_HOME` 运行目录 | `~/.serial-mux` |
| `repoUrl` | 自动安装时拉取的仓库地址 | `https://github.com/TroyMitchell911/serial-mux.git` |
| `autoInstall` | 未检测到 `serial-mux` 时自动在后台安装 | `true` |

## 第三方控制台模块开发指南

任何开发者都可以开发自己的控制台模块（例如基于 `xterm.js` 的真终端，或绑定 `ser2net` / `pyserial` 等自定义串口后端）：

1. 在 `manifest.json` 中声明 `"category": "console"` 与 `ui.consoleView`：
   ```json
   {
     "id": "console-my-terminal",
     "name": "我的自定义终端",
     "category": "console",
     "version": "0.1.0",
     "entry": "node src/index.mjs",
     "contracts": ["lab.console@1"],
     "capabilities": ["console-backend"],
     "ui": {
       "title": "终端设置",
       "consoleView": {
         "label": "控制台",
         "entry": "ui/index.html"
       }
     }
   }
   ```
2. **前端接入**：页面以同源 `<iframe>` 挂载，URL 传入 `?board=<名称>&theme=<light|dark>`；发送 `window.parent.postMessage({ type: 'boardlab:console-ready' }, origin)` 后会持续收到 `boardlab:console-context`（含 `board`、`dies`、`canSend`、`user`、`theme`）。
   - 实时串口流：`GET /api/console?board=<名称>&die=<die>`（附带 `&raw=1` 可保留原始 ANSI 控制符，适合 `xterm.js`）。
   - 发送输入：`POST /api/send`（支持 `newline: true` 按行发送或 `newline: false` 逐键发送）。
3. **可选自定义串口后端**：若声明 `"capabilities": ["console-backend"]`，模块通过 JSON-RPC 通知 `$/ipcReady { ipcSocket }` 暴露本地 Unix Socket，实现 `/console/events`、`/console/online`、`/console/start`、`/console/stop`、`/console/stop-all`、`/console/gate`、`/console/stream`、`/console/send` 即可完全接管本机串口生命周期。
