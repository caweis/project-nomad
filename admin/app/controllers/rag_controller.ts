import { RagService } from '#services/rag_service'
import { EmbedFileJob } from '#jobs/embed_file_job'
import { inject } from '@adonisjs/core'
import type { HttpContext } from '@adonisjs/core/http'
import app from '@adonisjs/core/services/app'
import { randomBytes } from 'node:crypto'
import { sanitizeFilename } from '../utils/fs.js'
import { deleteFileSchema, embedFileSchema, estimateBatchSchema, getJobStatusSchema } from '#validators/rag'
import KbIngestState from '#models/kb_ingest_state'
import KbRatioRegistry from '#models/kb_ratio_registry'
import { basename } from 'node:path'
import logger from '@adonisjs/core/services/logger'
import { sanitizeCollectionName } from '../../constants/kb_collections.js'
import { parseCollectionActiveInput, parseFileActiveInput } from '../utils/kb_active.js'

@inject()
export default class RagController {
  constructor(private ragService: RagService) { }

  public async upload({ request, response }: HttpContext) {
    const uploadedFile = request.file('file')
    if (!uploadedFile) {
      return response.status(400).json({ error: 'No file uploaded' })
    }

    const collection = sanitizeCollectionName(request.input('collection', null))

    const randomSuffix = randomBytes(6).toString('hex')
    const sanitizedName = sanitizeFilename(uploadedFile.clientName)

    const fileName = `${sanitizedName}-${randomSuffix}.${uploadedFile.extname || 'txt'}`
    const fullPath = app.makePath(RagService.UPLOADS_STORAGE_PATH, fileName)

    // Discovery can see the final path as soon as the move completes.
    if (collection) await KbIngestState.getOrCreate(fullPath, collection)
    try {
      await uploadedFile.move(app.makePath(RagService.UPLOADS_STORAGE_PATH), { name: fileName })
    } catch (error) {
      if (collection) await KbIngestState.remove(fullPath)
      throw error
    }

    // Dispatch background job for embedding
    const result = await EmbedFileJob.dispatch({
      filePath: fullPath,
      fileName,
      ...(collection ? { collection } : {}),
    })

    return response.status(202).json({
      message: result.message,
      jobId: result.jobId,
      fileName,
      filePath: `/${RagService.UPLOADS_STORAGE_PATH}/${fileName}`,
      alreadyProcessing: !result.created,
      ...(collection ? { collection } : {}),
    })
  }

  public async getKnowledgeCollections({ response }: HttpContext) {
    const collections = await this.ragService.getKnowledgeCollections()
    return response.status(200).json({ collections })
  }

  public async updateFileCollection({ request, response }: HttpContext) {
    const source: string | null = request.input('source', null)
    // sanitizeCollectionName trims/lowercases/caps length, and returns null
    // for empty input — which doubles as "clear back to Uncategorized".
    const collection = sanitizeCollectionName(request.input('collection', null))

    if (!source) {
      return response.status(400).json({ error: 'source is required.' })
    }

    const result = await this.ragService.updateFileCollection(source, collection)
    if (!result.success) {
      return response.status(500).json({ error: result.message })
    }
    return response.status(200).json({ message: result.message })
  }

  /** Switch whether search may use one file (upstream f1624228). */
  public async setFileActive({ request, response }: HttpContext) {
    const input = parseFileActiveInput(request.input('source', null), request.input('active', null))
    if (!input.ok) {
      return response.status(400).json({ error: input.error })
    }

    const result = await this.ragService.setFileActive(input.value.source, input.value.active)
    if (!result.success) {
      return response
        .status(result.code === 'not_found' ? 404 : 500)
        .json({ error: result.message })
    }
    return response.status(200).json({ message: result.message })
  }

  /** Switch every file in a named collection in or out of search (upstream f1624228). */
  public async setKnowledgeCollectionActive({ request, response }: HttpContext) {
    // Type-checked before sanitizing: sanitizeCollectionName calls .trim(), and a
    // form-encoded collection[] arrives as an array.
    const input = parseCollectionActiveInput(
      request.input('collection', null),
      request.input('active', null)
    )
    if (!input.ok) {
      return response.status(400).json({ error: input.error })
    }
    const collection = sanitizeCollectionName(input.value.collection)
    if (!collection) {
      return response.status(400).json({ error: 'collection must be a collection name.' })
    }

    const result = await this.ragService.setKnowledgeCollectionActive(
      collection,
      input.value.active
    )
    if (!result.success) {
      return response.status(500).json({ error: result.message })
    }
    return response
      .status(200)
      .json({ message: result.message, affectedCount: result.affectedCount })
  }

