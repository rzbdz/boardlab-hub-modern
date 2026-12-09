/**
 * Interactive VT100/ANSI serial terminal emulator for BoardLab console modules.
 * Mirrors `smtty` UX: no separate input box — focus the terminal and type directly;
 * keystrokes are sent immediately with `newline: false` and echoed by the remote device.
 */

const ANSI_COLORS = [
  '#1e232b', '#e06c75', '#98c379', '#e5c07b',
  '#61afef', '#c678dd', '#56b6c2', '#dcdfe4',
  '#5c6370', '#ff7b86', '#b5e890', '#ffd68a',
  '#7cc4ff', '#df96f5', '#76dde8', '#ffffff',
]

const MAX_LINES = 2500
const TIMESTAMP_PREFIX_RE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]\s?/
const SGR_RE = /\x1b\[[0-9;]*m/g

/**
 * Sanitize a serial-mux history line the same way `smtty` does:
 * strip leading `[YYYY-MM-DD HH:MM:SS] ` timestamp, keep printable text + `\t` + SGR colors,
 * and drop `\r`, control bytes, and non-SGR escape/DCS/OSC sequences (e.g. `+q6E616D65`).
 */
export function sanitizeHistoryLine(rawLine) {
  const line = String(rawLine ?? '').replace(TIMESTAMP_PREFIX_RE, '')
  let out = ''
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    const code = line.charCodeAt(i)
    if (ch === '\x1b') {
      i += 1
      if (i >= line.length) break
      const intro = line[i]
      if (intro === '[') {
        let end = i + 1
        while (end < line.length) {
          const c = line.charCodeAt(end)
          if (c >= 0x40 && c <= 0x7e) break
          end += 1
        }
        if (end >= line.length) break
        if (line[end] === 'm') out += line.slice(i - 1, end + 1)
        i = end + 1
        continue
      }
      if (intro === ']' || intro === 'P' || intro === 'X' || intro === '^' || intro === '_') {
        i += 1
        while (i < line.length) {
          if (line.charCodeAt(i) === 0x07) { i += 1; break }
          if (line[i] === '\x1b' && i + 1 < line.length && line[i + 1] === '\\') { i += 2; break }
          i += 1
        }
        continue
      }
      while (i < line.length) {
        const c = line.charCodeAt(i)
        if (c < 0x20 || c > 0x2f) break
        i += 1
      }
      if (i < line.length) {
        const c = line.charCodeAt(i)
        if (c >= 0x30 && c <= 0x7e) i += 1
      }
      continue
    }
    if (ch === '\r' || code === 0x7f) { i += 1; continue }
    if (code < 0x20 && ch !== '\t') { i += 1; continue }
    out += ch
    i += 1
  }
  return out
}

