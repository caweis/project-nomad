import { Job, UnrecoverableError } from 'bullmq'
import { QueueService } from '#services/queue_service'
import { EmbedJobWithProgress } from '../../types/rag.js'
import {
  continuationJobId,
  mapEmbedJob,
  isContinuationBatch,
  safeEmbedFailureReason,
} from '../../util/embed_jobs.js'
import { RagService } from '#services/rag_service'
import { DockerService } from '#services/docker_service'
import { OllamaService } from '#services/ollama_service'
import { createHash, randomUUID } from 'node:crypto'
import logger from '@adonisjs/core/services/logger'
import db from '@adonisjs/lucid/services/db'
import KbIndexGeneration from '#models/kb_index_generation'
import KbIngestState from '#models/kb_ingest_state'
import { withKbDispatchLock } from '../utils/kb_dispatch_lock.js'

const pendingStates = [
  'active',
  'waiting',
  'paused',
  'delayed',
  'prioritized',
  'waiting-children',
] as const

export interface EmbedFileJobParams {
  filePath: string
  fileName: string
  fileSize?: number
  // Batch processing for large ZIM files
  batchOffset?: number // Current batch offset (for ZIM files)
  resumeAtDirent?: number // Finished directory entries; absent on older queued jobs
  totalArticles?: number // Total articles in ZIM (for progress tracking)
  isFinalBatch?: boolean // Whether this is the last batch (prevents premature deletion)
  // Accumulated chunk count carried across batched ZIM continuation dispatches,
  // so the final batch can persist the TRUE total via KbIngestState.markIndexed
  // (#933 — each continuation is a new job, so job.data.chunks alone would
  // collapse to just the last batch's count).
  chunksSoFar?: number
  // Subject/collection tag stored on every Qdrant point and the ingest-state
  // row (upstream #1063). Optional — absent means uncategorized.
  collection?: string
  /** Shared by every batch in one indexing run; retries retain it. */
  runId?: string
  /** Replace older points only after the last batch successfully writes this run. */
  replaceExisting?: boolean
  /** New admissions stage immutable points under this run. Queued pre-upgrade jobs have no flag. */
  trackedRun?: boolean
}

export class EmbedFileJob {
  static get queue() {
    return 'file-embeddings'
  }

  static get key() {
    return 'embed-file'
  }

  static getJobId(filePath: string): string {
    return createHash('sha256').update(filePath).digest('hex').slice(0, 16)
  }

  /** The queue command also uses this guard for failures delivered after a processor exits. */
  static async withCurrentJob(job: Job, run: (owner: KbIndexGeneration | null) => Promise<void>) {
    return await withKbDispatchLock(async (ownership) => {
      const owner = await KbIndexGeneration.find(job.data.filePath)
      if (job.data.trackedRun) {
        if (!owner || owner.current_run !== job.data.runId || owner.job_id !== job.id) return false
      } else if (owner) {
        return false
      }
      ownership.throwIfAborted()
      await run(owner)
      return true
    })
  }

  static async recordFailure(job: Job, owner: KbIndexGeneration | null, reason: string) {
    if (!owner) {
      await KbIngestState.markFailed(job.data.filePath, reason)
      return
    }
    await db.transaction(async (trx) => {
      const changed = await KbIndexGeneration.query({ client: trx })
        .where('file_path', job.data.filePath)
        .where('current_run', job.data.runId)
        .where('job_id', job.id!)
        .update({ current_run: null })
      if (Number(changed[0]) === 1) await KbIngestState.markFailed(job.data.filePath, reason, trx)
    })
  }