  public async renameKnowledgeCollection({ request, response }: HttpContext) {
    const oldName = sanitizeCollectionName(request.input('oldName', null))
    const newName = sanitizeCollectionName(request.input('newName', null))

    if (!oldName || !newName) {
      return response.status(400).json({ error: 'oldName and newName are required.' })
    }

    const result = await this.ragService.renameKnowledgeCollection(oldName, newName)
    if (!result.success) {
      return response.status(500).json({ error: result.message })
    }
    return response.status(200).json({ message: result.message })
  }

  public async deleteKnowledgeCollection({ request, response }: HttpContext) {
    const name = sanitizeCollectionName(request.input('name', null))

    if (!name) {
      return response.status(400).json({ error: 'name is required.' })
    }

    const result = await this.ragService.deleteKnowledgeCollection(name)
    if (!result.success) {
      return response.status(500).json({ error: result.message })
    }
    return response.status(200).json({ message: result.message })
  }

  public async getActiveJobs({ response }: HttpContext) {
    const jobs = await EmbedFileJob.listActiveJobs()
    return response.status(200).json(jobs)
  }

  public async getJobStatus({ request, response }: HttpContext) {
    const reqData = await request.validateUsing(getJobStatusSchema)

    const fullPath = app.makePath(RagService.UPLOADS_STORAGE_PATH, reqData.filePath)
    const status = await EmbedFileJob.getStatus(fullPath)

    if (!status.exists) {
      return response.status(404).json({ error: 'Job not found for this file' })
    }

    return response.status(200).json(status)
  }

  public async getStoredFiles({ response }: HttpContext) {
    const files = await this.ragService.getStoredFiles()
    return response.status(200).json({ files })
  }

  public async deleteFile({ request, response }: HttpContext) {
    const { source } = await request.validateUsing(deleteFileSchema)
    const result = await this.ragService.deleteFileBySource(source)
    if (!result.success) {
      return response.status(500).json({ error: result.message })
    }
    return response.status(200).json({ message: result.message })
  }

  /** Per-file "Index" / re-embed action (RFC #883 §5). 202 on queue. */
  public async embedFile({ request, response }: HttpContext) {
    const { source, force } = await request.validateUsing(embedFileSchema)
    const result = await this.ragService.embedSingleFile(source, force ?? false)
    if (!result.success) {
      const status = {
        not_found: 404,
        inflight: 409,
        delete_failed: 500,
        dispatch_failed: 500,
      }[result.code ?? 'dispatch_failed']
      return response.status(status).json({ error: result.message, code: result.code })
    }
    return response.status(202).json({ message: result.message })
  }

  /** Embedding disk-cost estimate for a batch of files (RFC #883 §1). */
  public async estimateBatch({ request, response }: HttpContext) {
    const { files } = await request.validateUsing(estimateBatchSchema)
    // The registry matches on basename prefixes; if a caller passes a full path
    // (e.g. /app/storage/zim/wikipedia_en_simple_…), strip directories first so
    // patterns like `wikipedia_en_simple_` still match.
    const normalized = files.map((f) => ({
      filename: basename(f.filename),
      sizeBytes: f.sizeBytes,
    }))
    const result = await KbRatioRegistry.estimateBatch(normalized)
    return response.status(200).json(result)
  }

  public async scanAndSync({ response }: HttpContext) {
    try {
      const syncResult = await this.ragService.scanAndSyncStorage()
      return response.status(200).json(syncResult)
    } catch (error) {
      logger.error({ err: error }, '[RagController] Error scanning and syncing storage')
      return response.status(500).json({ error: 'Error scanning and syncing storage' })
    }
  }

  public async reembedAll(ctx: HttpContext) {
    if (ctx.request.body()?.confirmed !== true) {
      return ctx.response.status(422).json({ error: 'Confirm Re-embed all to continue.' })
    }
    return await this.runRecovery(ctx, 'reembed')
  }

  public async resetAndRebuild(ctx: HttpContext) {
    if (ctx.request.body()?.confirmation !== 'RESET') {
      return ctx.response
        .status(422)
        .json({ error: 'Type RESET to confirm the search index reset.' })
    }
    return await this.runRecovery(ctx, 'reset')
  }

  private async runRecovery({ response }: HttpContext, mode: 'reset' | 'reembed') {
    const controller = new AbortController()
    const cancel = () => controller.abort()
    response.response.once('close', cancel)
    if (response.response.destroyed) cancel()
    try {
      const result = await this.ragService.recoverIndex(mode, controller.signal)
      const codes = { queued: 202, busy: 409, failed: 503, cancelled: 409 }
      return response.status(codes[result.status]).json(result)
    } finally {
      response.response.off('close', cancel)
    }
  }
}
