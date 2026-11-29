import { isTerminalDownloadFailure } from '../utils/download_failure.js'
import { inject } from '@adonisjs/core'
import { QueueService } from './queue_service.js'
import { RunExtractPmtilesJob } from '#jobs/run_extract_pmtiles_job'
import { RunDownloadJob } from '#jobs/run_download_job'
import { DownloadModelJob } from '#jobs/download_model_job'
import { DownloadJobWithProgress, RunDownloadJobParams } from '../../types/downloads.js'
import { basename } from 'node:path'
import { downloadFailureForDisplay, downloadUrlOriginForLog } from '../utils/download_url_log.js'

@inject()
export class DownloadService {
  constructor(private queueService: QueueService) {}

  async listDownloadJobs(filetype?: string): Promise<DownloadJobWithProgress[]> {
    // Get regular file download jobs (zim, map, etc.)
    const queue = this.queueService.getQueue(RunDownloadJob.queue)
    const fileJobs = await queue.getJobs(['waiting', 'active', 'delayed', 'failed'])

    // A job id can outlive its payload — BullMQ still returns an entry for it,
    // with `data` empty. One of those in the failed set used to throw on every
    // poll of this endpoint (a missing filepath), and because failed jobs are
    // never evicted the endpoint stayed broken until Redis was cleared by hand.
    // Drop them: with no payload there is nothing to show anyway. (Upstream #1191.)
    const fileDownloads = fileJobs
      .filter((job) => job?.id != null && job.data != null)
      .map((job) => ({
        jobId: job.id!.toString(),
        url: downloadUrlOriginForLog(job.data.url),
        progress: Number.parseInt(job.progress.toString(), 10),
        filepath: job.data.filepath ? basename(job.data.filepath).split(/[?#]/, 1)[0] : '',
        filetype: job.data.filetype,
        status: (isTerminalDownloadFailure(job) ? 'failed' : 'active') as 'active' | 'failed',
        failedReason: isTerminalDownloadFailure(job)
          ? downloadFailureForDisplay(job.failedReason)
          : undefined,
      }))

    // Get Ollama model download jobs
    const modelQueue = this.queueService.getQueue(DownloadModelJob.queue)
    const modelJobs = await modelQueue.getJobs(['waiting', 'active', 'delayed', 'failed'])

    const modelDownloads = modelJobs
      .filter((job) => job?.id != null && job.data != null)
      .map((job) => ({
        jobId: job.id!.toString(),
        url: job.data.modelName || 'Unknown Model', // Use model name as url
        progress: Number.parseInt(job.progress.toString(), 10),
        filepath: job.data.modelName || 'Unknown Model', // Use model name as filepath
        filetype: 'model',
        status: (isTerminalDownloadFailure(job) ? 'failed' : 'active') as 'active' | 'failed',
        failedReason: isTerminalDownloadFailure(job) ? job.failedReason : undefined,
      }))

    const extracts =
      !filetype || filetype === 'map'
        ? await this.queueService
            .getQueue(RunExtractPmtilesJob.queue)
            .getJobs(['waiting', 'active', 'delayed', 'failed'])
        : []
    const countryDownloads = extracts
      .filter((job) => job?.id && typeof job.data?.filename === 'string')
      .map((job) => ({
        jobId: job.id!,
        url: 'Protomaps',
        filepath: basename(job.data.filename),
        filetype: 'map',
        countryExtract: true,
        progress: typeof job.progress === 'number' ? job.progress : 0,
        status: isTerminalDownloadFailure(job) ? ('failed' as const) : ('active' as const),
        failedReason: isTerminalDownloadFailure(job)
          ? downloadFailureForDisplay(job.failedReason || '')
          : undefined,
      }))
    const allDownloads = [...fileDownloads, ...modelDownloads, ...countryDownloads]

    // Filter by filetype if specified
    const filtered = allDownloads.filter((job) => !filetype || job.filetype === filetype)

    // Sort: active downloads first (by progress desc), then failed at the bottom
    return filtered.sort((a, b) => {
      if (a.status === 'failed' && b.status !== 'failed') return 1
      if (a.status !== 'failed' && b.status === 'failed') return -1
      return b.progress - a.progress
    })
  }

  async cancelJob(jobId: string): Promise<{ success: boolean; message: string }> {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(jobId)) return { success: false, message: 'Invalid job ID' }
    const country = jobId.startsWith('extract-')
    const queue = this.queueService.getQueue(
      country ? RunExtractPmtilesJob.queue : RunDownloadJob.queue
    )
    const job = await queue.getJob(jobId)
    if (!job) return { success: false, message: 'File download job not found' }
    if (job.data.completionContext)
      return { success: false, message: 'The file is installed and its setup is finishing.' }
    const state = await job.getState()
    if (state === 'failed' || state === 'completed')
      return { success: true, message: 'Download already stopped' }
    if (country) return RunExtractPmtilesJob.cancel(jobId, job.timestamp)
    // Keep the request separate from job.data: progress/completion snapshots must not overwrite it.
    const { default: queueConfig } = await import('#config/queue')
    const client = queueConfig.connection
    await client.set(RunDownloadJob.cancellationKey(jobId), '1', 'EX', 86400)
    return { success: true, message: 'Cancellation requested' }
  }

  async removeJob(jobId: string): Promise<{ success: boolean; message: string }> {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(jobId)) return { success: false, message: 'Invalid job ID' }
    const queue = this.queueService.getQueue(
      jobId.startsWith('extract-') ? RunExtractPmtilesJob.queue : RunDownloadJob.queue
    )
    const job = await queue.getJob(jobId)
    if (!job) return { success: true, message: 'Job already removed' }
    const state = await job.getState()
    if (state !== 'failed' && state !== 'completed')
      return {
        success: false,
        message: 'Cancel the download and wait for it to stop before removing it.',
      }
    await job.remove()
    return { success: true, message: 'Job removed' }
  }

