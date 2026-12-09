/** Left-sidebar Console Workbench: lists all board serial ports on the left, opens direct-typing terminal on the right. */
import { attachConsoleConnection, InteractiveTerminal } from './terminal.js'

const params = new URLSearchParams(window.location.search)

const state = {
  you: '',
  boards: [],
  slots: [],
  selectedKey: '', // `${board}\0${die}`
  status: 'connecting',
  streamKey: '',
  disconnect: null,
  busy: false,
}

const countEl = document.getElementById('serial-count')
const listEl = document.getElementById('serial-list')
const dotEl = document.getElementById('status-dot')
const titleEl = document.getElementById('active-title')
const statusTextEl = document.getElementById('status-text')
const lockBtn = document.getElementById('lock-btn')
const clearBtn = document.getElementById('clear-btn')
const permEl = document.getElementById('perm-badge')
const termEl = document.getElementById('terminal')

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light'
}
applyTheme(params.get('theme') || 'light')

function notifyHost(type, payload = {}) {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage({ type, ...payload }, window.location.origin)
  }
}

function currentUserHeader() {
  return localStorage.getItem('boards.user') || ''
}

async function apiCall(method, path, body) {
  const headers = {}
  const user = currentUserHeader()
  if (user) headers['X-Boards-User'] = user
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) {
    let message = text || `请求失败 (${res.status})`
    try { message = JSON.parse(text).error ?? message } catch {}
    throw new Error(message)
  }
  return text ? JSON.parse(text) : {}
}

const terminal = new InteractiveTerminal(termEl, {
  onReadOnlyType: () => {
    notifyHost('boardlab:toast', { text: '当前为只读状态，请先拿到该板子的锁后再直接输入', error: false })
  },
})

function serialEntries() {
  const out = []
  for (const board of state.boards) {
    const multiDie = (board.chips?.length || 0) > 1
    const remote = board.remote || null
    const canControl = !remote || (remote.connected && remote.permissions?.control)
    const canRead = !remote || (remote.connected && remote.permissions?.consoleRead)
    const mine = Boolean(board.lease && board.lease.holder === state.you)
    const location = remote
      ? `远端 ${remote.peerLabel}${remote.remoteSlot != null ? ` · 槽位 ${remote.remoteSlot}` : ''}`
      : board.lab
        ? `实验室 ${board.lab.id}`
        : (board.slot != null ? `槽位 ${board.slot}` : '本地')

    for (const chip of (board.chips || [])) {
      const key = `${board.name}\0${chip.die}`
      out.push({
        key,
        board,
        chip,
        multiDie,
        online: Boolean(chip.online) && canRead,
        mine,
        canControl,
        canSend: mine && canControl && Boolean(chip.online) && canRead,
        location,
      })
    }
  }
  return out
}

function selectedEntry(entries) {
  if (!entries.length) return null
  const found = entries.find(e => e.key === state.selectedKey)
  if (found) return found
  const firstOnline = entries.find(e => e.online) || entries[0]
  state.selectedKey = firstOnline.key
  return firstOnline
}

function closeStream() {
  if (state.disconnect) {
    state.disconnect()
    state.disconnect = null
  }
  state.streamKey = ''
}

function renderList(entries, current) {
  countEl.textContent = String(entries.length)
  listEl.innerHTML = ''
  if (!entries.length) {
    const div = document.createElement('div')
    div.className = 'wb-item-sub'
    div.style.padding = '16px 12px'
    div.textContent = '暂无可用串口'
    listEl.appendChild(div)
    return
  }

  for (const entry of entries) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `wb-item ${current && current.key === entry.key ? 'active' : ''}`.trim()
    btn.innerHTML = `
      <span class="wb-item-dot ${entry.online ? 'online' : ''}"></span>
      <span class="wb-item-body">
        <span class="wb-item-title">
          <span class="wb-item-name"></span>
          ${entry.multiDie ? `<span class="wb-item-die"></span>` : ''}
        </span>
        <span class="wb-item-sub"></span>
      </span>
      <span class="wb-item-tag ${entry.mine ? 'mine' : ''}"></span>
    `
    btn.querySelector('.wb-item-name').textContent = entry.board.name
    if (entry.multiDie) btn.querySelector('.wb-item-die').textContent = entry.chip.die
    btn.querySelector('.wb-item-sub').textContent = `${entry.location}${entry.chip.alias ? ` · ${entry.chip.alias}` : ''}`
    btn.querySelector('.wb-item-tag').textContent = !entry.online
      ? '离线'
      : entry.mine
        ? '你在用'
        : entry.board.lease
          ? '占用'
          : '空闲'
    btn.addEventListener('click', () => {
      state.selectedKey = entry.key
      renderAll()
    })
    listEl.appendChild(btn)
  }
}

