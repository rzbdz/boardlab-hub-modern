/**
 * 「远程互联」Tab 前端逻辑（精简版，遵循 BoardLab M3 密度规范）
 */
const PROXY = '/api/modules/remote-peer/proxy'

const params = new URLSearchParams(window.location.search)
if (params.get('theme') === 'dark' || params.get('theme') === 'light') {
  document.documentElement.dataset.theme = params.get('theme')
}
window.addEventListener('message', ev => {
  if (ev.origin !== window.location.origin) return
  if (ev.data?.type === 'boardlab:theme' && (ev.data.theme === 'dark' || ev.data.theme === 'light')) {
    document.documentElement.dataset.theme = ev.data.theme
  }
})

function toast(text, error = false) {
  window.parent?.postMessage({ type: 'boardlab:toast', text, error }, window.location.origin)
}

function notifyParentRefresh() {
  window.parent?.postMessage({ type: 'boardlab:refresh' }, window.location.origin)
}

async function api(method, path, body) {
  const res = await fetch(`${PROXY}${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  if (!res.ok) {
    let msg = text
    try { msg = JSON.parse(text).error ?? text } catch {}
    throw new Error(msg || `请求失败 (${res.status})`)
  }
  return text ? JSON.parse(text) : {}
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const pad = n => String(n).padStart(2, '0')
function shortTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function toDatetimeLocalValue(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

async function copyText(text, label = '已复制') {
  try {
    await navigator.clipboard.writeText(text)
    toast(label)
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    ta.remove()
    toast(label)
  }
}

const state = {
  view: 'share', // 'share' | 'peers'
  overview: null,
  loading: true,
  error: null,
  modal: null,
}

const root = document.getElementById('app')

async function refresh() {
  try {
    state.overview = await api('GET', '/ui/overview')
    state.error = null
  } catch (err) {
    state.error = err.message
  } finally {
    state.loading = false
    render()
  }
}

function tokenStatus(tk) {
  switch (tk.status) {
    case 'connected': {
      const node = tk.activeConnections[0]?.nodeName || ''
      const suffix = tk.activeConnections.length > 1 ? ` (${tk.activeConnections.length})` : node ? ` · ${node}` : ''
      return { tone: 'ok', text: `已连接${suffix}` }
    }
    case 'disconnected':
      return { tone: 'warn', text: '已断连' }
    case 'expired':
      return { tone: 'err', text: '已过期' }
    case 'disabled':
      return { tone: 'idle', text: '已停用' }
    default:
      return { tone: 'idle', text: '未连接' }
  }
}

function peerStatus(peer) {
  switch (peer.status) {
    case 'connected': return { tone: 'ok', text: '已连接' }
    case 'connecting': return { tone: 'accent', text: '连接中' }
    case 'disconnected': return { tone: 'warn', text: '已断开' }
    default: return { tone: 'err', text: '异常' }
  }
}

function slotSummary(tk) {
  if (tk.shareAll) return '全部槽位'
  const parts = []
  if (tk.slots?.length) parts.push(`槽位 ${tk.slots.join('、')}`)
  if (tk.boards?.length) parts.push(tk.boards.join('、'))
  return parts.join('，') || '未分配'
}

function permSummary(p) {
  if (!p) return ''
  const tags = []
  if (!p.control) tags.push('只读')
  if (p.flash) tags.push('刷写')
  if (p.steal) tags.push('抢锁')
  if (!p.ramBoot && p.control) tags.push('禁启动')
  return tags.join(' / ')
}

/** 持有人：人显示名字，智能体显示「<所属人> 的 <客户端>」，再加上来源。 */
function holderLabel(h, { self = false } = {}) {
  if (!h) return ''
  const who = h.kind === 'user'
    ? h.name
    : `${h.owner || '未知用户'} 的 ${h.client}`
  const from = self ? '本机' : h.origin ? `来自 ${h.origin}` : ''
  return from ? `${who}（${from}）` : who
}

function heldSummary(items) {
  return items.map(item => `${item.board} 由 ${item.label} 占用`).join('；')
}

function renderTokenRow(tk) {
  const st = tokenStatus(tk)
  const exp = tk.expiresAt ? `至 ${shortTime(tk.expiresAt)}` : '永久'
  const perms = permSummary(tk.permissions)
  const subParts = [
    slotSummary(tk),
    exp,
    perms,
    tk.status === 'disconnected' && tk.lastDisconnectedAt ? `断连于 ${shortTime(tk.lastDisconnectedAt)}` : '',
  ].filter(Boolean)
  const held = heldSummary((tk.held ?? []).map(item => ({ board: item.board, label: holderLabel(item.holder) })))

  return `
    <div class="rp-row ${tk.status === 'disabled' || tk.status === 'expired' ? 'is-muted' : ''}" data-token-id="${esc(tk.id)}">
      <div class="rp-row-main">
        <div class="rp-row-title">
          <span>${esc(tk.remark)}</span>
          <code>${esc(tk.tokenPrefix)}…</code>
        </div>
        <div class="rp-row-sub">${esc(subParts.join(' · '))}</div>
        ${held ? `<div class="rp-row-sub">${esc(held)}</div>` : ''}
      </div>
      <span class="rp-status ${st.tone}"><i class="rp-dot"></i>${esc(st.text)}</span>
      <div class="rp-row-actions">
        <button type="button" class="plain" data-action="edit-token" data-id="${esc(tk.id)}">编辑</button>
        <button type="button" class="plain" data-action="rotate-token" data-id="${esc(tk.id)}">重置</button>
        <button type="button" class="plain" data-action="toggle-token" data-id="${esc(tk.id)}" data-enabled="${tk.enabled ? '1' : '0'}">${tk.enabled ? '停用' : '启用'}</button>
        <button type="button" class="danger" data-action="delete-token" data-id="${esc(tk.id)}">删除</button>
      </div>
    </div>
  `
}

function renderPeerRow(peer) {
  const st = peerStatus(peer)
  const title = peer.remark || peer.alias
  const hasErr = Boolean(peer.lastError && peer.enabled && peer.status !== 'connected')
  const sub = hasErr
    ? peer.lastError
    : [
        `${peer.boards.length} 个远端插槽`,
        peer.remoteRemark ? `授权：${peer.remoteRemark}` : '',
        peer.remoteExpiresAt ? `至 ${shortTime(peer.remoteExpiresAt)}` : '',
      ].filter(Boolean).join(' · ')
  const held = hasErr ? '' : heldSummary(peer.boards
    .filter(b => b.holder)
    .map(b => ({ board: b.remoteBoard ?? b.name, label: holderLabel(b.holder, { self: b.holder.self }) })))

  return `
    <div class="rp-row ${!peer.enabled ? 'is-muted' : ''}" data-peer-id="${esc(peer.id)}">
      <div class="rp-row-main">
        <div class="rp-row-title">
          <span>${esc(title)}</span>
          <code>${esc(peer.address)}</code>
        </div>
        <div class="rp-row-sub ${hasErr ? 'is-err' : ''}">${esc(sub)}</div>
        ${held ? `<div class="rp-row-sub">${esc(held)}</div>` : ''}
      </div>
      <span class="rp-status ${st.tone}"><i class="rp-dot"></i>${esc(st.text)}</span>
      <div class="rp-row-actions">
        <button type="button" class="${peer.enabled ? 'plain' : 'primary'}" data-action="toggle-peer" data-id="${esc(peer.id)}" data-enabled="${peer.enabled ? '1' : '0'}">${peer.enabled ? '断开' : '连接'}</button>
        <button type="button" class="plain" data-action="edit-peer" data-id="${esc(peer.id)}">编辑</button>
        <button type="button" class="danger" data-action="delete-peer" data-id="${esc(peer.id)}">删除</button>
      </div>
    </div>
  `
}

function renderModal() {
  if (!state.modal) return ''
  const ov = state.overview

  if (state.modal.kind === 'secret') {
    const { token, address, remark } = state.modal
    return `
      <div class="overlay" data-close-overlay="1">
        <div class="dialog" role="dialog" aria-modal="true">
          <header class="dialog-head">
            <h2>${esc(remark)} · Token</h2>
            <button type="button" class="icon-btn" data-close-modal="1" aria-label="关闭">✕</button>
          </header>
          <div class="dialog-body form">
            <div class="rp-field">
              <span>地址</span>
              <div class="rp-secret-row">
                <code>${esc(address)}</code>
                <button type="button" data-copy="${esc(address)}">复制</button>
              </div>
            </div>
            <div class="rp-field">
              <span>Token（仅显示一次）</span>
              <div class="rp-secret-row">
                <code>${esc(token)}</code>
                <button type="button" class="primary" data-copy="${esc(token)}">复制</button>
              </div>
            </div>
          </div>
          <div class="dialog-actions">
            <button type="button" class="primary" data-close-modal="1">完成</button>
          </div>
        </div>
      </div>
    `
  }

  if (state.modal.kind === 'token') {
    const editing = state.modal.editing ?? null
    const localSlots = ov?.localSlots ?? []
    const unslottedBoards = (ov?.localBoards ?? []).filter(b => b.slot === null)
    const selectedSlots = new Set(editing ? editing.slots : [])
    const selectedBoards = new Set(editing ? editing.boards : [])
    const shareAll = editing ? editing.shareAll : false
    const perms = editing?.permissions ?? { consoleRead: true, control: true, ramBoot: true, flash: false, steal: false }
    const expPreset = !editing?.expiresAt ? 'never' : 'custom'

    return `
      <div class="overlay" data-close-overlay="1">
        <div class="dialog" role="dialog" aria-modal="true">
          <header class="dialog-head">
            <h2>${editing ? '编辑分享' : '生成 Token'}</h2>
            <button type="button" class="icon-btn" data-close-modal="1" aria-label="关闭">✕</button>
          </header>
          <div class="dialog-body">
            <form id="token-form" class="form">
              <label class="rp-field">
                <span>用户备注</span>
                <input name="remark" required maxlength="80" value="${esc(editing?.remark ?? '')}" placeholder="例如：张三" />
              </label>

              <div class="rp-field">
                <span>有效期</span>
                <select name="expPreset" id="exp-preset">
                  <option value="never" ${expPreset === 'never' ? 'selected' : ''}>永久不过期</option>
                  <option value="86400">1 天</option>
                  <option value="604800">7 天</option>
                  <option value="2592000">30 天</option>
                  <option value="7776000">90 天</option>
                  <option value="custom" ${expPreset === 'custom' ? 'selected' : ''}>自定义时间</option>
                </select>
                <input
                  type="datetime-local"
                  name="expCustom"
                  id="exp-custom"
                  value="${esc(toDatetimeLocalValue(editing?.expiresAt))}"
                  style="display: ${expPreset === 'custom' ? 'block' : 'none'}; margin-top: 6px;"
                />
              </div>

              <div class="rp-field">
                <span>本机槽位</span>
                <label class="rp-inline-check" style="margin-bottom: 4px;">
                  <input type="checkbox" name="shareAll" id="share-all" ${shareAll ? 'checked' : ''} />
                  <span>全部本机槽位</span>
                </label>
                <div id="slot-picker" class="rp-chips" style="display: ${shareAll ? 'none' : 'flex'};">
                  ${localSlots.map(s => {
                    const checked = selectedSlots.has(s.slot)
                    return `<label class="rp-chip ${checked ? 'checked' : ''}"><input type="checkbox" name="slot" value="${s.slot}" ${checked ? 'checked' : ''} />槽位 ${s.slot}${s.board ? ` · ${esc(s.board)}` : ''}</label>`
                  }).join('')}
                  ${unslottedBoards.map(b => {
                    const checked = selectedBoards.has(b.name)
                    return `<label class="rp-chip ${checked ? 'checked' : ''}"><input type="checkbox" name="board" value="${esc(b.name)}" ${checked ? 'checked' : ''} />${esc(b.name)}</label>`
                  }).join('')}
                  ${!localSlots.length && !unslottedBoards.length ? '<span class="muted">暂无本机槽位</span>' : ''}
                </div>
              </div>

              <div class="rp-field">
                <span>权限</span>
                <div class="rp-chips">
                  <label class="rp-chip ${perms.consoleRead ? 'checked' : ''}"><input type="checkbox" name="perm_consoleRead" ${perms.consoleRead ? 'checked' : ''} />串口</label>
                  <label class="rp-chip ${perms.control ? 'checked' : ''}"><input type="checkbox" name="perm_control" ${perms.control ? 'checked' : ''} />控制</label>
                  <label class="rp-chip ${perms.ramBoot ? 'checked' : ''}"><input type="checkbox" name="perm_ramBoot" ${perms.ramBoot ? 'checked' : ''} />RAM 启动</label>
                  <label class="rp-chip ${perms.flash ? 'checked' : ''}"><input type="checkbox" name="perm_flash" ${perms.flash ? 'checked' : ''} />刷写</label>
                  <label class="rp-chip ${perms.steal ? 'checked' : ''}"><input type="checkbox" name="perm_steal" ${perms.steal ? 'checked' : ''} />抢锁</label>
                </div>
              </div>
            </form>
          </div>
          <div class="dialog-actions">
            <button type="button" data-close-modal="1">取消</button>
            <button type="button" class="primary" id="save-token-btn">${editing ? '保存' : '生成'}</button>
          </div>
        </div>
      </div>
    `
  }

  if (state.modal.kind === 'peer') {
    const editing = state.modal.editing ?? null
    return `
      <div class="overlay" data-close-overlay="1">
        <div class="dialog" role="dialog" aria-modal="true">
          <header class="dialog-head">
            <h2>${editing ? '编辑远端节点' : '连接远端节点'}</h2>
            <button type="button" class="icon-btn" data-close-modal="1" aria-label="关闭">✕</button>
          </header>
          <div class="dialog-body">
            <form id="peer-form" class="form">
              <label class="rp-field">
                <span>地址:端口</span>
                <input name="address" required value="${esc(editing?.address ?? '')}" placeholder="192.168.1.10:35679" />
              </label>
              <label class="rp-field">
                <span>Token</span>
                <input name="token" type="password" ${editing ? '' : 'required'} autocomplete="off" placeholder="${editing ? '留空保持不变' : 'blp_...'}" />
              </label>
              <details class="rp-disclosure" ${editing?.insecureTls ? 'open' : ''}>
                <summary>可选设置</summary>
                <div class="form">
                  <label class="rp-field">
                    <span>本地别名</span>
                    <input name="alias" value="${esc(editing?.alias ?? '')}" placeholder="自动生成" />
                  </label>
                  <label class="rp-field">
                    <span>备注</span>
                    <input name="remark" value="${esc(editing?.remark ?? '')}" placeholder="可选" />
                  </label>
                  <label class="rp-inline-check">
                    <input type="checkbox" name="insecureTls" ${editing?.insecureTls ? 'checked' : ''} />
                    <span>跳过 TLS 校验</span>
                  </label>
                </div>
              </details>
              <div id="peer-test-result" class="muted" style="font-size: 12px;"></div>
            </form>
          </div>
          <div class="dialog-actions">
            <button type="button" class="plain" id="test-peer-form-btn">测试</button>
            <button type="button" data-close-modal="1">取消</button>
            <button type="button" class="primary" id="save-peer-btn">${editing ? '保存' : '连接'}</button>
          </div>
        </div>
      </div>
    `
  }

  return ''
}

function render() {
  if (state.loading && !state.overview) {
    root.innerHTML = `<p class="muted">加载中…</p>`
    return
  }
  if (state.error && !state.overview) {
    root.innerHTML = `<div class="rp-err-banner">${esc(state.error)}</div>`
    return
  }
  const ov = state.overview
  const self = ov.self
  const tokens = ov.tokens ?? []
  const peers = ov.peers ?? []
  const connectedTokens = tokens.filter(t => t.status === 'connected').length
  const connectedPeers = peers.filter(p => p.status === 'connected').length

  root.innerHTML = `
    ${self.listenError ? `<div class="rp-err-banner">监听失败：${esc(self.listenError)}</div>` : ''}

    <div class="rp-toolbar">
      <div class="seg-tabs" role="tablist">
        <button type="button" role="tab" aria-selected="${state.view === 'share'}" class="${state.view === 'share' ? 'active' : ''}" data-switch-view="share">
          对外分享 <span class="num">${connectedTokens}/${tokens.length}</span>
        </button>
        <button type="button" role="tab" aria-selected="${state.view === 'peers'}" class="${state.view === 'peers' ? 'active' : ''}" data-switch-view="peers">
          连接远端 <span class="num">${connectedPeers}/${peers.length}</span>
        </button>
      </div>

      <div class="rp-addr-bar">
        <span class="rp-status ${self.listening ? 'ok' : 'err'}"><i class="rp-dot"></i></span>
        <code class="rp-addr-code">${esc(self.advertiseAddress)}</code>
        <button type="button" class="plain" data-copy="${esc(self.advertiseAddress)}">复制</button>
        ${state.view === 'share'
          ? `<button type="button" class="primary" id="open-new-token">生成 Token</button>`
          : `<button type="button" class="primary" id="open-new-peer">连接节点</button>`}
      </div>
    </div>

    <div class="rp-panel">
      ${state.view === 'share' ? (
        tokens.length
          ? tokens.map(renderTokenRow).join('')
          : `<div class="rp-empty"><p>还没有对外分享的 Token</p></div>`
      ) : (
        peers.length
          ? peers.map(renderPeerRow).join('')
          : `<div class="rp-empty"><p>还没有连接远端节点</p></div>`
      )}
    </div>

    ${renderModal()}
  `

  bindEvents()
}

function bindEvents() {
  root.querySelectorAll('[data-switch-view]').forEach(btn => {
    btn.addEventListener('click', () => { state.view = btn.dataset.switchView; render() })
  })
  root.querySelectorAll('[data-copy]').forEach(btn => {
    btn.addEventListener('click', () => void copyText(btn.dataset.copy))
  })
  document.getElementById('open-new-token')?.addEventListener('click', () => { state.modal = { kind: 'token' }; render() })
  document.getElementById('open-new-peer')?.addEventListener('click', () => { state.modal = { kind: 'peer' }; render() })

  root.querySelectorAll('[data-close-modal]').forEach(el => {
    el.addEventListener('click', () => { state.modal = null; render() })
  })
  root.querySelectorAll('[data-close-overlay]').forEach(el => {
    el.addEventListener('mousedown', ev => { if (ev.target === el) { state.modal = null; render() } })
  })

  root.querySelectorAll('[data-action="edit-token"]').forEach(btn => {
    btn.addEventListener('click', () => {
      const tk = state.overview.tokens.find(t => t.id === btn.dataset.id)
      if (tk) { state.modal = { kind: 'token', editing: tk }; render() }
    })
  })
  root.querySelectorAll('[data-action="rotate-token"]').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm('重置后旧 Token 会立即失效，继续？')) return
      try {
        const res = await api('POST', `/ui/tokens/${encodeURIComponent(btn.dataset.id)}/rotate`, {})
        state.modal = { kind: 'secret', token: res.token, address: res.address, remark: res.record.remark }
        await refresh()
        toast('已重置 Token')
      } catch (err) { toast(err.message, true) }
    })
  })
  root.querySelectorAll('[data-action="toggle-token"]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const enabled = btn.dataset.enabled === '1'
      try {
        await api('POST', `/ui/tokens/${encodeURIComponent(btn.dataset.id)}`, { enabled: !enabled })
        await refresh()
        toast(enabled ? '已停用' : '已启用')
      } catch (err) { toast(err.message, true) }
    })
  })
  root.querySelectorAll('[data-action="delete-token"]').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm('确定删除该 Token？')) return
      try {
        await api('DELETE', `/ui/tokens/${encodeURIComponent(btn.dataset.id)}`)
        await refresh()
        toast('已删除')
      } catch (err) { toast(err.message, true) }
    })
  })

  root.querySelectorAll('[data-action="toggle-peer"]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const enabled = btn.dataset.enabled === '1'
      try {
        await api('POST', `/ui/peers/${encodeURIComponent(btn.dataset.id)}/toggle`, { enabled: !enabled })
        await refresh()
        notifyParentRefresh()
        toast(enabled ? '已断开连接' : '正在连接')
      } catch (err) { toast(err.message, true) }
    })
  })
  root.querySelectorAll('[data-action="edit-peer"]').forEach(btn => {
    btn.addEventListener('click', () => {
      const peer = state.overview.peers.find(p => p.id === btn.dataset.id)
      if (peer) { state.modal = { kind: 'peer', editing: peer }; render() }
    })
  })
  root.querySelectorAll('[data-action="delete-peer"]').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm('确定删除该远端节点？')) return
      try {
        await api('DELETE', `/ui/peers/${encodeURIComponent(btn.dataset.id)}`)
        await refresh()
        notifyParentRefresh()
        toast('已删除')
      } catch (err) { toast(err.message, true) }
    })
  })

  const expPreset = document.getElementById('exp-preset')
  const expCustom = document.getElementById('exp-custom')
  if (expPreset && expCustom) {
    expPreset.addEventListener('change', () => {
      expCustom.style.display = expPreset.value === 'custom' ? 'block' : 'none'
    })
  }
  const shareAllCb = document.getElementById('share-all')
  const slotPicker = document.getElementById('slot-picker')
  if (shareAllCb && slotPicker) {
    shareAllCb.addEventListener('change', () => {
      slotPicker.style.display = shareAllCb.checked ? 'none' : 'flex'
    })
  }
  root.querySelectorAll('.rp-chip input').forEach(cb => {
    cb.addEventListener('change', () => cb.closest('.rp-chip')?.classList.toggle('checked', cb.checked))
  })

  document.getElementById('save-token-btn')?.addEventListener('click', async () => {
    const form = document.getElementById('token-form')
    if (!form) return
    const fd = new FormData(form)
    const remark = String(fd.get('remark') ?? '').trim()
    if (!remark) return toast('请填写用户备注', true)
    const preset = String(fd.get('expPreset') ?? 'never')
    let expiresAt = null
    if (preset === 'custom') {
      const val = String(fd.get('expCustom') ?? '').trim()
      if (!val) return toast('请选择过期时间', true)
      expiresAt = new Date(val).toISOString()
    } else if (preset !== 'never') {
      expiresAt = new Date(Date.now() + Number(preset) * 1000).toISOString()
    }
    const shareAll = fd.get('shareAll') === 'on'
    const slots = fd.getAll('slot').map(Number)
    const boards = fd.getAll('board').map(String)
    const permissions = {
      consoleRead: fd.get('perm_consoleRead') === 'on',
      control: fd.get('perm_control') === 'on',
      ramBoot: fd.get('perm_ramBoot') === 'on',
      flash: fd.get('perm_flash') === 'on',
      steal: fd.get('perm_steal') === 'on',
    }
    try {
      const editing = state.modal?.editing
      if (editing) {
        await api('POST', `/ui/tokens/${encodeURIComponent(editing.id)}`, { remark, expiresAt, shareAll, slots, boards, permissions })
        state.modal = null
        await refresh()
        toast('已保存')
      } else {
        const res = await api('POST', '/ui/tokens', { remark, expiresAt, shareAll, slots, boards, permissions })
        state.modal = { kind: 'secret', token: res.token, address: res.address, remark: res.record.remark }
        await refresh()
        toast('已生成 Token')
      }
    } catch (err) { toast(err.message, true) }
  })

  document.getElementById('test-peer-form-btn')?.addEventListener('click', async () => {
    const form = document.getElementById('peer-form')
    const out = document.getElementById('peer-test-result')
    if (!form || !out) return
    const fd = new FormData(form)
    out.textContent = '测试中…'
    try {
      const editing = state.modal?.editing
      const token = String(fd.get('token') ?? '').trim()
      const res = (editing && !token)
        ? await api('POST', `/ui/peers/${encodeURIComponent(editing.id)}/test`, {})
        : await api('POST', '/ui/peers/test', {
            address: String(fd.get('address') ?? '').trim(),
            token,
            insecureTls: fd.get('insecureTls') === 'on',
          })
      out.textContent = `连接成功：${res.nodeName}（${res.boardCount} 块板）`
    } catch (err) {
      out.textContent = `失败：${err.message}`
    }
  })

  document.getElementById('save-peer-btn')?.addEventListener('click', async () => {
    const form = document.getElementById('peer-form')
    if (!form) return
    const fd = new FormData(form)
    const payload = {
      address: String(fd.get('address') ?? '').trim(),
      token: String(fd.get('token') ?? '').trim(),
      alias: String(fd.get('alias') ?? '').trim(),
      remark: String(fd.get('remark') ?? '').trim(),
      insecureTls: fd.get('insecureTls') === 'on',
    }
    try {
      const editing = state.modal?.editing
      if (editing) {
        if (!payload.token) delete payload.token
        await api('POST', `/ui/peers/${encodeURIComponent(editing.id)}`, payload)
        state.modal = null
        await refresh()
        notifyParentRefresh()
        toast('已保存')
      } else {
        await api('POST', '/ui/peers', payload)
        state.modal = null
        await refresh()
        notifyParentRefresh()
        toast('已连接')
      }
    } catch (err) { toast(err.message, true) }
  })
}

let sseTimer = null
const es = new EventSource(`${PROXY}/ui/events`)
es.addEventListener('refresh', () => {
  clearTimeout(sseTimer)
  sseTimer = setTimeout(() => { if (!state.modal) void refresh() }, 120)
})
window.addEventListener('beforeunload', () => es.close())

void refresh()