  /**
   * Retry a failed download by re-dispatching it. Ported from upstream #1059.
   * File downloads (zim/map/…) re-dispatch with the ORIGINAL job params so
   * resourceMetadata and every other field survive the retry, which our hardened
   * zim/map completion path depends on (Maxim 9); model downloads re-dispatch
   * with the model name.
   */
  async retryFailedJob(jobId: string): Promise<{ success: boolean; message: string }> {
    if (jobId.startsWith('extract-')) {
      const job = await this.queueService.getQueue(RunExtractPmtilesJob.queue).getJob(jobId)
      if (!job || (await job.getState()) !== 'failed')
        return { success: false, message: 'Map extraction is not available to retry.' }
      await RunExtractPmtilesJob.retry(job)
      return { success: true, message: 'Map extraction queued again.' }
    }
    for (const queueName of [RunDownloadJob.queue, DownloadModelJob.queue]) {
      const queue = this.queueService.getQueue(queueName)
      const job = await queue.getJob(jobId)
      if (!job) continue

      if (queueName === DownloadModelJob.queue) {
        const modelName = job.data.modelName
        if (!modelName) {
          return { success: false, message: 'Cannot retry: model name not found in job data' }
        }
        // Remove BEFORE dispatching: both share the deterministic jobId, so
        // dispatching first would dedupe onto this failed record, and removing
        // afterwards would delete the fresh job. Mirrors the file branch below.
        await job.remove().catch(() => {})
        await DownloadModelJob.dispatch({ modelName })
        return { success: true, message: `Retrying download for model ${modelName}` }
      }

      const params = job.data as RunDownloadJobParams
      if (!params.url || !params.filepath) {
        return { success: false, message: 'Cannot retry: missing URL or filepath in job data' }
      }
      await job.remove().catch(() => {})
      await RunDownloadJob.dispatch({ ...params, resumeCompletion: true })
      return {
        success: true,
        message: `Retrying download from ${downloadUrlOriginForLog(params.url)}`,
      }
    }

    return { success: false, message: 'Failed job not found. It may have already been dismissed.' }
  }
}