/** Sanitize and deduplicate a batch of history lines (matching `smtty`'s 5-line dedup window). */
export function prepareHistoryLines(rawLines) {
  const cleaned = []
  const seenWindow = []
  for (const raw of rawLines) {
    const text = sanitizeHistoryLine(raw)
    const plain = text.replace(SGR_RE, '').trim()
    if (!plain || seenWindow.includes(plain)) continue
    seenWindow.push(plain)
    if (seenWindow.length > 5) seenWindow.shift()
    cleaned.push(text)
  }
  return cleaned
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function keyEventToBytes(e) {
  if (e.isComposing) return null

  const ctrl = e.ctrlKey && !e.metaKey && !e.altKey
  if (ctrl) {
    const k = e.key.toLowerCase()
    if (k === 'c') {
      const sel = window.getSelection()?.toString() || ''
      if (sel.length > 0 || e.shiftKey) return null // allow copy
      return '\x03'
    }
    if (k === 'v') return null // allow paste event
    if (k.length === 1 && k >= 'a' && k <= 'z') {
      return String.fromCharCode(k.charCodeAt(0) - 96)
    }
    if (e.key === '[') return '\x1b'
    if (e.key === '\\') return '\x1c'
    if (e.key === ']') return '\x1d'
    return null
  }

  if (e.metaKey || e.altKey) return null

  switch (e.key) {
    case 'Enter': return '\r'
    case 'Backspace': return '\x7f'
    case 'Tab': return '\t'
    case 'Escape': return '\x1b'
    case 'ArrowUp': return '\x1b[A'
    case 'ArrowDown': return '\x1b[B'
    case 'ArrowRight': return '\x1b[C'
    case 'ArrowLeft': return '\x1b[D'
    case 'Home': return '\x1b[H'
    case 'End': return '\x1b[F'
    case 'Delete': return '\x1b[3~'
    case 'PageUp': return '\x1b[5~'
    case 'PageDown': return '\x1b[6~'
    default:
      if (e.key.length === 1) return e.key
      return null
  }
}

export class InteractiveTerminal {
  constructor(el, { onSend, onReadOnlyType } = {}) {
    this.el = el
    this.onSend = onSend || (() => {})
    this.onReadOnlyType = onReadOnlyType || (() => {})
    this.canSend = false
    this.focused = false
    this.lastReadOnlyNotice = 0
    this.rafId = 0

    this.resetBuffer()
    this.el.tabIndex = 0
    this.el.setAttribute('role', 'textbox')
    this.el.setAttribute('aria-multiline', 'true')

    this._onFocus = () => { this.focused = true; this.el.classList.add('is-focused'); this.scheduleRender() }
    this._onBlur = () => { this.focused = false; this.el.classList.remove('is-focused'); this.scheduleRender() }
    this._onMouseUp = () => {
      const sel = window.getSelection()?.toString() || ''
      if (!sel) this.el.focus({ preventScroll: true })
    }
    this._onKeyDown = (e) => {
      const bytes = keyEventToBytes(e)
      if (bytes === null) return
      if (!this.canSend) {
        if (bytes === '\r' || bytes.length === 1) {
          const now = Date.now()
          if (now - this.lastReadOnlyNotice > 2500) {
            this.lastReadOnlyNotice = now
            this.onReadOnlyType()
          }
        }
        return
      }
      e.preventDefault()
      this.onSend(bytes)
    }
    this._onPaste = (e) => {
      if (!this.canSend) return
      const text = e.clipboardData?.getData('text') || ''
      if (!text) return
      e.preventDefault()
      this.onSend(text.replace(/\r?\n/g, '\r'))
    }

    this.el.addEventListener('focus', this._onFocus)
    this.el.addEventListener('blur', this._onBlur)
    this.el.addEventListener('mouseup', this._onMouseUp)
    this.el.addEventListener('keydown', this._onKeyDown)
    this.el.addEventListener('paste', this._onPaste)
  }

  destroy() {
    if (this.rafId) cancelAnimationFrame(this.rafId)
    this.el.removeEventListener('focus', this._onFocus)
    this.el.removeEventListener('blur', this._onBlur)
    this.el.removeEventListener('mouseup', this._onMouseUp)
    this.el.removeEventListener('keydown', this._onKeyDown)
    this.el.removeEventListener('paste', this._onPaste)
  }

  setCanSend(next) {
    const val = Boolean(next)
    if (this.canSend === val) return
    this.canSend = val
    this.el.classList.toggle('is-writable', val)
    this.scheduleRender()
  }

  focus() {
    this.el.focus({ preventScroll: true })
  }

  resetBuffer() {
    this.lines = [[]]
    this.row = 0
    this.col = 0
    this.escState = 'normal'
    this.csiBuf = ''
    this.strEsc = false
    this.sgr = { fg: '', bg: '', bold: false, dim: false, underline: false, inverse: false }
  }

  clear() {
    this.resetBuffer()
    this.scheduleRender()
  }

  currentStyle() {
    const { fg, bg, bold, dim, underline, inverse } = this.sgr
    const parts = []
    if (inverse) {
      parts.push(`color:${bg || 'var(--term-bg)'}`)
      parts.push(`background:${fg || 'var(--term-fg)'}`)
    } else {
      if (fg) parts.push(`color:${fg}`)
      if (bg) parts.push(`background:${bg}`)
    }
    if (bold) parts.push('font-weight:600')
    if (dim) parts.push('opacity:0.65')
    if (underline) parts.push('text-decoration:underline')
    return parts.join(';')
  }

  applySgr(paramsText) {
    const raw = paramsText === '' ? [0] : paramsText.split(';').map(v => (v === '' ? 0 : Number(v)))
    for (let i = 0; i < raw.length; i++) {
      const code = raw[i]
      if (code === 0) {
        this.sgr = { fg: '', bg: '', bold: false, dim: false, underline: false, inverse: false }
      } else if (code === 1) {
        this.sgr.bold = true
      } else if (code === 2) {
        this.sgr.dim = true
      } else if (code === 4) {
        this.sgr.underline = true
      } else if (code === 7) {
        this.sgr.inverse = true
      } else if (code === 22) {
        this.sgr.bold = false
        this.sgr.dim = false
      } else if (code === 24) {
        this.sgr.underline = false
      } else if (code === 27) {
        this.sgr.inverse = false
      } else if (code >= 30 && code <= 37) {
        this.sgr.fg = ANSI_COLORS[code - 30]
      } else if (code === 39) {
        this.sgr.fg = ''
      } else if (code >= 40 && code <= 47) {
        this.sgr.bg = ANSI_COLORS[code - 40]
      } else if (code === 49) {
        this.sgr.bg = ''
      } else if (code >= 90 && code <= 97) {
        this.sgr.fg = ANSI_COLORS[code - 90 + 8]
      } else if (code >= 100 && code <= 107) {
        this.sgr.bg = ANSI_COLORS[code - 100 + 8]
      } else if (code === 38 && raw[i + 1] === 5 && raw[i + 2] !== undefined) {
        const n = raw[i + 2]
        if (n < 16) this.sgr.fg = ANSI_COLORS[n]
        i += 2
      } else if (code === 48 && raw[i + 1] === 5 && raw[i + 2] !== undefined) {
        const n = raw[i + 2]
        if (n < 16) this.sgr.bg = ANSI_COLORS[n]
        i += 2
      }
    }
  }

  handleCsi(cmd, params) {
    const clean = params.replace(/^\?/, '')
    const n = Math.max(1, Number(clean.split(';')[0]) || 1)
    if (cmd === 'm') {
      this.applySgr(clean)
    } else if (cmd === 'K') {
      const mode = Number(clean || 0)
      const line = this.lines[this.row]
      if (mode === 0) line.length = Math.min(line.length, this.col)
      else if (mode === 1) {
        for (let i = 0; i < Math.min(this.col, line.length); i++) line[i] = { ch: ' ', style: '' }
      } else if (mode === 2) {
        line.length = 0
      }
    } else if (cmd === 'J') {
      const mode = Number(clean || 0)
      if (mode === 2 || mode === 3) {
        this.lines = [[]]
        this.row = 0
        this.col = 0
      }
    } else if (cmd === 'H' || cmd === 'f') {
      if (!clean || clean === '1;1') {
        this.row = Math.max(0, this.lines.length - 1)
        this.col = 0
      }
    } else if (cmd === 'C') {
      this.col += n
    } else if (cmd === 'D') {
      this.col = Math.max(0, this.col - n)
    } else if (cmd === 'A') {
      this.row = Math.max(0, this.row - n)
    } else if (cmd === 'B') {
      this.row = Math.min(this.lines.length - 1, this.row + n)
    }
  }

  ensureRow(r) {
    while (this.lines.length <= r) this.lines.push([])
    if (this.lines.length > MAX_LINES) {
      const drop = this.lines.length - MAX_LINES
      this.lines.splice(0, drop)
      this.row = Math.max(0, this.row - drop)
    }
  }

  write(chunk) {
    if (!chunk) return
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]
      const code = chunk.charCodeAt(i)

      if (this.escState === 'esc') {
        if (ch === '[') {
          this.escState = 'csi'
          this.csiBuf = ''
        } else if (ch === ']' || ch === 'P' || ch === 'X' || ch === '^' || ch === '_') {
          this.escState = 'str'
          this.strEsc = false
        } else {
          this.escState = 'normal'
        }
        continue
      }

      if (this.escState === 'str') {
        if (this.strEsc) {
          this.strEsc = false
          if (ch === '\\') this.escState = 'normal'
          continue
        }
        if (code === 7) {
          this.escState = 'normal'
        } else if (code === 0x1b) {
          this.strEsc = true
        }
        continue
      }

      if (this.escState === 'csi') {
        if (code >= 0x40 && code <= 0x7e) {
          this.handleCsi(ch, this.csiBuf)
          this.escState = 'normal'
          this.csiBuf = ''
        } else {
          this.csiBuf += ch
          if (this.csiBuf.length > 64) {
            this.escState = 'normal'
            this.csiBuf = ''
          }
        }
        continue
      }

      if (code === 0x1b) {
        this.escState = 'esc'
        continue
      }
      if (ch === '\r') {
        this.col = 0
        continue
      }
      if (ch === '\n') {
        this.row += 1
        this.col = 0
        this.ensureRow(this.row)
        continue
      }
      if (ch === '\b' || code === 0x7f) {
        this.col = Math.max(0, this.col - 1)
        continue
      }
      if (ch === '\t') {
        const nextStop = Math.floor(this.col / 8 + 1) * 8
        const line = this.lines[this.row]
        while (this.col < nextStop) {
          if (!line[this.col]) line[this.col] = { ch: ' ', style: '' }
          this.col += 1
        }
        continue
      }
      if (code < 0x20) continue

      const line = this.lines[this.row]
      while (line.length < this.col) line.push({ ch: ' ', style: '' })
      line[this.col] = { ch, style: this.currentStyle() }
      this.col += 1
    }

    this.scheduleRender()
  }

  scheduleRender() {
    if (this.rafId) return
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0
      this.render()
    })
  }

  render() {
    const stick = this.el.scrollTop + this.el.clientHeight >= this.el.scrollHeight - 24
    const showCursor = this.canSend
    const htmlLines = new Array(this.lines.length)

    for (let r = 0; r < this.lines.length; r++) {
      const line = this.lines[r]
      const isCursorRow = showCursor && r === this.row
      let out = ''
      let runStyle = null
      let runText = ''

      const flushRun = () => {
        if (!runText) return
        const safe = escapeHtml(runText)
        out += runStyle ? `<span style="${runStyle}">${safe}</span>` : safe
        runText = ''
      }

      const len = isCursorRow ? Math.max(line.length, this.col + 1) : line.length
      for (let c = 0; c < len; c++) {
        const cell = line[c] || { ch: ' ', style: '' }
        if (isCursorRow && c === this.col) {
          flushRun()
          runStyle = null
          const cursorChar = escapeHtml(cell.ch === '' ? ' ' : cell.ch)
          out += `<span class="con-cursor ${this.focused ? 'is-focused' : ''}">${cursorChar}</span>`
          continue
        }
        if (cell.style !== runStyle) {
          flushRun()
          runStyle = cell.style
        }
        runText += cell.ch
      }
      flushRun()
      htmlLines[r] = out
    }

    this.el.innerHTML = htmlLines.join('\n')
    if (stick) this.el.scrollTop = this.el.scrollHeight
  }
}