  async handle(job: Job) {
    const { filePath, fileName, batchOffset, totalArticles, collection, resumeAtDirent } =
      job.data as EmbedFileJobParams
    let replacementRun = job.data.replaceExisting ? (job.data.runId as string) : undefined
    const generation = job.data.trackedRun ? (job.data.runId as string) : undefined
    const superseded = { success: true, message: 'This indexing job was superseded.' }
    if (!(await EmbedFileJob.withCurrentJob(job, async () => {}))) return superseded

    // Only the direct KB-upload controller passes `collection` on dispatch; the other
    // dispatch sites (scan/sync, re-embed, single-file Index, and this job's own ZIM
    // batch continuation) do not. Fall back to whatever the file is already assigned
    // to, so an assignment made *before* the file was indexed still reaches the
    // vectors. Resolving it here rather than at each dispatch site keeps one source
    // of truth and covers batch continuations too. (Ports upstream #1200.)
    const effectiveCollection =
      collection ?? (await KbIngestState.findBy('file_path', filePath))?.collection ?? undefined

    const isZimBatch = batchOffset !== undefined
    const batchInfo = isZimBatch ? ` (batch offset: ${batchOffset})` : ''
    logger.info(`[EmbedFileJob] Starting embedding process${batchInfo}`)

    const dockerService = new DockerService()
    const ollamaService = new OllamaService()
    const ragService = new RagService(dockerService, ollamaService)

    const discardUnpublished = async () => {
      if (!generation) return
      try {
        await withKbDispatchLock(async () => {
          const owner = await KbIndexGeneration.find(filePath)
          if (owner?.current_run !== generation && owner?.published_run !== generation) {
            await ragService.discardGeneration(filePath, generation)
          }
        })
      } catch (error) {
        logger.warn({ err: error }, '[EmbedFileJob] Could not remove staged passages')
      }
    }

    try {
      // Check if Ollama and Qdrant services are ready
      const existingModels = await ollamaService.getModels()
      if (!existingModels) {
        logger.warn(
          '[EmbedFileJob] Ollama service not ready. Start indexing again when it is available.'
        )
        throw new Error('Ollama service not ready yet')
      }

      const qdrantUrl = await dockerService.getServiceURL('nomad_qdrant')
      if (!qdrantUrl) {
        logger.warn(
          '[EmbedFileJob] Qdrant service not ready. Start indexing again when it is available.'
        )
        throw new Error('Qdrant service not ready yet')
      }

      logger.info('[EmbedFileJob] Services ready. Processing file')
      if (generation && !replacementRun && !isContinuationBatch(batchOffset)) {
        // An ordinary admission can replace a healthy pre-upgrade index without an SQL row.
        if (await ragService.hasPublishedSource(filePath)) replacementRun = generation
      }

      // An explicit restart can encounter pre-upgrade random-ID points. Clear
      // those only at the start of a run. A queued pre-upgrade continuation
      // still needs the random-ID points written by its completed batches.
      if (!generation && !replacementRun && !isContinuationBatch(batchOffset)) {
        await EmbedFileJob.withCurrentJob(job, async () => {
          await ragService.purgeLegacyPointIds(filePath)
        })
      }

      // Update progress starting
      await job.updateProgress(5)
      await job.updateData({
        ...job.data,
        status: 'processing',
        startedAt: job.data.startedAt || Date.now(),
      })

      logger.info('[EmbedFileJob] Processing file')

      // Progress callback: maps service-reported 0-100% into the 5-95% job range
      const onProgress = async (percent: number) => {
        await job.updateProgress(Math.min(95, Math.round(5 + percent * 0.9)))
      }

      // Process and embed the file
      // Only allow deletion if explicitly marked as final batch
      const allowDeletion = !replacementRun && job.data.isFinalBatch === true
      const result = await ragService.processAndEmbedFile(
        filePath,
        allowDeletion,
        batchOffset,
        onProgress,
        effectiveCollection,
        resumeAtDirent,
        replacementRun,
        generation ?? replacementRun
      )

      if (!result.success) {
        throw new Error(result.message)
      }

      // For ZIM files with batching, check if more batches are needed
      if (result.hasMoreBatches) {
        const nextOffset = (batchOffset || 0) + (result.articlesProcessed || 0)
        logger.info(`[EmbedFileJob] Batch complete. Dispatching next batch at offset ${nextOffset}`)

        // Dispatch next batch (not final yet), threading the running chunk
        // count forward — the continuation is a NEW job, so without this the
        // final batch would persist only its own chunks (#933).
        const chunksSoFarNext = (job.data.chunksSoFar || 0) + (result.chunks || 0)
        await EmbedFileJob.dispatch({
          filePath,
          fileName,
          batchOffset: nextOffset,
          runId: job.data.runId ?? job.id ?? EmbedFileJob.getJobId(filePath),
          totalArticles: totalArticles || result.totalArticles,
          isFinalBatch: false, // Explicitly not final
          chunksSoFar: chunksSoFarNext,
            ...(replacementRun ? { replaceExisting: true } : {}),
            ...(generation ? { trackedRun: true } : {}),
          ...(result.resumeAtDirent !== undefined ? { resumeAtDirent: result.resumeAtDirent } : {}),
          // Carry the tag forward — a continuation is a NEW job, so without
          // this only the first batch's points would be tagged.
          ...(effectiveCollection ? { collection: effectiveCollection } : {}),
          },
          job.id
        )

        // Calculate progress based on articles processed
        const progress = totalArticles ? Math.round((nextOffset / totalArticles) * 100) : 50

        await job.updateProgress(progress)
        await job.updateData({
          ...job.data,
          status: 'batch_completed',
          lastBatchAt: Date.now(),
          chunks: chunksSoFarNext,
        })

        return {
          success: true,
          fileName,
          filePath,
          chunks: result.chunks,
          hasMoreBatches: true,
          nextOffset,
          message: `Batch embedded ${result.chunks} chunks, next batch queued`,
        }
      }

      // Final batch or non-batched file - mark as complete.
      // chunksSoFar carries the accumulated count from prior dispatched batches
      // (a continuation is a new job, so job.data.chunks alone would be only the
      // last batch's count — #933).
      const totalChunks = (job.data.chunksSoFar || 0) + (result.chunks || 0)
      const published = await EmbedFileJob.withCurrentJob(job, async (owner) => {
        if (owner && generation) {
          await db.transaction(async (trx) => {
            const changed = await KbIndexGeneration.query({ client: trx })
              .where('file_path', filePath)
              .where('current_run', generation)
              .where('job_id', job.id!)
              .update({ published_run: generation, current_run: null })
            if (Number(changed[0]) !== 1) throw new Error('Indexing run no longer owns this file.')
            await KbIngestState.markIndexed(filePath, totalChunks, undefined, trx)
          })
          // Retrieval now selects only this run, even if cleanup is interrupted.
          try {
            await ragService.finishReplacement(filePath, generation, owner.published_run)
          } catch (error) {
            logger.warn({ err: error }, '[EmbedFileJob] Could not retire older generations')
          }
        } else {
          await KbIngestState.markIndexed(filePath, totalChunks, effectiveCollection)
        }
        try {
          await job.updateProgress(100)
          await job.updateData({
            ...job.data,
            status: 'completed',
            completedAt: Date.now(),
            chunks: totalChunks,
          })
        } catch (error) {
          logger.warn({ err: error }, '[EmbedFileJob] Could not update the completed queue record')
        }
      })
      if (!published) {
        await discardUnpublished()
        return superseded
      }

      const batchMsg = isZimBatch ? ` (final batch, total chunks: ${totalChunks})` : ''
      logger.info(`[EmbedFileJob] Successfully embedded ${result.chunks} chunks${batchMsg}`)

      return {
        success: true,
        fileName,
        filePath,
        chunks: result.chunks,
        message: `Successfully embedded ${result.chunks} chunks`,
      }
    } catch (error) {
      const failureReason = safeEmbedFailureReason(error)
      logger.error(`[EmbedFileJob] ${failureReason}`)

      const current = await EmbedFileJob.withCurrentJob(job, async (owner) => {
        try {
          await job.updateData({
            ...job.data,
            status: 'failed',
            failedAt: Date.now(),
            error: failureReason,
          })
        } catch {
          logger.warn('[EmbedFileJob] Failed to update the failed queue record')
        }
        await EmbedFileJob.recordFailure(job, owner, failureReason)
      })
      await discardUnpublished()
      if (!current) return superseded

      if (error instanceof UnrecoverableError) throw new UnrecoverableError(failureReason)
      throw new Error(failureReason)
    }
  }

