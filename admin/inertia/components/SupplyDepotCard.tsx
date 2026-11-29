import { IconArrowUp, IconCheck, IconExternalLink } from '@tabler/icons-react'
import StyledButton from '~/components/StyledButton'
import AppManageMenu, { AppMenuItem } from '~/components/AppManageMenu'
import HostCommandButton from '~/components/HostCommandButton'
import ModifiedTag from '~/components/ModifiedTag'
import { ServiceSlim } from '../../types/services'
import { getServiceLink } from '~/lib/navigation'
import { extractTag } from '~/lib/imageTag'
import { SERVICE_NAMES } from '../../constants/service_names'
import { SERVICE_CREDENTIAL_NOTES } from '../../constants/service_credential_notes'
import { isPinned } from '~/util/home_decks'
import { getSupplyDepotDocLink } from '../../constants/supply_depot_docs'


// The card receives app actions from its parent page, which owns the API calls.
export interface SupplyDepotCardHandlers {
  onInstall: (record: ServiceSlim) => void
  onForceReinstall: (record: ServiceSlim) => void
  onUpdate: (record: ServiceSlim) => void
  onAffect: (record: ServiceSlim, action: 'start' | 'stop' | 'restart') => void
  onEditCustom: (record: ServiceSlim) => void
  onPullLatest: (record: ServiceSlim) => void
  onViewLogs: (record: ServiceSlim) => void
  onViewStats: (record: ServiceSlim) => void
  onDeleteCustom: (record: ServiceSlim) => void
  onToggleAutoUpdate: (record: ServiceSlim, enabled: boolean) => void
  onTogglePin: (record: ServiceSlim, pinned: boolean) => void
}

export interface SupplyDepotCardProps {
  record: ServiceSlim
  // Service and backend state from the Supply Depot controller.
  isNativeOllama: boolean
  aiBackend?: string
  aiAssistantVersion?: string
  pins: Record<string, boolean>
  isOnline: boolean
  isInstalling: boolean
  loading: boolean
  handlers: SupplyDepotCardHandlers
}

