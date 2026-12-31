/** Modern modules page: pill tabs, the actions on the right and tiles for the installed modules. */
import { useState, type ReactNode } from 'react'
import {
  Button,
  InstalledGrid,
  LocalInstallDialog,
  MarketList,
  ModuleSheet,
  SourceFormDialog,
  SourcePickerDialog,
  SourcesList,
  moduleIcon,
  useModulesPage,
  type ModuleCardProps,
  type ModulesHeaderProps,
  type ModulesPageProps,
  type ModulesTabsProps,
} from 'boardlab/ui'

export function ModulesHeader({ enabledCount, children }: ModulesHeaderProps) {
  return (
    <header className="modern-page-head">
      <div className="modern-page-title">
        <h1>模块</h1>
        {enabledCount !== null && <span>{enabledCount} 个已启用</span>}
      </div>
      <div className="modern-module-actions">{children}</div>
    </header>
  )
}

export function ModulesTabs({ tabs, value, onChange }: ModulesTabsProps) {
  return (
    <div className="modern-segment modern-module-tabs" role="group" aria-label="模块视图">
      {tabs.map(tab => (
        <button
          key={tab.key}
          type="button"
          className={tab.key === value ? 'is-active' : ''}
          aria-pressed={tab.key === value}
          onClick={() => onChange(tab.key)}
        >
          {tab.label}{tab.count !== undefined ? <span>{tab.count}</span> : null}
        </button>
      ))}
    </div>
  )
}

export function ModuleCard({ module: mod, update, localBadge, busy, onOpen, onToggle }: ModuleCardProps) {
  const m = mod.manifest
  const [icon] = useState<ReactNode>(() => moduleIcon(m.category, m))
  return (
    <article
      className={`modern-module-card${mod.enabled ? '' : ' is-disabled'}`}
      data-module-id={m.id}
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen()
        }
      }}
    >
      <div className="modern-module-card-top">
        <span className="modern-module-icon" aria-hidden="true">{icon}</span>
        <div className="modern-module-ident">
          <span className="modern-module-name">{m.name}</span>
          {localBadge && <span className="modern-tag" title={localBadge.title}>{localBadge.label}</span>}
          {update && <span className="modern-tag modern-tag-warn" title={`可更新到 v${update.latestVersion}`}>可更新</span>}
        </div>
        <span
          className={`modern-module-switch${mod.enabled ? ' is-on' : ''}`}
          role="switch"
          aria-checked={mod.enabled}
          aria-label={mod.enabled ? `停用 ${m.name}` : `启用 ${m.name}`}
          aria-disabled={busy || undefined}
          onClick={event => {
            event.stopPropagation()
            if (!busy) onToggle(!mod.enabled)
          }}
        />
      </div>
      <p className="modern-module-desc">{m.description || '暂无说明。'}</p>
    </article>
  )
}

export function ModulesPage(_props: ModulesPageProps) {
  const page = useModulesPage()
  return (
    <div className="modern-modules-page">
      <ModulesHeader enabledCount={page.enabledCount}>
        {page.tab === 'sources' ? (
          <>
            <Button disabled={page.busy} onClick={page.syncAll}>同步全部</Button>
            <Button variant="primary" disabled={page.busy} onClick={page.addSource}>添加来源</Button>
          </>
        ) : (
          <>
            {page.pendingUpdates.length > 1 && (
              <Button variant="primary" disabled={page.busy} onClick={page.updateAll}>全部更新（{page.pendingUpdates.length}）</Button>
            )}
            {page.pendingUpdates.length > 0 && (
              <Button disabled={page.busy} onClick={page.ignoreAllUpdates}>忽略本次所有更新</Button>
            )}
            <Button disabled={page.busy} onClick={page.syncAll}>同步</Button>
            <Button disabled={page.busy} onClick={page.openLocalInstall}>本地安装</Button>
          </>
        )}
      </ModulesHeader>

      <ModulesTabs tabs={page.tabs} value={page.tab} onChange={page.setTab} />

      <div className="modern-modules-body">
        {page.tab === 'installed' && (
          <InstalledGrid
            modules={page.modules}
            market={page.market}
            updateById={page.updateById}
            onSelect={page.openModule}
            onOpenMarket={() => page.setTab('market')}
            onOpenLocal={page.openLocalInstall}
            onReload={page.reload}
          />
        )}
        {page.tab === 'market' && (
          <MarketList
            market={page.market}
            loading={page.marketLoading}
            onPickSource={page.pickSource}
            onOpenSources={() => page.setTab('sources')}
            onReload={page.reload}
          />
        )}
        {page.tab === 'sources' && (
          <SourcesList
            sources={page.sources}
            onAdd={page.addSource}
            onEdit={page.editSource}
            onReload={page.reload}
          />
        )}
      </div>

      {page.sheet && (
        <ModuleSheet
          module={page.sheet.module}
          updateOffer={page.sheet.updateOffer}
          updateIgnored={page.sheet.updateIgnored}
          onClose={page.closeModule}
          onReload={page.reload}
        />
      )}
      {page.localInstallOpen && <LocalInstallDialog onClose={page.closeLocalInstall} onInstalled={page.localInstalled} />}
      {page.editingSource && (
        <SourceFormDialog
          source={page.editingSource === 'new' ? null : page.editingSource}
          onClose={page.closeSourceForm}
          onSaved={page.sourceSaved}
        />
      )}
      {page.pickerModule && (
        <SourcePickerDialog
          module={page.pickerModule}
          onClose={page.closePicker}
          onInstall={page.installFromPicker}
        />
      )}
    </div>
  )
}