  static async listActiveJobs(): Promise<EmbedJobWithProgress[]> {
    const queueService = QueueService.getInstance()
    const queue = queueService.getQueue(this.queue)
    // Include 'failed' so the Processing Queue surfaces a stopped embedding
    // job instead of letting it vanish from the UI. mapEmbedJob lifts BullMQ's
    // failedReason into the DTO.
    const jobs = await queue.getJobs(['waiting', 'active', 'delayed', 'failed'])

    return jobs.map((job) => mapEmbedJob(job))
  }

  static async getByFilePath(filePath: string): Promise<Job | undefined> {
    const queueService = QueueService.getInstance()
    const queue = queueService.getQueue(this.queue)
    const owner = await KbIndexGeneration.find(filePath)
    return await queue.getJob(owner?.job_id ?? this.getJobId(filePath))
  }

  static async dispatch(params: EmbedFileJobParams, parentJobId?: string) {
    return await withKbDispatchLock(async (ownership) => {
      ownership.throwIfAborted()
      return await this.addJob(params, false, parentJobId)
    })
  }

  /** Serialize the idle check and recovery publication with all other job admissions. */
  static async withIdleQueue<T>(
    run: (add: typeof EmbedFileJob.addJob, ownership: AbortSignal) => Promise<T>
  ): Promise<T | null> {
    return await withKbDispatchLock(async (ownership) => {
      const queue = QueueService.getInstance().getQueue(this.queue)
      const counts = await queue.getJobCounts(...pendingStates)
      if (Object.values(counts).some((count) => count > 0) || (await queue.isPaused())) return null
      return await run((params) => this.addJob(params, true), ownership)
    })
  }

