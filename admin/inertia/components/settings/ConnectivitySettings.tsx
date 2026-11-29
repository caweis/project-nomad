import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import Input from '~/components/inputs/Input'
import StyledButton from '~/components/StyledButton'
import StyledSectionHeader from '~/components/StyledSectionHeader'
import { useNotifications } from '~/context/NotificationContext'
import api from '~/lib/api'
import { validateSettingValue } from '../../../app/utils/setting_value'

export default function ConnectivitySettings({
  savedUrl = '',
  environmentOverride = false,
}: {
  savedUrl?: string
  environmentOverride?: boolean
}) {
  const [url, setUrl] = useState(savedUrl)
  const [error, setError] = useState<string | null>(null)
  const { addNotification } = useNotifications()
  const queryClient = useQueryClient()
  const save = useMutation({
    mutationFn: async (value: string) => {
      const result = await api.updateSetting('system.internetStatusTestUrl', value)
      if (!result?.success) throw new Error('Could not save the internet test URL. Try again.')
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['internetStatus'] })
      addNotification({ message: 'Internet test URL saved.', type: 'success' })
    },
    onError: (cause: Error) => {
      setError(cause.message)
      addNotification({ message: cause.message, type: 'error' })
    },
  })
  return (
    <section aria-labelledby="connectivity-heading">
      <StyledSectionHeader title="Internet connection" className="mt-8 mb-4" />
      <div className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6">
        <h2 id="connectivity-heading" className="sr-only">
          Internet connection test
        </h2>
        <p className="text-sm text-text-secondary mb-4">
          If your network blocks NOMAD’s connection checks, choose an address it can reach. Leave
          blank to use the default checks.
        </p>
        {environmentOverride && (
          <p role="status" className="text-sm text-text-secondary mb-4">
            This server has a connection test address set in its environment. That address takes
            priority over this saved setting.
          </p>
        )}
        <div className="flex flex-col sm:flex-row sm:items-end gap-3">
          <div className="flex-1 min-w-0">
            <Input
              name="internetStatusTestUrl"
              label="Internet test URL"
              placeholder="https://example.com"
              value={url}
              disabled={save.isPending || environmentOverride}
              error={Boolean(error)}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'internet-test-error' : undefined}
              onChange={(event) => {
                setUrl(event.target.value)
                setError(null)
              }}
            />
            {error && (
              <p id="internet-test-error" role="alert" className="text-sm text-red-600 mt-1">
                {error}
              </p>
            )}
          </div>
          <StyledButton
            variant="primary"
            loading={save.isPending}
            disabled={save.isPending || environmentOverride}
            onClick={() => {
              const value = url.trim()
              const problem = validateSettingValue('system.internetStatusTestUrl', value)
              setError(problem)
              if (!problem && !environmentOverride) save.mutate(value)
            }}
          >
            Save internet test URL
          </StyledButton>
        </div>
      </div>
    </section>
  )
}