/** Open a live raw SSE console stream + serialized interactive keystroke sender for (board, die). */
export function attachConsoleConnection({
  terminal,
  boardName,
  die,
  getUser,
  onStatus,
  onError,
}) {
  let source = null
  let sendQueue = Promise.resolve()
  let closed = false

  const sendRaw = (text) => {
    if (closed || !boardName) return
    sendQueue = sendQueue.then(async () => {
      if (closed) return
      const headers = { 'Content-Type': 'application/json' }
      const user = getUser()
      if (user) headers['X-Boards-User'] = user
      const res = await fetch('/api/send', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          board: boardName,
          die,
          text,
          newline: false,
          timeoutMs: 0,
          interactive: true,
        }),
      })
      if (!res.ok) {
        const raw = await res.text()
        let message = raw || `发送失败 (${res.status})`
        try { message = JSON.parse(raw).error ?? message } catch {}
        throw new Error(message)
      }
    }).catch(err => {
      onError?.(err.message || String(err))
    })
  }

  terminal.onSend = sendRaw
  terminal.clear()
  onStatus?.('connecting')

  const q = new URLSearchParams({ board: boardName, raw: '1' })
  if (die) q.set('die', die)
  source = new EventSource(`/api/console?${q.toString()}`)

  source.addEventListener('history', event => {
    try {
      const rawLines = JSON.parse(event.data)
      if (Array.isArray(rawLines) && rawLines.length) {
        const lines = prepareHistoryLines(rawLines)
        if (lines.length) {
          const last = lines[lines.length - 1] || ''
          const endsWithPrompt = /[#>$]\s*$/.test(last.replace(SGR_RE, ''))
          const text = endsWithPrompt
            ? `${lines.slice(0, -1).join('\r\n')}${lines.length > 1 ? '\r\n' : ''}${last}\x1b[0m`
            : `${lines.join('\r\n')}\r\n\x1b[0m`
          terminal.write(text)
        }
      }
    } catch {}
    onStatus?.('live')
  })

  source.addEventListener('output', event => {
    try {
      terminal.write(JSON.parse(event.data))
    } catch {}
  })

  source.addEventListener('closed', () => {
    onStatus?.('closed')
  })

  source.onerror = () => {
    onStatus?.('retry')
  }

  return () => {
    closed = true
    if (source) {
      source.close()
      source = null
    }
  }
}
