/** Modern scan (发现) page: the title and the sections below it in Modern's cards. */
import {
  ProposalSection,
  ScanAction,
  ScanResultSection,
  ScanSlotSection,
  useScanPage,
  type ScanHeaderProps,
  type ScanPageProps,
} from 'boardlab/ui'

export function ScanHeader({ sub }: ScanHeaderProps) {
  return (
    <header className="modern-page-head">
      <div className="modern-page-title">
        <h1>发现</h1>
        {sub && <span>{sub}</span>}
      </div>
    </header>
  )
}

export function ScanPage(_props: ScanPageProps) {
  const page = useScanPage()
  return (
    <div className="modern-scan-page">
      <ScanHeader sub={page.sub} />
      <ProposalSection proposals={page.proposals} />
      <ScanSlotSection
        slots={page.slots}
        onToggleSlot={page.toggleSlot}
        onOpenModules={page.openModules}
        action={(
          <ScanAction
            running={page.running}
            busy={page.busy}
            canStart={page.canStart}
            blockedReason={page.blockedReason}
            firmwareMissing={page.firmwareMissing}
            onStart={page.start}
            onCancel={page.cancel}
          />
        )}
      />
      <ScanResultSection scan={page.scan} />
    </div>
  )
}