  private static async addJob(
    params: EmbedFileJobParams,
    queueWasIdle = false,
    parentJobId?: string
  ) {
    const queueService = QueueService.getInstance()
    const queue = queueService.getQueue(this.queue)
    const jobId = this.getJobId(params.filePath)
    const isContinuation = isContinuationBatch(params.batchOffset)
    const owner = await KbIndexGeneration.find(params.filePath)
    if (isContinuation && !params.runId) {
      throw new Error('A continuation batch requires its parent run ID.')
    }
    const runId = params.runId ?? randomUUID()

    const addOptions: NonNullable<Parameters<typeof queue.add>[2]> = {
      attempts: 1,
      removeOnComplete: { count: 50 }, // Keep last 50 completed jobs for history
      removeOnFail: { count: 20 }, // Keep last 20 failed jobs for debugging
    }
    // Each offset gets a distinct ID within this run. A stalled parent may be
    // picked up twice, but both attempts enqueue the same next batch. A new
    // indexing run receives a new run ID so retained old jobs cannot absorb it.
    if (!isContinuation) {
      addOptions.jobId = `${jobId}-${runId}`
      if (owner) {
        const current = await queue.getJob(owner.job_id)
        const state = await current?.getState()
        if (current && pendingStates.some((pending) => pending === state)) {
          return {
            job: current,
            created: false,
            jobId: owner.job_id,
            message: `Embedding job already exists for: ${params.fileName}`,
          }
        }
        if (current && (state === 'failed' || state === 'completed')) await current.remove()
      }
      const existing = await queue.getJob(jobId)
      // Older ZIM runs have no replacement reference. Their root can already
      // have been evicted, even though a continuation is still using the file.
      if (
        !queueWasIdle &&
        (!owner || params.replaceExisting || existing?.data?.status === 'batch_completed')
      ) {
        const pending = await queue.getJobs([...pendingStates])
        const ongoing = pending.find((candidate) => candidate.data.filePath === params.filePath)
        if (ongoing) {
          return {
            job: ongoing,
            created: false,
            jobId: ongoing.id ?? jobId,
            message: `Embedding job already exists for: ${params.fileName}`,
          }
        }
      }
      // A retained completed or failed root absorbs queue.add with the same
      // custom ID. Remove it before admitting a new indexing run.
      if (existing) {
        const state = await existing.getState()
        if (pendingStates.some((pending) => pending === state)) {
          // Genuinely in-flight — leave it alone.
          logger.info('[EmbedFileJob] Job already exists for file')
          return {
            job: existing,
            created: false,
            jobId,
            message: `Embedding job already exists for: ${params.fileName}`,
          }
        }
        await existing.remove()
        logger.info(`[EmbedFileJob] Removed stale ${state} embedding job before re-dispatch`)
      }
    } else {
      if (
        (owner && (owner.current_run !== runId || (parentJobId && owner.job_id !== parentJobId))) ||
        (params.trackedRun && !owner)
      ) {
        throw new Error('A newer indexing run owns this file.')
      }
      addOptions.jobId = continuationJobId(runId, params.batchOffset!)
    }

    const tracked = !isContinuation || !!owner
    // Workers check ownership under the same lock. If queue.add loses its reply
    // or SQL fails, an unauthorised job can only finish as superseded.
    const next = { current_run: runId, job_id: addOptions.jobId! }
    const job = await queue.add(
      this.key,
      {
        ...params,
        runId,
        ...(owner?.published_run ? { replaceExisting: true } : {}),
        ...(tracked ? { trackedRun: true } : {}),
      },
      addOptions
    )
    if (tracked) {
      if (owner) {
        const previous = KbIndexGeneration.query()
          .where('file_path', params.filePath)
          .where('job_id', owner.job_id)
        if (owner.current_run) previous.where('current_run', owner.current_run)
        else previous.whereNull('current_run')
        const changed = await previous.update(next)
        if (Number(changed[0]) !== 1)
          throw new Error('The indexing source owner changed during admission.')
      } else {
        await KbIndexGeneration.create({ file_path: params.filePath, ...next })
      }
    }

    const continuationLabel = isContinuation ? ` (continuation @ offset ${params.batchOffset})` : ''
    logger.info(`[EmbedFileJob] Dispatched embedding job${continuationLabel}`)

    return {
      job,
      created: true,
      jobId: job.id ?? jobId,
      message: `File queued for embedding: ${params.fileName}`,
    }
  }

  static async getStatus(filePath: string): Promise<{
    exists: boolean
    status?: string
    progress?: number
    chunks?: number
    error?: string
  }> {
    const job = await this.getByFilePath(filePath)

    if (!job) {
      return { exists: false }
    }

    const state = await job.getState()
    const data = job.data

    return {
      exists: true,
      status: data.status || state,
      progress: typeof job.progress === 'number' ? job.progress : undefined,
      chunks: data.chunks,
      error: data.error ? safeEmbedFailureReason(data.error) : undefined,
    }
  }
}