function renderActiveHeader(current) {
  if (!current) {
    titleEl.textContent = ''
    statusTextEl.textContent = '暂无串口'
    dotEl.className = 'con-dot'
    terminal.setCanSend(false)
    permEl.hidden = true
    lockBtn.hidden = true
    closeStream()
    return
  }

  titleEl.textContent = current.multiDie ? `${current.board.name}.${current.chip.die}` : current.board.name
  const labelMap = {
    connecting: '连接中…',
    live: '实时串口',
    closed: '串口已关闭',
    retry: '连接中断，重试中…',
  }
  statusTextEl.textContent = !current.online ? '串口离线' : (labelMap[state.status] || '连接中…')
  dotEl.className = `con-dot ${!current.online ? '' : state.status === 'live' ? 'live' : state.status === 'retry' ? 'retry' : ''}`.trim()

  terminal.setCanSend(current.canSend)
  permEl.hidden = current.canSend || !current.online

  if (current.canControl && (!current.board.lease || current.mine)) {
    lockBtn.hidden = false
    lockBtn.disabled = state.busy
    lockBtn.textContent = current.mine ? '放锁' : '拿锁'
  } else {
    lockBtn.hidden = true
  }
}

function ensureStream(current) {
  if (!current || !current.online) {
    closeStream()
    state.status = 'closed'
    renderActiveHeader(current)
    return
  }
  if (current.key === state.streamKey && state.disconnect) return

  closeStream()
  state.streamKey = current.key
  state.disconnect = attachConsoleConnection({
    terminal,
    boardName: current.board.name,
    die: current.chip.die,
    getUser: currentUserHeader,
    onStatus: next => {
      state.status = next
      renderActiveHeader(selectedEntry(serialEntries()))
      if (next === 'live' && selectedEntry(serialEntries())?.canSend) terminal.focus()
    },
    onError: msg => notifyHost('boardlab:toast', { text: msg, error: true }),
  })
}

function renderAll() {
  const entries = serialEntries()
  const current = selectedEntry(entries)
  renderList(entries, current)
  renderActiveHeader(current)
  ensureStream(current)
}

async function refreshState() {
  try {
    const data = await apiCall('GET', '/api/state')
    state.you = data.you || ''
    state.boards = Array.isArray(data.boards) ? data.boards : []
    state.slots = Array.isArray(data.slots) ? data.slots : []
    renderAll()
  } catch (err) {
    notifyHost('boardlab:toast', { text: err.message || String(err), error: true })
  }
}

lockBtn.addEventListener('click', async () => {
  const current = selectedEntry(serialEntries())
  if (!current || state.busy) return
  state.busy = true
  renderActiveHeader(current)
  try {
    if (current.mine) {
      await apiCall('POST', '/api/unlock', { board: current.board.name })
      notifyHost('boardlab:toast', { text: `已放锁 ${current.board.name}` })
    } else {
      await apiCall('POST', '/api/lock', { board: current.board.name, purpose: '控制台调试' })
      notifyHost('boardlab:toast', { text: `已拿锁 ${current.board.name}，可直接输入` })
    }
    notifyHost('boardlab:refresh')
    await refreshState()
    if (selectedEntry(serialEntries())?.canSend) terminal.focus()
  } catch (err) {
    notifyHost('boardlab:toast', { text: err.message || String(err), error: true })
  } finally {
    state.busy = false
    renderActiveHeader(selectedEntry(serialEntries()))
  }
})

clearBtn.addEventListener('click', () => {
  terminal.clear()
  if (selectedEntry(serialEntries())?.canSend) terminal.focus()
})

window.addEventListener('message', event => {
  if (event.origin !== window.location.origin) return
  const data = event.data
  if (data && data.type === 'boardlab:theme' && typeof data.theme === 'string') {
    applyTheme(data.theme)
  }
})

window.addEventListener('storage', event => {
  if (event.key === 'boards.user') void refreshState()
})

const events = new EventSource('/api/events')
let refreshTimer = 0
const scheduleRefresh = () => {
  clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => void refreshState(), 120)
}
events.addEventListener('changed', scheduleRefresh)
events.addEventListener('lease-granted', scheduleRefresh)
events.addEventListener('lease-stolen', scheduleRefresh)

window.addEventListener('beforeunload', () => {
  clearTimeout(refreshTimer)
  events.close()
  closeStream()
  terminal.destroy()
})

void refreshState()
