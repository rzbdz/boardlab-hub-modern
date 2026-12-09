/** BoardSheet Console Tab: direct-typing smtty-style interactive serial terminal. */
import { attachConsoleConnection, InteractiveTerminal } from './terminal.js'

const params = new URLSearchParams(window.location.search)

const state = {
  boardName: params.get('board') || '',
  dies: [],
  selectedDie: undefined,
  canSend: false,
  user: localStorage.getItem('boards.user') || '',
  status: 'connecting',
  streamKey: '',
  disconnect: null,
}

const dotEl = document.getElementById('status-dot')
const statusTextEl = document.getElementById('status-text')
const dieGroupEl = document.getElementById('die-group')
const permEl = document.getElementById('perm-badge')
const clearBtn = document.getElementById('clear-btn')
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

const terminal = new InteractiveTerminal(termEl, {
  onReadOnlyType: () => {
    notifyHost('boardlab:toast', { text: '当前为只读状态，请先拿到该板子的锁后再直接输入', error: false })
  },
})

function onlineDies() {
  return state.dies.filter(d => d.online)
}

function activeDie() {
  const list = onlineDies()
  if (!list.length) return undefined
  return list.some(d => d.die === state.selectedDie) ? state.selectedDie : list[0].die
}

function renderHeader() {
  const list = onlineDies()
  const currentDie = activeDie()

  const labelMap = {
    connecting: '连接中…',
    live: '实时串口',
    closed: '串口已关闭',
    retry: '连接中断，重试中…',
  }
  statusTextEl.textContent = !list.length ? '没有在线串口' : (labelMap[state.status] || '连接中…')
  dotEl.className = `con-dot ${!list.length ? '' : state.status === 'live' ? 'live' : state.status === 'retry' ? 'retry' : ''}`.trim()

  if (list.length > 1) {
    dieGroupEl.hidden = false
    dieGroupEl.innerHTML = ''
    for (const d of list) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `con-die-btn ${currentDie === d.die ? 'active' : ''}`.trim()
      btn.textContent = d.die
      btn.addEventListener('click', () => {
        state.selectedDie = d.die
        renderHeader()
        ensureStream()
      })
      dieGroupEl.appendChild(btn)
    }
  } else {
    dieGroupEl.hidden = true
    dieGroupEl.innerHTML = ''
  }

  const writable = state.canSend && list.length > 0
  terminal.setCanSend(writable)
  permEl.hidden = writable || !list.length
}

function closeStream() {
  if (state.disconnect) {
    state.disconnect()
    state.disconnect = null
  }
  state.streamKey = ''
}

function ensureStream() {
  const list = onlineDies()
  if (!state.boardName || !list.length) {
    closeStream()
    state.status = 'closed'
    renderHeader()
    return
  }
  const die = activeDie()
  const key = `${state.boardName}\0${die ?? ''}`
  if (key === state.streamKey && state.disconnect) return

  closeStream()
  state.streamKey = key
  state.disconnect = attachConsoleConnection({
    terminal,
    boardName: state.boardName,
    die,
    getUser: () => state.user || localStorage.getItem('boards.user') || '',
    onStatus: next => {
      state.status = next
      renderHeader()
      if (next === 'live' && state.canSend) terminal.focus()
    },
    onError: msg => notifyHost('boardlab:toast', { text: msg, error: true }),
  })
}

clearBtn.addEventListener('click', () => {
  terminal.clear()
  if (state.canSend) terminal.focus()
})

window.addEventListener('message', event => {
  if (event.origin !== window.location.origin) return
  const data = event.data
  if (!data || typeof data !== 'object') return
  if (data.type === 'boardlab:theme' && typeof data.theme === 'string') {
    applyTheme(data.theme)
  } else if (data.type === 'boardlab:console-context') {
    if (data.board?.name) state.boardName = data.board.name
    if (Array.isArray(data.dies)) state.dies = data.dies
    state.canSend = Boolean(data.canSend)
    if (typeof data.user === 'string') state.user = data.user
    if (typeof data.theme === 'string') applyTheme(data.theme)
    renderHeader()
    ensureStream()
  }
})

window.addEventListener('beforeunload', () => {
  closeStream()
  terminal.destroy()
})

renderHeader()
notifyHost('boardlab:console-ready')
