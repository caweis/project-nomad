import { queryOptions } from '@tanstack/react-query'
import api from './api'

export type ServiceStats = {
  cpuPercent: number
  memUsageBytes: number
  memLimitBytes: number
  memPercent: number
}

export function serviceStatsQuery(serviceName: string, open: boolean) {
  return queryOptions({
    queryKey: ['service-stats', serviceName],
    enabled: open,
    refetchInterval: open ? 2000 : false,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const result = await api.getServiceStats(serviceName, signal)
      if (!result?.success) throw new Error('Could not load resource usage. Try again.')
      if (
        result.running &&
        result.stats &&
        (['cpuPercent', 'memUsageBytes', 'memLimitBytes', 'memPercent'] as const).some(
          (key) => !Number.isFinite(result.stats![key]) || result.stats![key] < 0
        )
      ) {
        throw new Error('The container returned invalid resource usage.')
      }
      return result
    },
  })
}

export function serviceLogsQuery(serviceName: string, open: boolean) {
  return queryOptions({
    queryKey: ['service-logs', serviceName],
    enabled: open,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const result = await api.getServiceLogs(serviceName, 500, signal)
      if (!result?.success) throw new Error('Could not load logs. Try again.')
      return result.logs
    },
  })
}
