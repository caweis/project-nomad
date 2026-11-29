import { useQuery } from '@tanstack/react-query'
import StyledModal from './StyledModal'
import { serviceLogsQuery } from '~/lib/service_diagnostics'

export default function ServiceLogsModal({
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
  const query = useQuery(serviceLogsQuery(serviceName, open))
  return (
    <StyledModal
      title={`Logs: ${friendlyName}`}
      open={open}
      onCancel={onClose}
      onClose={onClose}
      cancelText="Close"
      onConfirm={() => {
        void query.refetch()
      }}
      confirmText="Refresh"
      confirmLoading={query.isFetching}
      large
    >
      {query.isError ? (
        <p role="alert">{query.error.message}</p>
      ) : (
        <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-all rounded-md bg-surface-secondary p-4 text-left text-xs text-text-primary">
          {query.isPending ? 'Loading logs…' : query.data || 'No log output.'}
        </pre>
      )}
    </StyledModal>
  )
}
