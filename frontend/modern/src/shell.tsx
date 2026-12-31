/** Modern shell: the sections in a bar along the top with a notice drawer, instead of a sidebar. */
import { useRef, useState } from 'react'
import {
  IconButton,
  IconX,
  ShellStatus,
  TopBarStatus,
  TopBarThemeSwitch,
  TopBarUserMenu,
  useEscape,
  useReturnFocus,
  type NavItem,
  type ShellProps,
  type TopBarStatusProps,
  type TopBarThemeSwitchProps,
  type TopBarUserMenuProps,
} from 'boardlab/ui'
import { noticesOf, type Notice } from './model.ts'

function IconBell({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15z" />
      <path d="M10 20a2 2 0 0 0 4 0" />
    </svg>
  )
}

function IconHand({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 12V5.5a1.5 1.5 0 0 1 3 0V11m0-1V4.5a1.5 1.5 0 0 1 3 0V11m0-1V5.5a1.5 1.5 0 0 1 3 0v6m0-2a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1.5a6 6 0 0 1-5-2.7L5 14.5a1.5 1.5 0 0 1 2.4-1.8L8 14" />
    </svg>
  )
}

function NavLink({ item, onNavigate }: { item: NavItem, onNavigate: (id: NavItem['id']) => void }) {
  return (
    <button
      type="button"
      className={`modern-nav-item${item.active ? ' active' : ''}`}
      aria-current={item.active ? 'page' : undefined}
      onClick={() => onNavigate(item.id)}
    >
      {item.icon}
      <span className="modern-nav-label">{item.label}</span>
      {item.badge ? <span className="modern-nav-count">{item.badge}</span> : null}
    </button>
  )
}

function NoticeDrawer({ notices, onClose, onRead }: { notices: Notice[], onClose: () => void, onRead: (notice: Notice) => void }) {
  const panelRef = useRef<HTMLElement>(null)
  useEscape(onClose)
  useReturnFocus(panelRef)
  return (
    <div className="modern-notice-layer" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <aside ref={panelRef} tabIndex={-1} className="modern-notice-drawer" role="dialog" aria-label="通知" aria-modal="true">
        <header className="modern-notice-head">
          <div><h2>通知</h2><p>需要你关注的工作台事件</p></div>
          <IconButton label="关闭" onClick={onClose}><IconX size={17} /></IconButton>
        </header>
        <div className="modern-notice-list">
          {notices.map(notice => (
            <button key={notice.id} type="button" className={`modern-notice-item ${notice.tone}`} onClick={() => onRead(notice)}>
              <span className="modern-notice-icon">{notice.tone === 'attention' ? <IconHand size={16} /> : <IconBell size={16} />}</span>
              <span><strong>{notice.title}</strong><small>{notice.body}</small></span>
            </button>
          ))}
          {!notices.length && <p className="modern-notice-empty">没有通知。</p>}
        </div>
      </aside>
    </div>
  )
}

export function Shell(props: ShellProps) {
  const { nav, onNavigate, connected, loaded, user, layout, children } = props
  const [noticeOpen, setNoticeOpen] = useState(false)
  const notices = noticesOf(props)
  const statusProps: TopBarStatusProps = { connected }
  const themeProps: TopBarThemeSwitchProps = { resolvedTheme: props.resolvedTheme, onThemePref: props.onThemePref }
  const userProps: TopBarUserMenuProps = {
    you: user,
    themePref: props.themePref,
    onThemePref: props.onThemePref,
    onOpenIdentity: props.onOpenIdentity,
  }

  return (
    <div className="modern-shell">
      <header className="modern-topbar">
        <button type="button" className="modern-brand" onClick={() => onNavigate('boards')} aria-label="BoardLab 首页">
          <span className="modern-brand-mark" aria-hidden="true">B</span>
          <span>BOARD LAB</span>
        </button>

        <nav className="modern-nav" aria-label="主导航">
          {nav.map(item => <NavLink key={item.id} item={item} onNavigate={onNavigate} />)}
        </nav>

        <div className="modern-topbar-utils">
          <button
            type="button"
            className="modern-bell"
            aria-label="通知"
            aria-expanded={noticeOpen}
            onClick={() => setNoticeOpen(open => !open)}
          >
            <IconBell size={17} />
            {notices.length > 0 ? <b>{notices.length}</b> : null}
          </button>
          <div className="modern-topbar-parts">
            <span className="modern-topbar-status"><TopBarStatus {...statusProps} /></span>
            <span className="modern-topbar-sep" aria-hidden="true" />
            <TopBarThemeSwitch {...themeProps} />
            <span className="modern-topbar-sep" aria-hidden="true" />
            <TopBarUserMenu {...userProps} />
          </div>
        </div>
      </header>

      {!connected && loaded ? <p className="modern-conn-banner">与 boardd 的连接中断，正在重试…</p> : null}

      <main className={`modern-main${layout === 'full' ? ' modern-main-full' : ''}`}>
        {loaded ? children : <ShellStatus loadError={props.loadError} retrying={props.retrying} onRetry={props.onRetry} />}
      </main>

      {noticeOpen ? (
        <NoticeDrawer
          notices={notices}
          onClose={() => setNoticeOpen(false)}
          onRead={notice => {
            setNoticeOpen(false)
            if (notice.section) onNavigate(notice.section)
          }}
        />
      ) : null}
    </div>
  )
}
