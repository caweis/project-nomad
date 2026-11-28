import { useQuery } from '@tanstack/react-query'
import StyledModal from './StyledModal'
import { serviceStatsQuery } from '~/lib/service_diagnostics'
import { formatBytes } from '~/lib/util'

export default function ServiceStatsModal({
  serviceName,
  friendlyName,
  open,
  onClose,
}: {
  serviceName: string
  friendlyName: string
  open: boolean
  onClose: () => void
}) {
  const query = useQuery(serviceStatsQuery(serviceName, open))
  const stats = query.data?.stats
  return (
    <StyledModal
      title={`Resource usage: ${friendlyName}`}
      open={open}
      onCancel={onClose}
      onClose={onClose}
      cancelText="Close"
      onConfirm={() => {
        void query.refetch()
      }}
      confirmText="Refresh"
      confirmLoading={query.isFetching}
    >
      {query.isError ? (
        <p role="alert">{query.error.message}</p>
      ) : query.isPending ? (
        <p role="status">Loading resource usage…</p>
      ) : !query.data.running ? (
        <p>This app is stopped. Start it to see resource usage.</p>
      ) : !stats ? (
        <p>Resource usage is not available for this app.</p>
      ) : (
        <div className="space-y-4 text-text-primary">
          <div>
            <p className="flex justify-between">
              <span>CPU</span>
              <span>{stats.cpuPercent.toFixed(1)}%</span>
            </p>
            <progress
              className="w-full"
              aria-label="CPU usage"
              value={Math.min(100, stats.cpuPercent)}
              max={100}
            />
          </div>
          <div>
            <p className="flex justify-between">
              <span>Memory</span>
              <span>
                {formatBytes(stats.memUsageBytes)} / {formatBytes(stats.memLimitBytes)}
              </span>
            </p>
            <progress
              className="w-full"
              aria-label="Memory usage"
              value={Math.min(100, stats.memPercent)}
              max={100}
            />
          </div>
          <p className="text-xs text-text-secondary">
            Updates every 2 seconds while this window is open.
          </p>
        </div>
      )}
    </StyledModal>
  )
}
