import type { Redis } from 'ioredis'

// BullMQ owns this hash. Its data/progress updates touch other fields, and removing
// the job also removes the phase. The timestamp distinguishes reused job IDs.
export const COUNTRY_EXTRACT_PHASE = 'nomadCountryExtractPhase'

export async function countryExtractPhase(
  redis: Redis,
  key: string,
  timestamp: number,
  action: 'cancel' | 'publish' | 'start' | 'retry'
): Promise<'cancel' | 'publishing' | 'running' | 'stopped'> {
  return (await redis.eval(
    `
    if redis.call('HGET', KEYS[1], 'timestamp') ~= ARGV[1] then return 'stopped' end
    local terminal = redis.call('HEXISTS', KEYS[1], 'finishedOn') == 1
    local phase = redis.call('HGET', KEYS[1], ARGV[2])
    if ARGV[3] == 'retry' then
      if terminal then redis.call('HDEL', KEYS[1], ARGV[2]) end
      return 'stopped'
    end
    if terminal then return 'stopped' end
    if ARGV[3] == 'start' then
      if phase == 'publishing' then redis.call('HDEL', KEYS[1], ARGV[2]) end
      if phase == 'cancel' then return 'cancel' end
      return 'running'
    end
    if phase then return phase end
    local nextPhase = ARGV[3] == 'publish' and 'publishing' or 'cancel'
    redis.call('HSET', KEYS[1], ARGV[2], nextPhase)
    return nextPhase
  `,
    1,
    key,
    String(timestamp),
    COUNTRY_EXTRACT_PHASE,
    action
  )) as 'cancel' | 'publishing' | 'running' | 'stopped'
}