// One app card. The menu keeps the existing home pin, auto-update, custom-app,
// and lifecycle actions alongside the Mac backend controls.
export default function SupplyDepotCard({
  record,
  isNativeOllama,
  aiBackend,
  aiAssistantVersion,
  pins,
  isOnline,
  isInstalling,
  loading,
  handlers,
}: SupplyDepotCardProps) {
  if (!record) return null

  const docLink = getSupplyDepotDocLink(record.service_name)

  // ── backend-aware version line ─────────────────────────────────────────────
  function renderVersion() {
    if (!record.installed) return null
    if (isNativeOllama && record.service_name === SERVICE_NAMES.OLLAMA) {
      if (aiBackend === 'omlx') {
        return <span className="text-text-secondary">Apple MLX</span>
      }
      return <span className="text-text-secondary">{aiAssistantVersion || '—'}</span>
    }
    const currentTag = extractTag(record.container_image)
    if (record.available_update_version) {
      return (
        <div className="flex items-center gap-1.5">
          <span className="text-text-muted">{currentTag}</span>
          <IconArrowUp className="h-4 w-4 text-desert-green" />
          <span className="text-desert-green font-semibold">{record.available_update_version}</span>
        </div>
      )
    }
    return <span className="text-text-secondary">{currentTag}</span>
  }

  // ── action footer ──────────────────────────────────────────────────────────
  function renderActions() {
    // Everything past Open (and a conditional Update) collapses into one "⋯"
    // overflow menu so the card's action row stays compact: lifecycle (Stop/Start,
    // Restart), Edit (every app), then the custom-app cluster (Pull latest / Logs /
    // Auto-update), then a divider and the destructive zone (Delete for custom
    // apps, then Wipe & reinstall). Each item calls a handler from the page.
    const buildInstalledMenu = (): AppMenuItem[] => {
      const items: AppMenuItem[] = []
      const statusKnown = !!record.status && record.status !== 'unknown'
      const pinned = isPinned(
        { deckKey: record.service_name, displayOrder: record.display_order ?? 100 },
        pins
      )
      items.push({
        kind: 'action',
        icon: 'IconPin',
        label: pinned ? 'Unpin from home' : 'Pin to home',
        onClick: () => handlers.onTogglePin(record, !pinned),
      })

      if (statusKnown) {
        items.push({
          kind: 'action',
          icon: record.status === 'running' ? 'IconPlayerStop' : 'IconPlayerPlay',
          label: record.status === 'running' ? 'Stop' : 'Start',
          onClick: () => handlers.onAffect(record, record.status === 'running' ? 'stop' : 'start'),
          disabled: isInstalling,
        })
        if (record.status === 'running') {
          items.push({
            kind: 'action',
            icon: 'IconRefresh',
            label: 'Restart',
            onClick: () => handlers.onAffect(record, 'restart'),
            disabled: isInstalling,
          })
        }
      }

      // Edit is on every installed app. On a shipped app the changes are merged
      // into the setup it came with, and the catalog stops re-syncing it (the
      // "modified" tag on the card says so).
      items.push({
        kind: 'action',
        icon: 'IconPencil',
        label: 'Edit',
        onClick: () => handlers.onEditCustom(record),
        disabled: loading,
      })

      if (record.is_custom) {
        items.push(
          {
            kind: 'action',
            icon: 'IconArrowUp',
            label: 'Pull latest',
            onClick: () => handlers.onPullLatest(record),
            disabled: loading || !isOnline,
          },

        )
      }

      items.push(
        { kind: 'action', icon: 'IconFileText', label: 'Logs', onClick: () => handlers.onViewLogs(record), disabled: loading },
        { kind: 'action', icon: 'IconActivity', label: 'Resource usage', onClick: () => handlers.onViewStats(record), disabled: loading },
      )

      items.push({
        kind: 'toggle',
        label: 'Auto-update',
        checked: !!record.auto_update_enabled,
        onChange: (enabled) => handlers.onToggleAutoUpdate(record, enabled),
      })

      const destructive: AppMenuItem[] = []
      if (record.is_custom) {
        destructive.push({
          kind: 'action',
          icon: 'IconTrash',
          label: 'Delete',
          onClick: () => handlers.onDeleteCustom(record),
          disabled: loading,
          danger: true,
        })
      }
      if (statusKnown) {
        destructive.push({
          kind: 'action',
          icon: 'IconAlertTriangle',
          label: 'Wipe & reinstall',
          onClick: () => handlers.onForceReinstall(record),
          disabled: isInstalling,
          danger: true,
        })
      }
      if (destructive.length) {
        if (items.length) items.push({ kind: 'divider' })
        items.push(...destructive)
      }
      return items
    }

    const openButton = (
      <StyledButton
        icon="IconExternalLink"
        onClick={() => {
          // custom_url (a reverse-proxy / local-DNS override) wins over the default port link.
          window.open(
            getServiceLink(record.custom_url || record.ui_location || 'unknown'),
            '_blank'
          )
        }}
      >
        Open
      </StyledButton>
    )

    // Native Ollama: every Docker-side action routes through DockerService which
    // refuses with a "manage via CLI" error. Replace with the Native (Metal)
    // pill plus host-command Update/Reset. On 'omlx' chat runs on Apple MLX and
    // this native Ollama is only the embeddings sidecar, so the Ollama "Update"
    // is omitted (it wouldn't update the chat engine); the whole AI stack is
    // updated host-side via `nomad upgrade`. "Reset" recovers the host Ollama
    // engine on both backends.
    if (isNativeOllama && record.service_name === SERVICE_NAMES.OLLAMA) {
      const isMlx = aiBackend === 'omlx'
      return (
        <div className="flex flex-wrap items-center gap-2">
          {openButton}
          <span
            className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-3 py-1 text-xs font-semibold text-emerald-800"
            title={
              isMlx
                ? "Chat runs on Apple MLX (Metal-accelerated). The AI stack is host-managed — update it with 'nomad upgrade' on the host. Ollama here serves only embeddings."
                : "Ollama is running natively on this Mac (Metal-accelerated). Container actions don't apply."
            }
          >
            {isMlx ? 'Apple MLX (Metal)' : 'Native (Metal)'}
          </span>
          {!isMlx && <HostCommandButton cmd="upgrade-ollama" label="Update" disabled={!isOnline} />}
          <HostCommandButton
            cmd="reset-ollama"
            label="Reset"
            icon="IconRefresh"
            variant="action"
            successLabel="✓ Reset complete"
          />
        </div>
      )
    }

    if (!record.installed) {
      return (
        <div className="flex flex-wrap items-center gap-2">
          <StyledButton
            icon="IconDownload"
            variant="primary"
            onClick={() => handlers.onInstall(record)}
            disabled={isInstalling || !isOnline}
            loading={isInstalling}
          >
            Install
          </StyledButton>
          <AppManageMenu
            items={[
              {
                kind: 'action',
                icon: 'IconAlertTriangle',
                label: 'Wipe & reinstall',
                onClick: () => handlers.onForceReinstall(record),
                disabled: isInstalling,
                danger: true,
              },
            ]}
            disabled={isInstalling}
          />
        </div>
      )
    }

    const menuItems = buildInstalledMenu()
    return (
      <div className="flex flex-wrap items-center gap-2">
        {openButton}
        {/* Curated-app version updates stay inline while an update is waiting; custom
            apps update via "Pull latest" in the menu. `!!` guard: available_update_version
            arrives as the number 0 when up to date, and a bare `&& 0` would render a
            literal "0" next to the buttons. */}
        {!record.is_custom && !!record.available_update_version && (
          <StyledButton
            icon="IconArrowUp"
            variant="action"
            onClick={() => handlers.onUpdate(record)}
            disabled={isInstalling || !isOnline}
          >
            Update
          </StyledButton>
        )}
        {menuItems.length > 0 && <AppManageMenu items={menuItems} disabled={isInstalling} />}
      </div>
    )
  }

  return (
    <div className="flex flex-col rounded-lg border border-desert-tan-lighter bg-surface-primary p-5 shadow-sm">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-lg font-semibold text-desert-stone-dark">
              {record.friendly_name || record.service_name}
            </h3>
            {record.installed && (
              <IconCheck className="h-5 w-5 shrink-0 text-desert-green" aria-label="Installed" />
            )}
          </div>
          {record.powered_by && (
            <p className="text-xs text-text-muted">by {record.powered_by}</p>
          )}
        </div>
        {record.category && (
          <span className="shrink-0 inline-flex items-center rounded-full bg-desert-sand px-2.5 py-0.5 text-xs font-medium capitalize text-desert-stone-dark">
            {record.category}
          </span>
        )}
      </div>

      <p className="mt-2 flex-1 text-sm text-text-secondary">{record.description}</p>
      {record.installed && SERVICE_CREDENTIAL_NOTES[record.service_name] && (
        <p className="mt-1 text-xs font-medium text-desert-green-dark">
          {SERVICE_CREDENTIAL_NOTES[record.service_name]}
        </p>
      )}

      <div className="mt-3 flex items-center justify-between gap-2 text-sm">
        {/* The tag sits with the version rather than in the title row, which a long
            name already fills (the title truncates). */}
        <div className="flex flex-wrap items-center gap-2 text-text-muted">
          {renderVersion()}
          {!!record.is_user_modified && !record.is_custom && <ModifiedTag />}
        </div>
        {docLink && (
          <a
            href={docLink}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-desert-green hover:underline"
          >
            Learn more
            <IconExternalLink className="h-3.5 w-3.5" />
          </a>
        )}
      </div>

      <div className="mt-4 border-t border-desert-tan-lighter pt-4">{renderActions()}</div>
    </div>
  )
}
