/**
 * 「远程互联」Tab 前端逻辑（运行在 BoardLab 同源 /api/modules/remote-peer/ui/ 下）
 * 严格聚焦：
 * 1. 对外分享：生成/编辑/停用/删除 Token，设置用户备注、过期时间、本机物理槽位与权限，实时显示各 Token 在线/断连状态
 * 2. 连接远端：填写 地址:端口 + Token 接入远端节点，手动断开/重连，查看已挂载远端插槽
 */
const PROXY = '/api/modules/remote-peer/proxy'

// Theme sync with parent BoardLab shell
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
function fmtTime(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function toDatetimeLocalValue(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

async function copyText(text, label = '已复制到剪贴板') {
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
  modal: null, // null | { kind: 'token', editing?: obj } | { kind: 'secret', token, address, remark } | { kind: 'peer', editing?: obj }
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

function tokenStatusBadge(tk) {
  switch (tk.status) {
    case 'connected':
      return `<span class="rp-pill rp-pill-ok"><i></i>已连接${tk.activeConnections.length > 1 ? ` (${tk.activeConnections.length})` : ''}</span>`
    case 'disconnected':
      return `<span class="rp-pill rp-pill-warn"><i></i>已断连</span>`
    case 'expired':
      return `<span class="rp-pill rp-pill-err"><i></i>已过期</span>`
    case 'disabled':
      return `<span class="rp-pill rp-pill-idle"><i></i>已停用</span>`
    default:
      return `<span class="rp-pill rp-pill-idle"><i></i>未连接</span>`
  }
}

function peerStatusBadge(peer) {
  switch (peer.status) {
    case 'connected':
      return `<span class="rp-pill rp-pill-ok"><i></i>已连接</span>`
    case 'connecting':
      return `<span class="rp-pill rp-pill-accent"><i></i>连接中…</span>`
    case 'disconnected':
      return `<span class="rp-pill rp-pill-warn"><i></i>已断开</span>`
    default:
      return `<span class="rp-pill rp-pill-err"><i></i>连接异常</span>`
  }
}

function permTags(p) {
  if (!p) return ''
  const items = [
    p.consoleRead && '串口只读',
    p.control && '控制/拿锁',
    p.ramBoot && 'RAM 启动',
    p.flash && 'Fastboot 刷写',
    p.steal && '允许抢锁',
  ].filter(Boolean)
  return items.map(label => `<span class="tag">${esc(label)}</span>`).join('')
}

function renderTokenCard(tk, localSlots) {
  const slotMap = new Map(localSlots.map(s => [s.slot, s]))
  const scopeTags = tk.shareAll
    ? `<span class="slot-tag">全部本机槽位</span>`
    : [
        ...(tk.slots ?? []).map(s => {
          const info = slotMap.get(s)
          return `<span class="slot-tag">槽位 ${s}${info?.board ? ` · ${esc(info.board)}` : ''}</span>`
        }),
        ...(tk.boards ?? []).map(b => `<span class="slot-tag">${esc(b)}</span>`),
      ].join('')

  let connDetail = ''
  if (tk.status === 'connected' && tk.activeConnections.length) {
    connDetail = `<div class="rp-conn-box">
      ${tk.activeConnections.map(c => `<span><strong>${esc(c.nodeName || c.nodeId)}</strong> (${esc(c.remoteAddress)}) · 连接于 ${fmtTime(c.connectedAt)}</span>`).join('')}
    </div>`
  } else if (tk.status === 'disconnected') {
    const who = tk.lastPeerInfo?.nodeName ? `上次节点：${esc(tk.lastPeerInfo.nodeName)}` : ''
    connDetail = `<div class="rp-conn-box">
      <span>对端已断连（关闭模块或手动断开）</span>
      ${who ? `<span>${who}</span>` : ''}
      ${tk.lastDisconnectedAt ? `<span>断连时间：${fmtTime(tk.lastDisconnectedAt)}</span>` : ''}
    </div>`
  }

  return `
    <article class="rp-card ${tk.status === 'disabled' || tk.status === 'expired' ? 'is-muted' : ''}" data-token-id="${esc(tk.id)}">
      <div class="rp-card-head">
        <div class="rp-card-title">
          ${tokenStatusBadge(tk)}
          <strong>${esc(tk.remark)}</strong>
          <code class="muted">${esc(tk.tokenPrefix)}…</code>
        </div>
        <div class="actions">
          <button type="button" data-action="edit-token" data-id="${esc(tk.id)}">编辑权限</button>
          <button type="button" data-action="rotate-token" data-id="${esc(tk.id)}">重置 Token</button>
          <button type="button" data-action="toggle-token" data-id="${esc(tk.id)}" data-enabled="${tk.enabled ? '1' : '0'}">${tk.enabled ? '停用' : '启用'}</button>
          <button type="button" class="danger" data-action="delete-token" data-id="${esc(tk.id)}">删除</button>
        </div>
      </div>

      <div class="rp-card-meta">
        <span>有效期：<strong>${tk.expiresAt ? fmtTime(tk.expiresAt) : '永久不过期'}</strong></span>
        <span>创建于 ${fmtTime(tk.createdAt)}</span>
        ${tk.lastConnectedAt ? `<span>最近接入 ${fmtTime(tk.lastConnectedAt)}</span>` : ''}
      </div>

      <div class="rp-tags">
        <span class="label-inline">分享槽位</span>
        ${scopeTags || '<span class="muted">未选择</span>'}
      </div>

      <div class="rp-tags">
        <span class="label-inline">授予权限</span>
        ${permTags(tk.permissions)}
      </div>

      ${connDetail}
    </article>
  `
}

function renderPeerCard(peer) {
  const boardTags = peer.boards.length
    ? peer.boards.map(b => `<span class="slot-tag remote-tag">${b.remoteSlot !== null ? `槽位 ${b.remoteSlot} · ` : ''}${esc(b.name)}${b.busy ? ' (使用中)' : ''}</span>`).join('')
    : '<span class="muted">暂无已挂载远端插槽</span>'

  return `
    <article class="rp-card ${!peer.enabled ? 'is-muted' : ''}" data-peer-id="${esc(peer.id)}">
      <div class="rp-card-head">
        <div class="rp-card-title">
          ${peerStatusBadge(peer)}
          <strong>${esc(peer.remark || peer.alias)}</strong>
          <code class="muted">别名 ${esc(peer.alias)}</code>
          <code class="rp-addr-code">${esc(peer.address)}</code>
        </div>
        <div class="actions">
          <button type="button" class="${peer.enabled ? '' : 'primary'}" data-action="toggle-peer" data-id="${esc(peer.id)}" data-enabled="${peer.enabled ? '1' : '0'}">
            ${peer.enabled ? '断开连接' : '重新连接'}
          </button>
          <button type="button" data-action="test-peer" data-id="${esc(peer.id)}">测试连接</button>
          <button type="button" data-action="edit-peer" data-id="${esc(peer.id)}">编辑</button>
          <button type="button" class="danger" data-action="delete-peer" data-id="${esc(peer.id)}">删除</button>
        </div>
      </div>

      <div class="rp-card-meta">
        ${peer.remoteNodeName ? `<span>对端节点：<strong>${esc(peer.remoteNodeName)}</strong></span>` : ''}
        ${peer.remoteRemark ? `<span>授权身份：<strong>${esc(peer.remoteRemark)}</strong></span>` : ''}
        <span>Token 有效期：${peer.remoteExpiresAt ? fmtTime(peer.remoteExpiresAt) : '永久不过期'}</span>
        ${peer.lastSyncAt ? `<span>上次同步 ${fmtTime(peer.lastSyncAt)}</span>` : ''}
      </div>

      ${peer.permissions ? `<div class="rp-tags"><span class="label-inline">已获权限</span>${permTags(peer.permissions)}</div>` : ''}

      <div class="rp-tags">
        <span class="label-inline">远端插槽 (${peer.boards.length})</span>
        ${boardTags}
      </div>

      ${peer.lastError && peer.enabled ? `<div class="rp-err-box">${esc(peer.lastError)}</div>` : ''}
    </article>
  `
}

function renderModal() {
  if (!state.modal) return ''
  const ov = state.overview

  if (state.modal.kind === 'secret') {
    const { token, address, remark } = state.modal
    return `
      <div class="overlay" data-close-overlay="1">
        <div class="dialog dialog-md" role="dialog" aria-modal="true">
          <header class="dialog-head">
            <div>
              <h2>Token 已生成 · ${esc(remark)}</h2>
              <p class="dialog-sub">请立即复制并发送给对应用户，明文 Token 仅显示这一次。</p>
            </div>
            <button type="button" class="icon-btn" data-close-modal="1" aria-label="关闭">✕</button>
          </header>
          <div class="dialog-body">
            <div class="rp-secret-box">
              <div>
                <div class="rp-section-label">连接地址（地址:端口）</div>
                <div class="rp-secret-row">
                  <code>${esc(address)}</code>
                  <button type="button" data-copy="${esc(address)}">复制地址</button>
                </div>
              </div>
              <div>
                <div class="rp-section-label">访问 Token</div>
                <div class="rp-secret-row">
                  <code>${esc(token)}</code>
                  <button type="button" class="primary" data-copy="${esc(token)}">复制 Token</button>
                </div>
              </div>
            </div>
          </div>
          <div class="dialog-actions">
            <button type="button" class="primary" data-close-modal="1">我已保存</button>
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
        <div class="dialog dialog-md" role="dialog" aria-modal="true">
          <header class="dialog-head">
            <div>
              <h2>${editing ? `编辑分享权限 · ${esc(editing.remark)}` : '生成分享 Token'}</h2>
              <p class="dialog-sub">每个 Token 对应一个独立用户与权限集合；仅可分享本机物理槽位，远端插槽不可二次分享。</p>
            </div>
            <button type="button" class="icon-btn" data-close-modal="1" aria-label="关闭">✕</button>
          </header>
          <div class="dialog-body">
            <form id="token-form" class="form" style="gap: 14px;">
              <label class="rp-form-field">
                <span>用户备注（用于区分不同用户）</span>
                <input name="remark" required maxlength="80" value="${esc(editing?.remark ?? '')}" placeholder="例如：张三 - 驱动组 / CI 回归机" />
              </label>

              <div class="rp-form-field">
                <span>Token 过期时间</span>
                <select name="expPreset" id="exp-preset">
                  <option value="never" ${expPreset === 'never' ? 'selected' : ''}>永久不过期</option>
                  <option value="86400">1 天后过期</option>
                  <option value="604800">7 天后过期</option>
                  <option value="2592000">30 天后过期</option>
                  <option value="7776000">90 天后过期</option>
                  <option value="custom" ${expPreset === 'custom' ? 'selected' : ''}>自定义截止时间</option>
                </select>
                <input
                  type="datetime-local"
                  name="expCustom"
                  id="exp-custom"
                  value="${esc(toDatetimeLocalValue(editing?.expiresAt))}"
                  style="display: ${expPreset === 'custom' ? 'block' : 'none'}; margin-top: 6px;"
                />
              </div>

              <div class="rp-form-field">
                <span>选择要分享的本机槽位</span>
                <label class="rp-inline-check" style="margin-bottom: 6px;">
                  <input type="checkbox" name="shareAll" id="share-all" ${shareAll ? 'checked' : ''} />
                  <span>分享全部本机物理槽位与板子</span>
                </label>
                <div id="slot-picker" style="display: ${shareAll ? 'none' : 'flex'}; flex-direction: column; gap: 8px;">
                  ${localSlots.length ? `
                    <div class="rp-slot-grid">
                      ${localSlots.map(s => {
                        const checked = selectedSlots.has(s.slot)
                        return `
                          <label class="rp-check-card ${checked ? 'checked' : ''}">
                            <input type="checkbox" name="slot" value="${s.slot}" ${checked ? 'checked' : ''} />
                            <div>
                              <strong>槽位 ${s.slot}</strong>
                              <div class="muted">${esc(s.board || '空槽位')}${s.product ? ` · ${esc(s.product)}` : ''}</div>
                            </div>
                          </label>
                        `
                      }).join('')}
                    </div>
                  ` : '<p class="muted" style="font-size: 12.5px;">本机暂无物理控制槽位。</p>'}
                  ${unslottedBoards.length ? `
                    <div class="rp-section-label" style="margin-top: 4px;">无槽位本机板子</div>
                    <div class="rp-slot-grid">
                      ${unslottedBoards.map(b => {
                        const checked = selectedBoards.has(b.name)
                        return `
                          <label class="rp-check-card ${checked ? 'checked' : ''}">
                            <input type="checkbox" name="board" value="${esc(b.name)}" ${checked ? 'checked' : ''} />
                            <div>
                              <strong>${esc(b.name)}</strong>
                              <div class="muted">${esc(b.product || '手动登记板子')}</div>
                            </div>
                          </label>
                        `
                      }).join('')}
                    </div>
                  ` : ''}
                </div>
              </div>

              <div class="rp-form-field">
                <span>操作权限</span>
                <div class="rp-perm-grid">
                  <label class="rp-inline-check"><input type="checkbox" name="perm_consoleRead" ${perms.consoleRead ? 'checked' : ''} /><span>串口只读</span></label>
                  <label class="rp-inline-check"><input type="checkbox" name="perm_control" ${perms.control ? 'checked' : ''} /><span>控制与拿锁 / 排队</span></label>
                  <label class="rp-inline-check"><input type="checkbox" name="perm_ramBoot" ${perms.ramBoot ? 'checked' : ''} /><span>RAM 启动 (stage / boot)</span></label>
                  <label class="rp-inline-check"><input type="checkbox" name="perm_flash" ${perms.flash ? 'checked' : ''} /><span>Fastboot 分区刷写</span></label>
                  <label class="rp-inline-check"><input type="checkbox" name="perm_steal" ${perms.steal ? 'checked' : ''} /><span>允许抢锁</span></label>
                </div>
              </div>
            </form>
          </div>
          <div class="dialog-actions">
            <button type="button" data-close-modal="1">取消</button>
            <button type="button" class="primary" id="save-token-btn">${editing ? '保存修改' : '生成 Token'}</button>
          </div>
        </div>
      </div>
    `
  }

  if (state.modal.kind === 'peer') {
    const editing = state.modal.editing ?? null
    return `
      <div class="overlay" data-close-overlay="1">
        <div class="dialog dialog-md" role="dialog" aria-modal="true">
          <header class="dialog-head">
            <div>
              <h2>${editing ? `编辑远端节点 · ${esc(editing.alias)}` : '连接远端 BoardLab 节点'}</h2>
              <p class="dialog-sub">输入对方分享的「地址:端口」和 Token 即可互联，连接成功后远端板子会自动出现在「板子 → 远端插槽」中。</p>
            </div>
            <button type="button" class="icon-btn" data-close-modal="1" aria-label="关闭">✕</button>
          </header>
          <div class="dialog-body">
            <form id="peer-form" class="form" style="gap: 12px;">
              <label class="rp-form-field">
                <span>远端地址（地址:端口）</span>
                <input name="address" required value="${esc(editing?.address ?? '')}" placeholder="例如：192.168.1.10:35679 或 https://lab.example.com:35679" />
              </label>
              <label class="rp-form-field">
                <span>访问 Token</span>
                <input name="token" type="password" ${editing ? '' : 'required'} autocomplete="off" placeholder="${editing ? '留空保持原有 Token 不变' : '粘贴对方生成的 blp_... Token'}" />
              </label>
              <label class="rp-form-field">
                <span>本地别名（可选，用于区分远端板名前缀）</span>
                <input name="alias" value="${esc(editing?.alias ?? '')}" placeholder="例如：lab-a（留空自动根据对端节点名生成）" />
              </label>
              <label class="rp-form-field">
                <span>备注（可选）</span>
                <input name="remark" value="${esc(editing?.remark ?? '')}" placeholder="例如：上海机房 A 机柜" />
              </label>
              <label class="rp-inline-check">
                <input type="checkbox" name="insecureTls" ${editing?.insecureTls ? 'checked' : ''} />
                <span>跳过 TLS 证书校验（自签名 HTTPS 证书时勾选）</span>
              </label>
              <div id="peer-test-result" class="muted" style="font-size: 12.5px;"></div>
            </form>
          </div>
          <div class="dialog-actions">
            <button type="button" id="test-peer-form-btn">测试连接</button>
            <button type="button" data-close-modal="1">取消</button>
            <button type="button" class="primary" id="save-peer-btn">${editing ? '保存并重连' : '连接节点'}</button>
          </div>
        </div>
      </div>
    `
  }

  return ''
}

function render() {
  if (state.loading && !state.overview) {
    root.innerHTML = `<p class="muted">正在加载远程互联状态…</p>`
    return
  }
  if (state.error && !state.overview) {
    root.innerHTML = `<div class="rp-err-box">加载失败：${esc(state.error)}</div>`
    return
  }
  const ov = state.overview
  const self = ov.self
  const tokens = ov.tokens ?? []
  const peers = ov.peers ?? []
  const connectedTokens = tokens.filter(t => t.status === 'connected').length
  const connectedPeers = peers.filter(p => p.status === 'connected').length

  root.innerHTML = `
    <div class="rp-status-strip">
      <div class="rp-status-main">
        <span class="rp-pill ${self.listening ? 'rp-pill-ok' : 'rp-pill-err'}"><i></i>${self.listening ? '共享服务运行中' : '共享服务异常'}</span>
        <span>本机节点 <strong>${esc(self.nodeName)}</strong></span>
        <span class="label-inline">对外地址</span>
        <code class="rp-addr-code">${esc(self.advertiseAddress)}</code>
        <button type="button" data-copy="${esc(self.advertiseAddress)}">复制地址</button>
      </div>
      <span class="rp-hint">监听端口、绑定地址与 HTTPS 证书请前往「模块 → 远程互联 → 设置」调整</span>
    </div>

    ${self.listenError ? `<div class="rp-err-box">对等服务监听失败：${esc(self.listenError)}</div>` : ''}

    <div class="rp-bar">
      <div class="seg-tabs" role="tablist">
        <button type="button" role="tab" aria-selected="${state.view === 'share'}" class="${state.view === 'share' ? 'active' : ''}" data-switch-view="share">
          对外分享 Token <span class="num">${connectedTokens}/${tokens.length}</span>
        </button>
        <button type="button" role="tab" aria-selected="${state.view === 'peers'}" class="${state.view === 'peers' ? 'active' : ''}" data-switch-view="peers">
          连接的远端节点 <span class="num">${connectedPeers}/${peers.length}</span>
        </button>
      </div>
      <div class="actions">
        ${state.view === 'share'
          ? `<button type="button" class="primary" id="open-new-token">生成 Token</button>`
          : `<button type="button" class="primary" id="open-new-peer">添加远端节点</button>`}
        <button type="button" id="refresh-btn">刷新</button>
      </div>
    </div>

    ${state.view === 'share' ? `
      <div class="rp-list">
        ${tokens.length
          ? tokens.map(tk => renderTokenCard(tk, ov.localSlots ?? [])).join('')
          : `<div class="blank">
              <p><strong>还没有对外分享的 Token</strong></p>
              <p class="muted">点击「生成 Token」为不同用户分配不同槽位和权限（例如给用户 A 分享槽位 0、1，给用户 B 分享槽位 1、2）。</p>
              <button type="button" class="primary" id="open-new-token-empty">生成第一个 Token</button>
            </div>`}
      </div>
    ` : `
      <div class="rp-list">
        ${peers.length
          ? peers.map(peer => renderPeerCard(peer)).join('')
          : `<div class="blank">
              <p><strong>还没有连接远端 BoardLab 节点</strong></p>
              <p class="muted">填入对方的「地址:端口」和 Token 即可接入；连接后远端板子会自动显示在「板子 → 远端插槽」中。</p>
              <button type="button" class="primary" id="open-new-peer-empty">添加远端节点</button>
            </div>`}
      </div>
    `}

    ${renderModal()}
  `

  bindEvents()
}

function bindEvents() {
  root.querySelectorAll('[data-switch-view]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.view = btn.dataset.switchView
      render()
    })
  })

  root.querySelectorAll('[data-copy]').forEach(btn => {
    btn.addEventListener('click', () => void copyText(btn.dataset.copy))
  })

  root.getElementById?.('refresh-btn')
  document.getElementById('refresh-btn')?.addEventListener('click', () => void refresh())
  document.getElementById('open-new-token')?.addEventListener('click', () => { state.modal = { kind: 'token' }; render() })
  document.getElementById('open-new-token-empty')?.addEventListener('click', () => { state.modal = { kind: 'token' }; render() })
  document.getElementById('open-new-peer')?.addEventListener('click', () => { state.modal = { kind: 'peer' }; render() })
  document.getElementById('open-new-peer-empty')?.addEventListener('click', () => { state.modal = { kind: 'peer' }; render() })

  root.querySelectorAll('[data-close-modal]').forEach(el => {
    el.addEventListener('click', () => { state.modal = null; render() })
  })
  root.querySelectorAll('[data-close-overlay]').forEach(el => {
    el.addEventListener('mousedown', ev => { if (ev.target === el) { state.modal = null; render() } })
  })

  // Token card actions
  root.querySelectorAll('[data-action="edit-token"]').forEach(btn => {
    btn.addEventListener('click', () => {
      const tk = state.overview.tokens.find(t => t.id === btn.dataset.id)
      if (tk) { state.modal = { kind: 'token', editing: tk }; render() }
    })
  })
  root.querySelectorAll('[data-action="rotate-token"]').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm('重置 Token 后旧令牌会立即失效并断开当前连接，是否继续？')) return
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
        toast(enabled ? '已停用 Token 并断开其连接' : '已启用 Token')
      } catch (err) { toast(err.message, true) }
    })
  })
  root.querySelectorAll('[data-action="delete-token"]').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm('确定删除该分享 Token？该用户持有的锁会被立即释放并断开连接。')) return
      try {
        await api('DELETE', `/ui/tokens/${encodeURIComponent(btn.dataset.id)}`)
        await refresh()
        toast('已删除 Token')
      } catch (err) { toast(err.message, true) }
    })
  })

  // Peer card actions
  root.querySelectorAll('[data-action="toggle-peer"]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const enabled = btn.dataset.enabled === '1'
      try {
        await api('POST', `/ui/peers/${encodeURIComponent(btn.dataset.id)}/toggle`, { enabled: !enabled })
        await refresh()
        notifyParentRefresh()
        toast(enabled ? '已手动断开远端连接' : '正在重新连接远端节点')
      } catch (err) { toast(err.message, true) }
    })
  })
  root.querySelectorAll('[data-action="test-peer"]').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        const res = await api('POST', `/ui/peers/${encodeURIComponent(btn.dataset.id)}/test`, {})
        toast(`连接正常：${res.nodeName}（已分享 ${res.boardCount} 块板）`)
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
      if (!confirm('确定移除该远端节点连接？')) return
      try {
        await api('DELETE', `/ui/peers/${encodeURIComponent(btn.dataset.id)}`)
        await refresh()
        notifyParentRefresh()
        toast('已移除远端节点')
      } catch (err) { toast(err.message, true) }
    })
  })

  // Token modal logic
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
  root.querySelectorAll('.rp-check-card input').forEach(cb => {
    cb.addEventListener('change', () => {
      cb.closest('.rp-check-card')?.classList.toggle('checked', cb.checked)
    })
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
      if (!val) return toast('请选择自定义过期时间', true)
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
        toast('已更新分享权限')
      } else {
        const res = await api('POST', '/ui/tokens', { remark, expiresAt, shareAll, slots, boards, permissions })
        state.modal = { kind: 'secret', token: res.token, address: res.address, remark: res.record.remark }
        await refresh()
        toast('已生成分享 Token')
      }
    } catch (err) {
      toast(err.message, true)
    }
  })

  // Peer modal logic
  document.getElementById('test-peer-form-btn')?.addEventListener('click', async () => {
    const form = document.getElementById('peer-form')
    const out = document.getElementById('peer-test-result')
    if (!form || !out) return
    const fd = new FormData(form)
    out.textContent = '正在测试连接…'
    try {
      const editing = state.modal?.editing
      const token = String(fd.get('token') ?? '').trim()
      let res
      if (editing && !token) {
        res = await api('POST', `/ui/peers/${encodeURIComponent(editing.id)}/test`, {})
      } else {
        res = await api('POST', '/ui/peers/test', {
          address: String(fd.get('address') ?? '').trim(),
          token,
          insecureTls: fd.get('insecureTls') === 'on',
        })
      }
      out.textContent = `连接成功：对端节点 ${res.nodeName}（授权备注：${res.remark}，可访问 ${res.boardCount} 块板）`
    } catch (err) {
      out.textContent = `连接失败：${err.message}`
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
        toast('已更新远端节点配置')
      } else {
        await api('POST', '/ui/peers', payload)
        state.modal = null
        await refresh()
        notifyParentRefresh()
        toast('已连接远端节点，远端插槽已同步至「板子」页面')
      }
    } catch (err) {
      toast(err.message, true)
    }
  })
}

// Live SSE subscription for real-time token connected/disconnected & peer status updates
let sseTimer = null
const es = new EventSource(`${PROXY}/ui/events`)
es.addEventListener('refresh', () => {
  clearTimeout(sseTimer)
  sseTimer = setTimeout(() => {
    if (!state.modal) void refresh()
  }, 120)
})
window.addEventListener('beforeunload', () => es.close())

void refresh()
