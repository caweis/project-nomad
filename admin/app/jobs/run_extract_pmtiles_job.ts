import { createHash } from 'node:crypto'
import { Job, UnrecoverableError } from 'bullmq'
import queueConfig from '#config/queue'
import { QueueService } from '#services/queue_service'
import { CountryExtractService, type CountryExtractPlan } from '#services/country_extract_service'
import { InsufficientDiskSpaceError } from '../utils/downloads.js'
import { DOWNLOAD_CANCELLED_PREFIX } from '../utils/download_failure.js'
import { countryExtractPhase, COUNTRY_EXTRACT_PHASE } from '../utils/country_extract_phase.js'

type ExtractData = Pick<CountryExtractPlan, 'countries' | 'maxzoom' | 'buildKey' | 'filename'> & {
  estimatedBytes: number
}

export class RunExtractPmtilesJob {
  static readonly key = 'run-pmtiles-extract'
  static readonly queue = 'pmtiles-extract'

  static async cancel(id: string, timestamp: number) {
    const key = QueueService.getInstance().getQueue(this.queue).toKey(id)
    const phase = await countryExtractPhase(queueConfig.connection, key, timestamp, 'cancel')
    if (phase === 'publishing') return { success: false, message: 'The map is being installed.' }
    if (phase === 'stopped') return { success: true, message: 'Download already stopped' }
    return { success: true, message: 'Cancellation requested' }
  }

  static async dispatch(plan: CountryExtractPlan, estimatedBytes = 0) {
    const queue = QueueService.getInstance().getQueue(this.queue)
    const jobId = 'extract-' + createHash('sha256').update(plan.filename).digest('hex')
    const existing = await queue.getJob(jobId)
    if (existing) {
      const state = await existing.getState()
      if (state === 'failed' || state === 'completed') await this.retry(existing, state)
      return jobId
    }
    const { countries, maxzoom, buildKey, filename } = plan
    await queue.add(
      this.key,
      { countries, maxzoom, buildKey, filename, estimatedBytes } satisfies ExtractData,
      {
        jobId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 60000 },
        removeOnComplete: true,
      }
    )
    return jobId
  }

  static async retry(job: Job, state: 'failed' | 'completed' = 'failed') {
    // BullMQ retries a terminal record atomically and preserves its original payload.
    // A simultaneous request may have already moved the same job to waiting.
    const key = QueueService.getInstance().getQueue(this.queue).toKey(job.id!)
    await countryExtractPhase(queueConfig.connection, key, job.timestamp, 'retry')
    try {
      await job.retry(state)
    } catch (error) {
      if ((await job.getState()) === state) throw error
    }
  }

  async handle(job: Job<ExtractData>) {
    const connection = queueConfig.connection
    const key = QueueService.getInstance().getQueue(RunExtractPmtilesJob.queue).toKey(job.id!)
    const abort = new AbortController()
    const poll = async () => {
      if ((await connection.hget(key, COUNTRY_EXTRACT_PHASE)) === 'cancel')
        abort.abort('user-cancel')
    }
    let polling = false
    const timer = setInterval(async () => {
      if (polling) return
      polling = true
      try {
        await poll()
      } catch (error) {
        abort.abort(error)
      } finally {
        polling = false
      }
    }, 1000)
    timer.unref()
    try {
      const start = await countryExtractPhase(connection, key, job.timestamp, 'start')
      if (start === 'cancel') abort.abort('user-cancel')
      if (start === 'stopped') throw new UnrecoverableError('Map extraction is no longer queued.')
      abort.signal.throwIfAborted()
      const service = new CountryExtractService()
      const plan = await service.plan(job.data, job.data.buildKey)
      // Derive all executable arguments and filesystem paths again in the worker.
      if (plan.filename !== job.data.filename)
        throw new UnrecoverableError('Invalid country map filename.')
      const { estimatedBytes } = job.data
      let percent = 0
      const archive = await service.install(
        plan,
        abort.signal,
        async () => {
          const phase = await countryExtractPhase(connection, key, job.timestamp, 'publish')
          if (phase === 'cancel') abort.abort('user-cancel')
          if (phase === 'stopped')
            throw new UnrecoverableError('Map extraction is no longer queued.')
          abort.signal.throwIfAborted()
        },
        async (size) => {
          if (!Number.isSafeInteger(estimatedBytes) || estimatedBytes <= 0) return
          const next = Math.min(99, Math.floor((size * 100) / estimatedBytes))
          if (next === percent) return
          await job.updateProgress(next)
          percent = next
        },
        estimatedBytes
      )
      await job.updateProgress(100)
      return archive
    } catch (error) {
      if (abort.signal.reason === 'user-cancel')
        throw new UnrecoverableError(DOWNLOAD_CANCELLED_PREFIX + 'by user')
      if (error instanceof InsufficientDiskSpaceError) throw new UnrecoverableError(error.message)
      throw error
    } finally {
      clearInterval(timer)
    }
  }
}
