import { QdrantClient } from '@qdrant/js-client-rest'
import { DockerService } from './docker_service.js'
import { inject } from '@adonisjs/core'
import logger from '@adonisjs/core/services/logger'
import { TokenChunker } from '@chonkiejs/core'
import sharp from 'sharp'
import { deleteFileIfExists, determineFileType, getFile, getFileStatsIfExists, listDirectoryContentsRecursive, ZIM_STORAGE_PATH } from '../utils/fs.js'
import { computeHeadingBoost, sanitizeVectorText, toRetrievedChunk } from '../utils/rag_context.js'
import { stableVectorPointId, STABLE_VECTOR_ID_SCHEME } from '../../util/embed_jobs.js'
import { applyRelevanceFloor } from '../utils/rag_relevance.js'
import { decideScanAction, type IngestPolicy } from '../utils/kb_ingest_decision.js'
import { decideOrphans } from '../utils/kb_orphan_decision.js'
import {
  discoverRecoveryFiles,
  KbRecoveryStorageError,
  shouldRecoverFile,
} from '../utils/kb_recovery_files.js'
import {
  collectionActiveMessage,
  effectiveActive,
  fileActiveMessage,
  searchFilter,
} from '../utils/kb_active.js'
import KbIngestState from '#models/kb_ingest_state'
import KbIndexGeneration from '#models/kb_index_generation'
import { withKbDispatchLock } from '../utils/kb_dispatch_lock.js'
import InstalledResource from '#models/installed_resource'
import { CollectionManifestService } from './collection_manifest_service.js'
import type { ZimCategoriesSpec } from '../../types/collections.js'
import { PDFParse } from 'pdf-parse'
import { createWorker } from 'tesseract.js'
import { fromBuffer } from 'pdf2pic'
import mammoth from 'mammoth'
import { OllamaService } from './ollama_service.js'
import { SERVICE_NAMES } from '../../constants/service_names.js'
import { removeStopwords } from 'stopword'
import { join, relative, resolve, sep } from 'node:path'
import KVStore from '#models/kv_store'
import { ZIMExtractionService } from './zim_extraction_service.js'
import { ZIM_BATCH_SIZE } from '../../constants/zim_extraction.js'
import { hasMoreArticleBatches } from '../utils/zim_batch_decision.js'
import { UnrecoverableError } from 'bullmq'
import { decideContentReindex, type ReindexOutcome } from '../utils/content_reindex_decision.js'
import {
  KbRecoveryMode,
  KbRecoveryResult,
  ProcessAndEmbedFileResponse,
  ProcessZIMFileResponse,
  RAGResult,
  RerankedRAGResult,
  StoredFileInfo,
} from '../../types/rag.js'
import type { KbIngestStateValue } from '../../types/kb_ingest_state.js'

@inject()
export class RagService {
  private qdrant: QdrantClient | null = null
  private qdrantInitPromise: Promise<void> | null = null
  private embeddingModelVerified = false
  // Collections already verified by this instance (created + payload indexes in
  // place). Skips the getCollections/createPayloadIndex round-trips that otherwise
  // run on every embed call — ~45% of per-document Qdrant time on large ingestions
  // per upstream #1129. Instances are per-request/per-job in this fork (EmbedFileJob
  // news one up per job), so staleness is bounded by the instance lifetime: if
  // Qdrant restarts mid-job the next upsert fails and the retried job re-verifies
  // with a fresh instance. (Ports upstream #1135.)
  private ensuredCollections = new Set<string>()
  public static UPLOADS_STORAGE_PATH = 'storage/kb_uploads'
  public static CONTENT_COLLECTION_NAME = 'nomad_knowledge_base'
  // Upper bound on distinct sources returned by Qdrant's facet API. Real
  // NOMADs cap out at a few hundred ZIM files + uploaded PDFs; 10k leaves
  // generous headroom without paying the cost of an unbounded request.
  // (Forward-port of upstream 97c65cc.)
  public static FACET_SOURCE_LIMIT = 10_000
  public static EMBEDDING_MODEL = 'nomic-embed-text:v1.5'
  public static EMBEDDING_DIMENSION = 768 // Nomic Embed Text v1.5 dimension is 768
  public static MODEL_CONTEXT_LENGTH = 2048 // nomic-embed-text has 2K token context
  // Tighter than the model's nominal 2048 context to leave room for tokenizer
  // variance. Empirically, char-based estimates undercount on dense content
  // (HTML, German, code-heavy text) where chars/token can drop below 3 — we
  // hit "the input length exceeds the context length" 400 errors from Ollama
  // when MAX_SAFE_TOKENS was 1800 + CHAR_TO_TOKEN_RATIO was 3. Pulling both
  // tighter (1400 cap, 2.5 ratio) trades ~20% chunk content for reliable
  // embedding success across non-English and structured-data ZIMs.
  public static MAX_SAFE_TOKENS = 1400 // Leave generous buffer for prefix + tokenization variance
  public static TARGET_TOKENS_PER_CHUNK = 1700 // Target 1700 tokens per chunk for embedding
  public static PREFIX_TOKEN_BUDGET = 10 // Reserve ~10 tokens for prefixes
  public static CHAR_TO_TOKEN_RATIO = 2.5 // Conservative chars/token — undercounting causes context overruns
  // Nomic Embed Text v1.5 uses task-specific prefixes for optimal performance
  public static SEARCH_DOCUMENT_PREFIX = 'search_document: '
  public static SEARCH_QUERY_PREFIX = 'search_query: '
  public static EMBEDDING_BATCH_SIZE = 8 // Conservative batch size for low-end hardware

  constructor(
    private dockerService: DockerService,
    private ollamaService: OllamaService
  ) { }

  private async _initializeQdrantClient() {
    if (!this.qdrantInitPromise) {
      this.qdrantInitPromise = (async () => {
        const qdrantUrl = await this.dockerService.getServiceURL(SERVICE_NAMES.QDRANT)
        if (!qdrantUrl) {
          throw new Error('Qdrant service is not installed or running.')
        }
        this.qdrant = new QdrantClient({ url: qdrantUrl })
      })()
    }
    return this.qdrantInitPromise
  }

  private async _ensureDependencies() {
    if (!this.qdrant) {
      await this._initializeQdrantClient()
    }
  }

  public async checkQdrantHealth(): Promise<boolean> {
    try {
      await this._ensureDependencies()
      await this.qdrant!.getCollections()
      return true
    } catch {
      this.qdrant = null
      this.qdrantInitPromise = null
      this.ensuredCollections.clear()
      return false
    }
  }

  private async _ensureCollection(
    collectionName: string,
    dimensions: number = RagService.EMBEDDING_DIMENSION
  ) {
    try {
      await this._ensureDependencies()

      if (this.ensuredCollections.has(collectionName)) {
        return
      }

      const collections = await this.qdrant!.getCollections()
      const collectionExists = collections.collections.some((col) => col.name === collectionName)

      if (!collectionExists) {
        try {
          await this.qdrant!.createCollection(collectionName, {
            vectors: { size: dimensions, distance: 'Cosine' },
          })
        } catch (error) {
          // A concurrent search can recreate the collection during a reset.
          if (!(error instanceof Error && 'status' in error && error.status === 409)) throw error
        }
      }

      // Create payload indexes for faster filtering (idempotent — Qdrant ignores duplicates)
      await this.qdrant!.createPayloadIndex(collectionName, {
        field_name: 'source',
        field_schema: 'keyword',
        wait: true,
      })
      await this.qdrant!.createPayloadIndex(collectionName, {
        field_name: 'kb_generation',
        field_schema: 'keyword',
      })
      await this.qdrant!.createPayloadIndex(collectionName, {
        field_name: 'content_type',
        field_schema: 'keyword',
      })
      // KB subject tag (upstream #1063) — a payload FIELD named 'collection',
      // not to be confused with the Qdrant collection itself.
      await this.qdrant!.createPayloadIndex(collectionName, {
        field_name: 'collection',
        field_schema: 'keyword',
        wait: true,
      })
      // The per-file search switch (upstream f1624228); see utils/kb_active.ts.
      await this.qdrant!.createPayloadIndex(collectionName, {
        field_name: 'active',
        field_schema: 'bool',
      })

      // Stamp `active: true` on points written before the field existed.
      // `is_empty` limits it to points never set, so running it on every start
      // can never undo a user's switch-off. Search does not depend on it, since
      // the filter leaves out false rather than requiring true. So, unlike
      // upstream, it is not waited on: the first time it runs it touches every
      // point, and on a large index the first search after the upgrade should
      // not stand behind that.
      await this.qdrant!.setPayload(collectionName, {
        payload: { active: true },
        filter: { must: [{ is_empty: { key: 'active' } }] },
        wait: false,
      })

      // Only memoize after every step succeeded, so a partial failure is retried
      this.ensuredCollections.add(collectionName)
    } catch (error) {
      logger.error('Error ensuring Qdrant collection')
      throw error
    }
  }

  /**
   * Estimates token count for text. This is a conservative approximation:
   * - English text: ~1 token per 3 characters
   * - Adds buffer for special characters and tokenization variance
   *
   * Note: This is approximate and realistic english
   * tokenization is ~4 chars/token, but we use 3 here to be safe.
   * Actual tokenization may differ, but being
   * conservative prevents context length errors.
   */
  private estimateTokenCount(text: string): number {
    // This accounts for special characters, numbers, and punctuation
    return Math.ceil(text.length / RagService.CHAR_TO_TOKEN_RATIO)
  }

  /**
   * Truncates text to fit within token limit, preserving word boundaries.
   * Ensures the text + prefix won't exceed the model's context window.
   */
  private truncateToTokenLimit(text: string, maxTokens: number): string {
    const estimatedTokens = this.estimateTokenCount(text)

    if (estimatedTokens <= maxTokens) {
      return text
    }

    // Calculate how many characters we can keep using our ratio
    const maxChars = Math.floor(maxTokens * RagService.CHAR_TO_TOKEN_RATIO)

    // Truncate at word boundary
    let truncated = text.substring(0, maxChars)
    const lastSpace = truncated.lastIndexOf(' ')

    if (lastSpace > maxChars * 0.8) {
      // If we found a space in the last 20%, use it
      truncated = truncated.substring(0, lastSpace)
    }

    logger.warn(
      `[RAG] Truncated text from ${text.length} to ${truncated.length} chars (est. ${estimatedTokens} → ${this.estimateTokenCount(truncated)} tokens)`
    )

    return truncated
  }

  /**
   * Preprocesses a query to improve retrieval by expanding it with context.
   * This helps match documents even when using different terminology.
   * TODO: We could probably move this to a separate QueryPreprocessor class if it grows more complex, but for now it's manageable here.
   */
  private static QUERY_EXPANSION_DICTIONARY: Record<string, string> = {
    'bob': 'bug out bag',
    'bov': 'bug out vehicle',
    'bol': 'bug out location',
    'edc': 'every day carry',
    'mre': 'meal ready to eat',
    'shtf': 'shit hits the fan',
    'teotwawki': 'the end of the world as we know it',
    'opsec': 'operational security',
    'ifak': 'individual first aid kit',
    'ghb': 'get home bag',
    'ghi': 'get home in',
    'wrol': 'without rule of law',
    'emp': 'electromagnetic pulse',
    'ham': 'ham amateur radio',
    'nbr': 'nuclear biological radiological',
    'cbrn': 'chemical biological radiological nuclear',
    'sar': 'search and rescue',
    'comms': 'communications radio',
    'fifo': 'first in first out',
    'mylar': 'mylar bag food storage',
    'paracord': 'paracord 550 cord',
    'ferro': 'ferro rod fire starter',
    'bivvy': 'bivvy bivy emergency shelter',
    'bdu': 'battle dress uniform',
    'gmrs': 'general mobile radio service',
    'frs': 'family radio service',
    'nbc': 'nuclear biological chemical',
  }

  private preprocessQuery(query: string): string {
    let expanded = query.trim()

    // Expand known domain abbreviations/acronyms
    const words = expanded.toLowerCase().split(/\s+/)
    const expansions: string[] = []

    for (const word of words) {
      const cleaned = word.replace(/[^\w]/g, '')
      if (RagService.QUERY_EXPANSION_DICTIONARY[cleaned]) {
        expansions.push(RagService.QUERY_EXPANSION_DICTIONARY[cleaned])
      }
    }

    if (expansions.length > 0) {
      expanded = `${expanded} ${expansions.join(' ')}`
      logger.debug('[RAG] Query expanded with domain terms')
    }

    return expanded
  }

  /**
   * Extract keywords from query for hybrid search
   */
  private extractKeywords(query: string): string[] {
    const split = query.split(' ')
    const noStopWords = removeStopwords(split)

    // Future: This is basic normalization, could be improved with stemming/lemmatization later
    const keywords = noStopWords
      .map((word) => word.replace(/[^\w]/g, '').toLowerCase())
      .filter((word) => word.length > 2)

    return [...new Set(keywords)]
  }

  public async embedAndStoreText(
    text: string,
    metadata: Record<string, any> = {},
    onProgress?: (percent: number) => Promise<void>,
    pointScope: string = 'file'
  ): Promise<{ chunks: number } | null> {
    try {
      await this._ensureCollection(
        RagService.CONTENT_COLLECTION_NAME,
        RagService.EMBEDDING_DIMENSION
      )

      if (!this.embeddingModelVerified) {
        const allModels = await this.ollamaService.getModels(true)
        const embeddingModel = allModels.find((model) => model.name === RagService.EMBEDDING_MODEL)

        if (!embeddingModel) {
          try {
            const downloadResult = await this.ollamaService.downloadModel(RagService.EMBEDDING_MODEL)
            if (!downloadResult.success) {
              throw new Error(downloadResult.message || 'Unknown error during model download')
            }
          } catch (modelError) {
            logger.error(
              `[RAG] Embedding model ${RagService.EMBEDDING_MODEL} not found locally and failed to download:`,
              modelError
            )
            this.embeddingModelVerified = false
            return null
          }
        }
        this.embeddingModelVerified = true
      }

      // TokenChunker uses character-based tokenization (1 char = 1 token)
      // We need to convert our embedding model's token counts to character counts
      // since nomic-embed-text tokenizer uses ~3 chars per token
      const targetCharsPerChunk = Math.floor(RagService.TARGET_TOKENS_PER_CHUNK * RagService.CHAR_TO_TOKEN_RATIO)
      const overlapChars = Math.floor(150 * RagService.CHAR_TO_TOKEN_RATIO)

      const chunker = await TokenChunker.create({
        chunkSize: targetCharsPerChunk,
        chunkOverlap: overlapChars,
      })

      const chunkResults = await chunker.chunk(text)

      if (!chunkResults || chunkResults.length === 0) {
        throw new Error('No text chunks generated for embedding.')
      }

      // Extract text from chunk results
      const chunks = chunkResults.map((chunk) => chunk.text)

      const ollamaClient = await this.ollamaService.getClient()

      // Prepare all chunk texts with prefix and truncation
      const prefixedChunks: string[] = []
      for (let i = 0; i < chunks.length; i++) {
        let chunkText = chunks[i]

        // Final safety check: ensure chunk + prefix fits
        const prefixText = RagService.SEARCH_DOCUMENT_PREFIX
        const withPrefix = prefixText + chunkText
        const estimatedTokens = this.estimateTokenCount(withPrefix)

        if (estimatedTokens > RagService.MAX_SAFE_TOKENS) {
          const prefixTokens = this.estimateTokenCount(prefixText)
          const maxTokensForText = RagService.MAX_SAFE_TOKENS - prefixTokens
          logger.warn(
            `[RAG] Chunk ${i} estimated at ${estimatedTokens} tokens (${chunkText.length} chars), truncating to ${maxTokensForText} tokens`
          )
          chunkText = this.truncateToTokenLimit(chunkText, maxTokensForText)
        }

        prefixedChunks.push(RagService.SEARCH_DOCUMENT_PREFIX + chunkText)
      }

      // Batch embed chunks for performance. Track per-chunk success so we
      // can skip failed batches without taking down the whole job — earlier
      // behavior was that one over-context batch threw, BullMQ retried the
      // entire job 30x with 60s fixed backoff, starved the worker for 30
      // minutes per file, and ultimately failed. Now we log + skip and ship
      // whatever embeddings succeeded; missing chunks reduce RAG recall on
      // that document but don't break ingest for the other 99 documents in
      // the batch.
      const embeddings: number[][] = []
      const successfulChunkIndices: number[] = []
      const batchSize = RagService.EMBEDDING_BATCH_SIZE
      const totalBatches = Math.ceil(prefixedChunks.length / batchSize)
      let failedBatches = 0

      for (let batchIdx = 0; batchIdx < totalBatches; batchIdx++) {
        const batchStart = batchIdx * batchSize
        const batch = prefixedChunks.slice(batchStart, batchStart + batchSize)

        logger.debug(`[RAG] Embedding batch ${batchIdx + 1}/${totalBatches} (${batch.length} chunks)`)

        try {
          const response = await ollamaClient.embed({
            model: RagService.EMBEDDING_MODEL,
            input: batch,
          })

          embeddings.push(...response.embeddings)
          for (let j = 0; j < batch.length; j++) {
            successfulChunkIndices.push(batchStart + j)
          }
        } catch {
          // Specific 400 "input length exceeds context length" is the common
          // case here; also handle network errors, model-not-loaded, etc.
          // gracefully so a single problematic batch doesn't blow up ingest.
          failedBatches++
          logger.warn(
            `[RAG] Embedding batch ${batchIdx + 1}/${totalBatches} failed; skipping ${batch.length} chunks`
          )
        }

        if (onProgress) {
          const progress = ((batchStart + batch.length) / prefixedChunks.length) * 100
          await onProgress(progress)
        }
      }

      if (failedBatches > 0) {
        logger.warn(
          `[RAG] ${failedBatches}/${totalBatches} batches failed; embedded ${successfulChunkIndices.length}/${prefixedChunks.length} chunks. Continuing with partial ingest.`
        )
      }

      // If every batch failed, surface the failure to the caller rather
      // than silently shipping zero embeddings.
      if (embeddings.length === 0 && prefixedChunks.length > 0) {
        throw new Error(
          `All ${totalBatches} embedding batches failed — see prior warnings. Job aborted.`
        )
      }

      if (metadata.embedding_run && embeddings.length !== chunks.length) {
        throw new Error('Some replacement embeddings were unavailable.')
      }
      const timestamp = Date.now()

      // Every chunk in this call shares one source, so sanitize it once.
      const source = typeof metadata.source === 'string' ? metadata.source : 'unknown'
      const sanitizedSource = sanitizeVectorText(source)

      // Carry the file's search switch onto the new points, so re-indexing a file
      // that was switched off (a retry, a forced re-embed, a replaced file) does
      // not quietly switch it back on (upstream f1624228). Read here, after the
      // slow embedding step, to keep it as close to the write as it can be.
      const policy = await this.sourcePolicy(source)
      const active = policy.active
      if (metadata.kb_generation) metadata.collection = policy.collection

      // Iterate over successfully-embedded chunks only. successfulChunkIndices
      // is parallel to embeddings[] (both built in lockstep during the batch
      // loop), so embeddings[position] is the vector for chunks[origIndex].
      // This is the change from the older chunks.map((_, index) => ...) which
      // mis-indexed embeddings[] whenever a batch was skipped.
      const points = successfulChunkIndices.map((origIndex, position) => {
        const chunkText = chunks[origIndex]
        // Sanitize text to prevent JSON encoding errors
        const sanitizedText = sanitizeVectorText(chunkText)

        // Extract keywords from content
        const contentKeywords = this.extractKeywords(sanitizedText)

        // For ZIM content, also extract keywords from structural metadata
        let structuralKeywords: string[] = []
        if (metadata.full_title) {
          structuralKeywords = this.extractKeywords(metadata.full_title as string)
        } else if (metadata.article_title) {
          structuralKeywords = this.extractKeywords(metadata.article_title as string)
        }

        // Combine and dedup keywords
        const allKeywords = [...new Set([...structuralKeywords, ...contentKeywords])]

        logger.debug(`[RAG] Extracted ${allKeywords.length} keywords for chunk ${origIndex}`)
        if (structuralKeywords.length > 0) {
          logger.debug(`[RAG]   - Structural: ${structuralKeywords.length}, content: ${contentKeywords.length}`)
        }

        return {
          // A stalled job can run twice. Qdrant upsert then replaces the same
          // chunk, while other articles/sections keep distinct scopes.
          id: stableVectorPointId(
            sanitizedSource,
            metadata.kb_generation ? `${metadata.kb_generation}:${pointScope}` : pointScope,
            origIndex
          ),
          vector: embeddings[position],
          payload: {
            ...metadata,
            point_id_scheme: STABLE_VECTOR_ID_SCHEME,
            text: sanitizedText,
            chunk_index: origIndex,
            total_chunks: chunks.length,
            keywords: allKeywords.join(' '), // store as space-separated string for text search
            char_count: sanitizedText.length,
            created_at: timestamp,
            source: sanitizedSource,
            active,
          },
        }
      })

      await this.qdrant!.upsert(RagService.CONTENT_COLLECTION_NAME, {
        points,
        ...(metadata.kb_generation ? { wait: true } : {}),
      })

      // The switch may have moved while these points were being written, and the
      // switch's own update can only reach points that already existed. Read it
      // again and correct these few if so. setFileActive writes the row before
      // the points, so whichever order the two land in, the file ends up as the
      // row says.
      if (points.length > 0) {
        const latest = await this.sourcePolicy(source)
        const activeNow = latest.active
        const collectionNow = metadata.kb_generation ? latest.collection : metadata.collection
        if (activeNow !== active || collectionNow !== metadata.collection) {
          await this.qdrant!.setPayload(RagService.CONTENT_COLLECTION_NAME, {
            payload: {
              active: activeNow,
              ...(metadata.kb_generation ? { collection: collectionNow } : {}),
            },
            points: points.map((point) => point.id),
          })
        }
      }

      logger.debug(`[RAG] Successfully embedded and stored ${points.length}/${chunks.length} chunks`)
      return { chunks: points.length }
    } catch {
      logger.error('[RAG] Error embedding text')
      return null
    }
  }

  private async preprocessImage(filebuffer: Buffer): Promise<Buffer> {
    return await sharp(filebuffer)
      .grayscale()
      .normalize()
      .sharpen()
      .resize({ width: 2000, fit: 'inside' })
      .toBuffer()
  }

  private async convertPDFtoImages(filebuffer: Buffer): Promise<Buffer[]> {
    const converted = await fromBuffer(filebuffer, {
      quality: 50,
      density: 200,
      format: 'png',
    }).bulk(-1, {
      responseType: 'buffer',
    })
    return converted.filter((res) => res.buffer).map((res) => res.buffer!)
  }

  private async extractPDFText(filebuffer: Buffer): Promise<string> {
    const parser = new PDFParse({ data: filebuffer })
    const data = await parser.getText()
    await parser.destroy()
    return data.text
  }

  private async extractTXTText(filebuffer: Buffer): Promise<string> {
    return filebuffer.toString('utf-8')
  }

  /**
   * Extract text from a DOCX file using mammoth. DOCX is a ZIP-based XML format,
   * so raw-text extraction (extractTXTText) would return garbage — mammoth parses
   * the document XML and returns clean plain text. Ported from upstream #1100.
   */
  private async processDocxFile(fileBuffer: Buffer): Promise<string> {
    const { value: text } = await mammoth.extractRawText({ buffer: fileBuffer })
    return text
  }

  private async extractImageText(filebuffer: Buffer): Promise<string> {
    const worker = await createWorker('eng')
    const result = await worker.recognize(filebuffer)
    await worker.terminate()
    return result.data.text
  }

  private async processImageFile(fileBuffer: Buffer): Promise<string> {
    const preprocessedBuffer = await this.preprocessImage(fileBuffer)
    return await this.extractImageText(preprocessedBuffer)
  }

  /**
   * Will process the PDF and attempt to extract text.
   * If the extracted text is minimal, it will fallback to OCR on each page.
   */
  private async processPDFFile(fileBuffer: Buffer): Promise<string> {
    let extractedText = await this.extractPDFText(fileBuffer)

    // Check if there was no extracted text or it was very minimal
    if (!extractedText || extractedText.trim().length < 100) {
      logger.debug('[RAG] PDF text extraction minimal, attempting OCR on pages')
      // Convert PDF pages to images for OCR if text extraction was poor
      const imageBuffers = await this.convertPDFtoImages(fileBuffer)
      extractedText = ''

      for (const imgBuffer of imageBuffers) {
        const preprocessedImg = await this.preprocessImage(imgBuffer)
        const pageText = await this.extractImageText(preprocessedImg)
        extractedText += pageText + '\n'
      }
    }

    return extractedText
  }

  /**
   * Process a ZIM file: extract content with metadata and embed each chunk.
   * Returns early with complete result since ZIM processing is self-contained.
   * Supports batch processing to prevent lock timeouts on large ZIM files.
   */
  private async processZIMFile(
    filepath: string,
    deleteAfterEmbedding: boolean,
    batchOffset?: number,
    onProgress?: (percent: number) => Promise<void>,
    collection?: string,
    resumeAtDirent?: number,
    replacementRun?: string,
    generation: string | undefined = replacementRun
  ): Promise<ProcessZIMFileResponse> {
    const zimExtractionService = new ZIMExtractionService()

    // Process in batches to avoid lock timeout
    const startOffset = batchOffset || 0

    logger.info(
      `[RAG] Extracting ZIM content (batch: offset=${startOffset}, size=${ZIM_BATCH_SIZE})`
    )

    const {
      chunks: zimChunks,
      articlesProcessed,
      resumeAtDirent: nextResumeAtDirent,
    } = await zimExtractionService.extractZIMContent(filepath, {
      startOffset,
      batchSize: ZIM_BATCH_SIZE,
      resumeAtDirent,
    })

    logger.info(
      `[RAG] Extracted ${zimChunks.length} chunks from ZIM file with enhanced metadata`
    )

    // Process each chunk individually with its metadata
    let totalChunks = 0
    for (let i = 0; i < zimChunks.length; i++) {
      const zimChunk = zimChunks[i]
      const result = await this.embedAndStoreText(zimChunk.text, {
        source: filepath,
          ...(replacementRun ? { embedding_run: replacementRun } : {}),
          ...(generation ? { kb_generation: generation } : {}),
          content_type: 'zim_article',
          // Without this the ZIM path writes points with no `collection` at all, so
          // getKnowledgeCollections() (which facets on it) never sees them.
          ...(collection ? { collection } : {}),

          // Article-level context
          article_title: zimChunk.articleTitle,
          article_path: zimChunk.articlePath,

          // Section-level context
          section_title: zimChunk.sectionTitle,
          full_title: zimChunk.fullTitle,
          hierarchy: zimChunk.hierarchy,
          section_level: zimChunk.sectionLevel,

          // Use the same document ID for all chunks from the same article for grouping in search results
          document_id: zimChunk.documentId,

          // Archive metadata
          archive_title: zimChunk.archiveMetadata.title,
          archive_creator: zimChunk.archiveMetadata.creator,
          archive_publisher: zimChunk.archiveMetadata.publisher,
          archive_date: zimChunk.archiveMetadata.date,
          archive_language: zimChunk.archiveMetadata.language,
          archive_description: zimChunk.archiveMetadata.description,

          // Extraction metadata - not overly relevant for search, but could be useful for debugging and future features...
          extraction_strategy: zimChunk.strategy,
        },
        undefined,
        `zim:${startOffset}:${i}`
      )

      if (result) {
        totalChunks += result.chunks
      } else if (replacementRun) {
        throw new Error('A replacement passage could not be indexed.')
      }

      if (onProgress) {
        await onProgress(((i + 1) / zimChunks.length) * 100)
      }
    }

    // Gate the continuation on articles the extractor CONSUMED, not on articles
    // that produced chunks. Articles whose text is empty after cleaning (redirect
    // stubs, category pages, media and PDF wrappers) contribute no documentIds,
    // so a chunk-derived count read a normal sparse batch as the end of the
    // archive and silently abandoned the rest of the file. See
    // zim_batch_decision.ts; ported from upstream 1933f8ee.
    const articlesWithContent = new Set(zimChunks.map((c) => c.documentId)).size
    const hasMoreBatches = hasMoreArticleBatches({ articlesProcessed, batchSize: ZIM_BATCH_SIZE })

    logger.info(
      `[RAG] Successfully embedded ${totalChunks} total chunks from ${articlesWithContent}/${articlesProcessed} articles (hasMore: ${hasMoreBatches})`
    )

    // Only delete the file when:
    // 1. deleteAfterEmbedding is true (caller wants deletion)
    // 2. No more batches remain (this is the final batch)
    // This prevents race conditions where early batches complete after later ones
    const shouldDelete = deleteAfterEmbedding && !hasMoreBatches
    if (shouldDelete) {
      logger.info('[RAG] Final batch complete, deleting ZIM file')
      await deleteFileIfExists(filepath)
    } else if (!hasMoreBatches) {
      logger.info(`[RAG] Final batch complete, but file deletion was not requested`)
    }

    return {
      success: true,
      message: hasMoreBatches
        ? 'ZIM batch processed successfully. More batches remain.'
        : 'ZIM file processed and embedded successfully with enhanced metadata.',
      chunks: totalChunks,
      hasMoreBatches,
      // MUST be the consumed count: EmbedFileJob advances the next batch's
      // offset by this value. The content-bearing count re-read the overlap on
      // every sparse batch, and a batch with no text at all would have
      // advanced by zero and re-run the same window.
      articlesProcessed,
      resumeAtDirent: nextResumeAtDirent,
    }
  }

  private async processTextFile(fileBuffer: Buffer): Promise<string> {
    return await this.extractTXTText(fileBuffer)
  }

  private async embedTextAndCleanup(
    extractedText: string,
    filepath: string,
    deleteAfterEmbedding: boolean = false,
    onProgress?: (percent: number) => Promise<void>,
    collection?: string,
    replacementRun?: string,
    generation: string | undefined = replacementRun
  ): Promise<{ success: boolean; message: string; chunks?: number }> {
    if (!extractedText || extractedText.trim().length === 0) {
      return { success: false, message: 'Process completed successfully, but no text was found to embed.' }
    }

    const embedResult = await this.embedAndStoreText(extractedText, {
      source: filepath,
        ...(replacementRun ? { embedding_run: replacementRun } : {}),
        ...(generation ? { kb_generation: generation } : {}),
        ...(collection ? { collection } : {}),
      },
      onProgress
    )

    if (!embedResult) {
      return { success: false, message: 'Failed to embed and store the extracted text.' }
    }

    if (deleteAfterEmbedding) {
      logger.info('[RAG] Embedding complete, deleting uploaded file')
      await deleteFileIfExists(filepath)
    }

    return {
      success: true,
      message: 'File processed and embedded successfully.',
      chunks: embedResult.chunks,
    }
  }

  /**
   * Main pipeline to process and embed an uploaded file into the RAG knowledge base.
   * This includes text extraction, chunking, embedding, and storing in Qdrant.
   * 
   * Orchestrates file type detection and delegates to specialized processors.
   * For ZIM files, supports batch processing via batchOffset parameter.
   */
  public async processAndEmbedFile(
    filepath: string,
    deleteAfterEmbedding: boolean = false,
    batchOffset?: number,
    onProgress?: (percent: number) => Promise<void>,
    collection?: string,
    resumeAtDirent?: number,
    replacementRun?: string,
    generation: string | undefined = replacementRun
  ): Promise<ProcessAndEmbedFileResponse> {
    try {
      // Partial downloads stage as `<name>.zim.tmp` until the atomic rename to
      // `.zim` on completion (utils/downloads.ts). If one is ever scanned or
      // enqueued mid-download, skip it as a benign no-op — failing it as
      // "Unsupported file type" leaves a scary failure record that retries on every
      // sync. Return before any processing or deletion so the in-progress download
      // is left untouched; the completed `.zim` is picked up on the next pass.
      if (filepath.endsWith('.tmp')) {
        logger.debug('[RAG] Skipping partial download (not yet complete)')
        return { success: true, message: 'Skipped partial download (still in progress).' }
      }

      const fileType = determineFileType(filepath)
      logger.debug(`[RAG] Processing file (detected type: ${fileType})`)

      if (fileType === 'unknown') {
        return { success: false, message: 'Unsupported file type.' }
      }

      // Read file buffer (not needed for ZIM as it reads directly)
      const fileBuffer = fileType !== 'zim' ? await getFile(filepath, 'buffer') : null
      if (fileType !== 'zim' && !fileBuffer) {
        return { success: false, message: 'Failed to read the uploaded file.' }
      }

      // Process based on file type
      // ZIM files are handled specially since they have their own embedding workflow
      if (fileType === 'zim') {
        return await this.processZIMFile(
          filepath,
          deleteAfterEmbedding,
          batchOffset,
          onProgress,
          collection,
          resumeAtDirent,
          replacementRun,
          generation
        )
      }

      // Extract text based on file type
      // Report ~10% when extraction begins; actual embedding progress follows via callback
      if (onProgress) await onProgress(10)
      let extractedText: string
      switch (fileType) {
        case 'image':
          extractedText = await this.processImageFile(fileBuffer!)
          break
        case 'pdf':
          extractedText = await this.processPDFFile(fileBuffer!)
          break
        case 'docx':
          extractedText = await this.processDocxFile(fileBuffer!)
          break
        case 'text':
        default:
          extractedText = await this.processTextFile(fileBuffer!)
          break
      }

      // Extraction done — scale remaining embedding progress from 15% to 100%
      if (onProgress) await onProgress(15)
      const scaledProgress = onProgress
        ? (p: number) => onProgress(15 + p * 0.85)
        : undefined

      // Embed extracted text and cleanup
      return await this.embedTextAndCleanup(
        extractedText,
        filepath,
        deleteAfterEmbedding,
        scaledProgress,
        collection,
        replacementRun,
        generation
      )
    } catch (error) {
      logger.error('[RAG] Error processing and embedding file')
      // A saved cursor beyond the archive cannot recover on retry. Let the
      // job retain that classification while sanitizing its persisted error.
      if (error instanceof UnrecoverableError) throw error
      return { success: false, message: 'Error processing and embedding file.' }
    }
  }

  /**
   * Search for documents similar to the query text in the Qdrant knowledge base.
   * Uses a hybrid approach combining semantic similarity and keyword matching.
   * Implements adaptive thresholds and result reranking for optimal retrieval.
   * @param query - The search query text
   * @param limit - Maximum number of results to return (default: 5)
   * @param scoreThreshold - Minimum similarity score threshold (default: 0.3, much lower than before)
   * @param minFinalScore - Minimum post-rerank score (0 keeps legacy callers unchanged)
   * @returns Array of relevant text chunks with their scores
   */
  public async searchSimilarDocuments(
    query: string,
    limit: number = 5,
    scoreThreshold: number = 0.3, // Lower default threshold - was 0.7, now 0.3
    collection?: string,
    minFinalScore: number = 0
  ): Promise<Array<{ text: string; score: number; metadata?: Record<string, any> }>> {
    try {
      logger.debug('[RAG] Starting similarity search')

      await this._ensureCollection(
        RagService.CONTENT_COLLECTION_NAME,
        RagService.EMBEDDING_DIMENSION
      )

      // Check if collection has any points
      const collectionInfo = await this.qdrant!.getCollection(RagService.CONTENT_COLLECTION_NAME)
      const pointCount = collectionInfo.points_count || 0
      logger.debug(`[RAG] Knowledge base contains ${pointCount} document chunks`)

      if (pointCount === 0) {
        logger.debug('[RAG] Knowledge base is empty. Could not perform search.')
        return []
      }

      if (!this.embeddingModelVerified) {
        const allModels = await this.ollamaService.getModels(true)
        const embeddingModel = allModels.find((model) => model.name === RagService.EMBEDDING_MODEL)

        if (!embeddingModel) {
          logger.warn(
            `[RAG] ${RagService.EMBEDDING_MODEL} not found. Cannot perform similarity search.`
          )
          this.embeddingModelVerified = false
          return []
        }
        this.embeddingModelVerified = true
      }

      // Preprocess query for better matching
      const processedQuery = this.preprocessQuery(query)
      const keywords = this.extractKeywords(processedQuery)
      logger.debug(`[RAG] Extracted ${keywords.length} query keywords`)

      // Generate embedding for the query with search_query prefix
      const ollamaClient = await this.ollamaService.getClient()

      // Ensure query doesn't exceed token limit
      const prefixTokens = this.estimateTokenCount(RagService.SEARCH_QUERY_PREFIX)
      const maxQueryTokens = RagService.MAX_SAFE_TOKENS - prefixTokens
      const truncatedQuery = this.truncateToTokenLimit(processedQuery, maxQueryTokens)

      const prefixedQuery = RagService.SEARCH_QUERY_PREFIX + truncatedQuery
      logger.debug(`[RAG] Generating embedding with prefix: "${RagService.SEARCH_QUERY_PREFIX}"`)

      // Validate final token count
      const queryTokenCount = this.estimateTokenCount(prefixedQuery)
      if (queryTokenCount > RagService.MAX_SAFE_TOKENS) {
        logger.error(
          `[RAG] Query too long even after truncation: ${queryTokenCount} tokens (max: ${RagService.MAX_SAFE_TOKENS})`
        )
        return []
      }

      const response = await ollamaClient.embed({
        model: RagService.EMBEDDING_MODEL,
        input: [prefixedQuery],
      })

      // Perform semantic search with a higher limit to enable reranking
      const searchLimit = limit * 3 // Get more results for reranking
      logger.debug(
        `[RAG] Searching for top ${searchLimit} semantic matches (threshold: ${scoreThreshold})`
      )

      const searchResults = await KbIndexGeneration.readVisible((visible) =>
        this.qdrant!.search(RagService.CONTENT_COLLECTION_NAME, {
          vector: response.embeddings[0],
          limit: searchLimit,
          score_threshold: scoreThreshold,
          with_payload: true,
          // Leaves out files switched off in the knowledge base panel.
          filter: { must: [searchFilter(collection), visible] },
        })
      )

      logger.debug(`[RAG] Found ${searchResults.length} results above threshold ${scoreThreshold}`)

      // Map results with metadata for reranking
      const resultsWithMetadata: RAGResult[] = searchResults.map((result) => ({
        text: (result.payload?.text as string) || '',
        score: result.score,
        keywords: (result.payload?.keywords as string) || '',
        chunk_index: (result.payload?.chunk_index as number) || 0,
        created_at: (result.payload?.created_at as number) || 0,
        // Enhanced ZIM metadata (likely be undefined for non-ZIM content)
        article_title: result.payload?.article_title as string | undefined,
        section_title: result.payload?.section_title as string | undefined,
        full_title: result.payload?.full_title as string | undefined,
        hierarchy: result.payload?.hierarchy as string | undefined,
        document_id: result.payload?.document_id as string | undefined,
        content_type: result.payload?.content_type as string | undefined,
        source: result.payload?.source as string | undefined,
        // Citation metadata (upstream #1179): the title and date of the archive
        // a chunk was extracted from. ZIM ingestion has always written both;
        // they were never read back. Undefined for non-ZIM content.
        archive_title: result.payload?.archive_title as string | undefined,
        archive_date: result.payload?.archive_date as string | undefined,
      }))

      const rerankedResults = this.rerankResults(resultsWithMetadata, keywords, query)

      logger.debug('[RAG] Top 3 scores after reranking:')
      rerankedResults.slice(0, 3).forEach((result, idx) => {
        logger.debug(
          `[RAG]   ${idx + 1}. Score: ${result.finalScore.toFixed(4)} (semantic: ${result.score.toFixed(4)})`
        )
      })

      // Relevance is judged before diversity, which only reduces duplicate sources.
      const { survivors, belowFloor } = applyRelevanceFloor(rerankedResults, minFinalScore)
      if (belowFloor > 0) {
        logger.debug(`[RAG] Relevance floor ${minFinalScore} dropped ${belowFloor} chunk(s)`)
      }
      const diverseResults = this.applySourceDiversity(survivors)

      // Return top N results with enhanced metadata
      return diverseResults.slice(0, limit).map(toRetrievedChunk)
    } catch {
      logger.error('[RAG] Error searching similar documents')
      return []
    }
  }

  /**
   * Rerank search results using hybrid scoring that combines:
   * 1. Semantic similarity score (primary signal)
   * 2. Keyword overlap bonus (conservative, quality-gated)
   * 3. Direct term matches (conservative)
   *
   * Tries to boost only already-relevant results, not promote
   * low-quality results just because they have keyword matches.
   *
   * Future: this is a decent feature-based approach, but we could
   * switch to a python-based reranker in the future if the benefits
   * outweigh the overhead.
   */
  private rerankResults(
    results: Array<RAGResult>,
    queryKeywords: string[],
    originalQuery: string
  ): Array<RerankedRAGResult> {
    return results
      .map((result) => {
        let finalScore = result.score

        // Quality gate: Only apply boosts if semantic score is reasonable
        // Try to prevent promoting irrelevant results that just happen to have keyword matches
        const MIN_SEMANTIC_THRESHOLD = 0.35

        if (result.score < MIN_SEMANTIC_THRESHOLD) {
          // For low-scoring results, use semantic score as-is
          // This prevents false positives from keyword gaming
          logger.debug(
            `[RAG] Skipping boost for low semantic score: ${result.score.toFixed(3)} (threshold: ${MIN_SEMANTIC_THRESHOLD})`
          )
          return {
            ...result,
            finalScore,
          }
        }

        // Boost score based on keyword overlap (diminishing returns - overlap goes down, so does boost)
        const docKeywords = result.keywords
          .toLowerCase()
          .split(' ')
          .filter((k) => k.length > 0)
        const matchingKeywords = queryKeywords.filter(
          (kw) =>
            docKeywords.includes(kw.toLowerCase()) ||
            result.text.toLowerCase().includes(kw.toLowerCase())
        )
        const keywordOverlap = matchingKeywords.length / Math.max(queryKeywords.length, 1)

        // Use square root for diminishing returns: 100% overlap = sqrt(1.0) = 1.0, 25% = 0.5
        // Then scale conservatively (max 10% boost instead of 20%)
        const keywordBoost = Math.sqrt(keywordOverlap) * 0.1 * result.score

        if (keywordOverlap > 0) {
          logger.debug(
            `[RAG] Keyword overlap: ${matchingKeywords.length}/${queryKeywords.length} - Boost: ${keywordBoost.toFixed(3)}`
          )
        }

        // Boost if original query terms appear in text (case-insensitive)
        // Scale boost proportionally to base score to avoid over-promoting weak matches
        const queryTerms = originalQuery
          .toLowerCase()
          .split(/\s+/)
          .filter((t) => t.length > 3)
        const directMatches = queryTerms.filter((term) =>
          result.text.toLowerCase().includes(term)
        ).length

        if (queryTerms.length > 0) {
          const directMatchRatio = directMatches / queryTerms.length
          // Conservative boost: max 7.5% of the base score
          const directMatchBoost = Math.sqrt(directMatchRatio) * 0.075 * result.score

          if (directMatches > 0) {
            logger.debug(
              `[RAG] Direct term matches: ${directMatches}/${queryTerms.length} - Boost: ${directMatchBoost.toFixed(3)}`
            )
            finalScore += directMatchBoost
          }
        }

        // Boost when query keywords appear in the chunk's section/article heading.
        // ZIM content carries this structural metadata (already fetched), and a
        // query term in a heading is a strong relevance signal that body-text
        // matching alone misses. Conservative and score-scaled like the boosts
        // above, so it only re-orders already-retrieved chunks.
        const headingText = [result.full_title, result.section_title, result.article_title]
          .filter(Boolean)
          .join(' ')
        const headingBoost = computeHeadingBoost(headingText, queryKeywords, result.score)
        if (headingBoost > 0) {
          logger.debug(`[RAG] Heading match boost: ${headingBoost.toFixed(3)}`)
          finalScore += headingBoost
        }

        finalScore = Math.min(1.0, finalScore + keywordBoost)

        return {
          ...result,
          finalScore,
        }
      })
      .sort((a, b) => b.finalScore - a.finalScore)
  }

  /**
   * Applies a diversity penalty so results from the same source are down-weighted.
   * Uses greedy selection: for each result, apply 0.85^n penalty where n is the
   * number of results already selected from the same source.
   */
  private applySourceDiversity(
    results: Array<RerankedRAGResult>
  ) {
    const sourceCounts = new Map<string, number>()
    const DIVERSITY_PENALTY = 0.85

    return results
      .map((result) => {
        const sourceKey = result.document_id || result.source || 'unknown'
        const count = sourceCounts.get(sourceKey) || 0
        const penalty = Math.pow(DIVERSITY_PENALTY, count)
        const diverseScore = result.finalScore * penalty

        sourceCounts.set(sourceKey, count + 1)

        if (count > 0) {
          logger.debug(
            `[RAG] Source diversity penalty: ${result.finalScore.toFixed(4)} → ${diverseScore.toFixed(4)} (seen ${count}x)`
          )
        }

        return { ...result, finalScore: diverseScore }
      })
      .sort((a, b) => b.finalScore - a.finalScore)
  }

  /**
   * Whether the knowledge base has anything search could return. Used to skip the
   * RAG query-rewrite pipeline entirely when there is nothing to search.
   *
   * Only files still switched on count. With every file switched off there is
   * nothing to search, and the query rewrite would be an LLM call spent on
   * nothing; upstream still counts every point. A scroll for a single matching
   * point rather than a count, so a large index answers as fast as a small one.
   * @returns true if at least one point is searchable
   */
  public async hasDocuments(): Promise<boolean> {
    try {
      await this._ensureCollection(
        RagService.CONTENT_COLLECTION_NAME,
        RagService.EMBEDDING_DIMENSION
      )
      const page = await KbIndexGeneration.readVisible((visible) =>
        this.qdrant!.scroll(RagService.CONTENT_COLLECTION_NAME, {
          filter: { must: [searchFilter(), visible] },
          limit: 1,
          with_payload: false,
          with_vector: false,
        })
      )
      return page.points.length > 0
    } catch {
      return false
    }
  }

  /** Read both values together so a replacement batch sees one saved file policy. */
  private async sourcePolicy(source: string) {
    const row = await KbIngestState.query()
      .select('active', 'collection')
      .where('file_path', source)
      .first()
    return { active: row ? effectiveActive(row.active) : true, collection: row?.collection ?? null }
  }

  /** Whether Qdrant holds any points for a source. */
  public async hasPublishedSource(source: string): Promise<boolean> {
    await this._ensureCollection(RagService.CONTENT_COLLECTION_NAME)
    const page = await KbIndexGeneration.readVisible(
      (visible) =>
        this.qdrant!.scroll(RagService.CONTENT_COLLECTION_NAME, {
          filter: {
            must: [{ key: 'source', match: { value: sanitizeVectorText(source) } }, visible],
          },
          limit: 1,
          with_payload: false,
          with_vector: false,
        }),
      source
    )
    return page.points.length > 0
  }

  /**
   * The state row for a source the panel is changing, created if it has none.
   *
   * A source with points but no row predates the ingest state machine (RFC
   * #883); the scanner records these as indexed the next time it walks their
   * folder (backfill_indexed), and NOMAD's own help pages sit outside the
   * folders it walks. Such a row is recorded as indexed, which it is.
   * KbIngestState.getOrCreate would record it as pending: the panel then shows
   * Pending with an Index button, and under the Always policy the next sync
   * embeds the file a second time beside its existing points.
   *
   * Returns null for a source with neither a row nor any points: nothing the
   * panel lists, so nothing to change.
   */
  private async ensureStateRowForSource(source: string): Promise<KbIngestState | null> {
    const existing = await KbIngestState.query().where('file_path', source).first()
    if (existing) return existing
    if (!(await this.hasPublishedSource(source))) return null
    return KbIngestState.firstOrCreate(
      { file_path: source },
      { file_path: source, state: 'indexed', chunks_embedded: 0, collection: null, active: true }
    )
  }

  /**
   * Retrieve all unique source files that have been stored in the knowledge base.
   * @returns Array of unique full source paths
   */
  public async getStoredFiles(): Promise<StoredFileInfo[]> {
    try {
      await this._ensureCollection(
        RagService.CONTENT_COLLECTION_NAME,
        RagService.EMBEDDING_DIMENSION
      )

      const sources = await this.facetDistinctSources()

      // Union the Qdrant-derived list with the disk-backed file paths the
      // state machine has tracked (RFC #883). Without this, files known to the
      // scanner but with zero embedded chunks (video-only ZIMs, failed-before-
      // first-chunk ingestions, browse_only opt-outs) never get a row in Stored
      // Files. The state machine is the authoritative "what's on disk?" view;
      // Qdrant is "what made it into the vector store?".
      const stateByPath = new Map<
        string,
        {
          state: KbIngestStateValue
          chunks_embedded: number
          collection: string | null
          active: boolean
        }
      >()
      try {
        const stateRows = await KbIngestState.query().select(
          'file_path',
          'state',
          'chunks_embedded',
          'collection',
          'active'
        )
        for (const row of stateRows) {
          sources.add(row.file_path)
          stateByPath.set(row.file_path, {
            state: row.state,
            chunks_embedded: row.chunks_embedded,
            collection: row.collection,
            active: effectiveActive(row.active),
          })
        }
      } catch (error) {
        // Non-fatal: if the state machine query fails we'd rather return the
        // Qdrant-derived list than 500 the whole panel.
        logger.warn(
          { err: error },
          '[RagService.getStoredFiles] state-machine union skipped; returning Qdrant-only list'
        )
      }

      const uploadsAbsPath = resolve(join(process.cwd(), RagService.UPLOADS_STORAGE_PATH))
      return await Promise.all(
        Array.from(sources).map(async (source) => {
          const row = stateByPath.get(source)
          const fileName = source.split(/[/\\]/).at(-1) ?? source
          const isUserUpload = resolve(source).startsWith(uploadsAbsPath + sep)
          const stats = await getFileStatsIfExists(source)
          return {
            source,
            state: row?.state ?? null,
            chunksEmbedded: row?.chunks_embedded ?? 0,
            fileName,
            size: stats?.size ?? null,
            uploadedAt: stats?.modifiedTime.toISOString() ?? null,
            isUserUpload,
            isBuiltinDoc: this.isBuiltinDoc(source),
            collection: row?.collection ?? null,
            active: row?.active ?? true,
          }
        })
      )
    } catch {
      logger.error('Error retrieving stored files')
      return []
    }
  }

  /**
   * Enumerate distinct `collection` values currently in the knowledge base,
   * for populating a subject-picker in the upload/chat UI. Mirrors the
   * `source` facet pattern used by facetDistinctSources.
   */
  public async getKnowledgeCollections(): Promise<string[]> {
    await this._ensureCollection(RagService.CONTENT_COLLECTION_NAME, RagService.EMBEDDING_DIMENSION)
    const facetResult = await KbIndexGeneration.readVisible((visible) =>
      this.qdrant!.facet(RagService.CONTENT_COLLECTION_NAME, {
        filter: { must: [visible] },
        key: 'collection',
        limit: RagService.FACET_SOURCE_LIMIT,
        exact: true,
      })
    )
    const collections = new Set<string>()
    for (const hit of facetResult.hits) {
      if (typeof hit.value === 'string') collections.add(hit.value)
    }
    return Array.from(collections).sort()
  }

  /**
   * Reassign a stored file's collection after the fact. Updates the `collection`
   * payload field on every existing Qdrant point for this source in place (no
   * re-chunking or re-embedding needed), then mirrors the change onto the
   * KbIngestState row so getStoredFiles() reflects it immediately.
   */
  public async updateFileCollection(
    source: string,
    collection: string | null
  ): Promise<{ success: boolean; message: string }> {
    try {
      await this._ensureCollection(RagService.CONTENT_COLLECTION_NAME, RagService.EMBEDDING_DIMENSION)

      await this.qdrant!.setPayload(RagService.CONTENT_COLLECTION_NAME, {
        payload: { collection },
        filter: { must: [{ key: 'source', match: { value: source } }] },
      })

      // The setPayload above only reaches points that already exist, so for a file
      // that has not been indexed yet it matches nothing. The row is therefore the
      // only durable record of the choice until EmbedFileJob picks it up — create
      // it when absent rather than reporting success and storing the value nowhere.
      // A file that is already indexed but has no row gets one recorded as
      // indexed (ensureStateRowForSource), not as pending.
      const row =
        (await this.ensureStateRowForSource(source)) ?? (await KbIngestState.getOrCreate(source))
      row.collection = collection
      await row.save()

      return { success: true, message: collection ? `Moved to "${collection}".` : 'Moved to Uncategorized.' }
    } catch {
      logger.error('[RAG] Error updating file collection')
      return { success: false, message: 'Error updating file collection.' }
    }
  }

  /**
   * Switch whether search may use a file (upstream f1624228). Flips the `active`
   * payload field on the file's points in place, so it is instant either way and
   * nothing is deleted or re-embedded; only searchSimilarDocuments's filter sees
   * it.
   *
   * The row is written before the points: embedAndStoreText
   * reads the row again after writing a batch, so a file switched while it is
   * being indexed converges on the row whichever write lands first.
   */
  public async setFileActive(
    source: string,
    active: boolean
  ): Promise<{ success: boolean; code?: 'not_found'; message: string }> {
    try {
      await this._ensureCollection(RagService.CONTENT_COLLECTION_NAME, RagService.EMBEDDING_DIMENSION)

      // A file with points but no state row still needs a durable switch.
      const row = await this.ensureStateRowForSource(source)
      if (!row) {
        return {
          success: false,
          code: 'not_found',
          message: 'That file is not in the knowledge base.',
        }
      }
      const previousActive = effectiveActive(row.active)
      row.active = active
      await row.save()

      try {
        await this.qdrant!.setPayload(RagService.CONTENT_COLLECTION_NAME, {
          payload: { active },
          filter: { must: [{ key: 'source', match: { value: source } }] },
        })
      } catch (error) {
        // The switch is reported as failed. Put the panel's saved value back,
        // unless another request has changed it since this one wrote it.
        await KbIngestState.query()
          .where('file_path', source)
          .where('active', active)
          .update({ active: previousActive })
        throw error
      }

      const fileName = source.split(/[/\\]/).at(-1) || source
      return { success: true, message: fileActiveMessage(fileName, active) }
    } catch {
      logger.error('[RAG] Error switching a file in or out of search')
      return { success: false, message: 'Could not change whether this file is used in answers.' }
    }
  }

  /**
   * Switch every file in a named collection in or out of search at once
   * (upstream f1624228), as one write to the rows and one to Qdrant, like
   * renameKnowledgeCollection, rather than one setFileActive per file.
   *
   * Upstream also accepts null for Uncategorized. That reaches every point with
   * no collection, which is every ZIM and NOMAD's own help pages, so it is not
   * offered here; see parseCollectionActiveInput.
   *
   * Reports how many files actually changed, not how many the collection holds.
   */
  public async setKnowledgeCollectionActive(
    collection: string,
    active: boolean
  ): Promise<{ success: boolean; message: string; affectedCount: number }> {
    try {
      await this._ensureCollection(RagService.CONTENT_COLLECTION_NAME, RagService.EMBEDDING_DIMENSION)

      const changedRows = await KbIngestState.query()
        .where('collection', collection)
        .where('active', !active)
        .select('file_path')
      const changedPaths = changedRows.map((row) => row.file_path)
      const affectedCount = changedPaths.length

      // Rows first, as in setFileActive.
      await KbIngestState.query().where('collection', collection).update({ active })
      try {
        await this.qdrant!.setPayload(RagService.CONTENT_COLLECTION_NAME, {
          payload: { active },
          filter: { must: [{ key: 'collection', match: { value: collection } }] },
        })
      } catch (error) {
        if (changedPaths.length > 0) {
          await KbIngestState.query()
            .whereIn('file_path', changedPaths)
            .where('active', active)
            .update({ active: !active })
        }
        throw error
      }

      return {
        success: true,
        message: collectionActiveMessage(collection, active, affectedCount),
        affectedCount,
      }
    } catch {
      logger.error('[RAG] Error switching a collection in or out of search')
      return {
        success: false,
        message: 'Could not change whether this collection is used in answers.',
        affectedCount: 0,
      }
    }
  }

  /**
   * Rename a knowledge-base collection everywhere it's referenced: updates every
   * Qdrant point tagged with the old name in place, and mirrors the change onto
   * any matching KbIngestState rows so getStoredFiles() reflects it immediately.
   */
  public async renameKnowledgeCollection(
    oldName: string,
    newName: string
  ): Promise<{ success: boolean; message: string }> {
    try {
      if (!oldName || !newName || oldName === newName) {
        return { success: false, message: 'Invalid collection names.' }
      }
      await this._ensureCollection(RagService.CONTENT_COLLECTION_NAME, RagService.EMBEDDING_DIMENSION)

      await this.qdrant!.setPayload(RagService.CONTENT_COLLECTION_NAME, {
        payload: { collection: newName },
        filter: { must: [{ key: 'collection', match: { value: oldName } }] },
      })

      await KbIngestState.query().where('collection', oldName).update({ collection: newName })

      return { success: true, message: `Renamed "${oldName}" to "${newName}".` }
    } catch {
      logger.error('[RAG] Error renaming knowledge collection')
      return { success: false, message: 'Error renaming collection.' }
    }
  }

  /**
   * Remove a collection by reassigning every file tagged with it back to
   * Uncategorized (collection: null). Non-destructive — no files or embeddings
   * are deleted, only the grouping label is cleared so items can be
   * recategorized later.
   */
  public async deleteKnowledgeCollection(
    name: string
  ): Promise<{ success: boolean; message: string }> {
    try {
      if (!name) {
        return { success: false, message: 'Invalid collection name.' }
      }
      await this._ensureCollection(RagService.CONTENT_COLLECTION_NAME, RagService.EMBEDDING_DIMENSION)

      await this.qdrant!.setPayload(RagService.CONTENT_COLLECTION_NAME, {
        payload: { collection: null },
        filter: { must: [{ key: 'collection', match: { value: name } }] },
      })

      await KbIngestState.query().where('collection', name).update({ collection: null })

      return { success: true, message: `"${name}" removed. Files moved to Uncategorized.` }
    } catch {
      logger.error('[RAG] Error deleting knowledge collection')
      return { success: false, message: 'Error deleting collection.' }
    }
  }

  /**
   * Queue a single file for embedding — the per-card "Index" action for files
   * sitting in `pending_decision` (Manual mode) or retrying after `failed`
   * (RFC #883 §5). A forced run retires older points after the final batch succeeds.
   *
   * Adapted from upstream's embedSingleFile to our fork's plumbing: our
   * EmbedFileJob.dispatch already dedupes in-flight jobs (created:false), and
   * the known-file check is a storage-root containment guard — a source with
   * no state row must live under kb_uploads or the ZIM dir and be embeddable,
   * so the endpoint can't be used to ingest arbitrary host paths.
   */
  public async embedSingleFile(
    source: string,
    force: boolean = false
  ): Promise<{
    success: boolean
    code?: 'not_found' | 'inflight' | 'delete_failed' | 'dispatch_failed'
    message: string
  }> {
    const stateRow = await KbIngestState.query().where('file_path', source).first()
    if (!stateRow) {
      const uploadsAbsPath = resolve(join(process.cwd(), RagService.UPLOADS_STORAGE_PATH))
      const zimAbsPath = resolve(join(process.cwd(), ZIM_STORAGE_PATH))
      const resolved = resolve(source)
      const inStorage =
        resolved.startsWith(uploadsAbsPath + sep) || resolved.startsWith(zimAbsPath + sep)
      const stats = inStorage ? await getFileStatsIfExists(resolved) : null
      if (!inStorage || !stats || determineFileType(source) === 'unknown') {
        return {
          success: false,
          code: 'not_found',
          message: 'File is not a tracked knowledge-base source.',
        }
      }
    }

    try {
      const { EmbedFileJob } = await import('#jobs/embed_file_job')
      const fileName = source.split(/[/\\]/).pop() || source
      const stats = await getFileStatsIfExists(source)
      const result = await EmbedFileJob.dispatch({
        filePath: source,
        fileName,
        fileSize: stats?.size,
        ...(force ? { replaceExisting: true } : {}),
      })
      if (!result.created) {
        return {
          success: false,
          code: 'inflight',
          message: 'A job for this file is already in progress. Wait for it to finish before re-queuing.',
        }
      }
      return {
        success: true,
        message: force ? 'Re-embed queued for this file.' : 'Indexing queued for this file.',
      }
    } catch (err) {
      logger.error('[RAG] Failed to dispatch embed job:', err)
      return {
        success: false,
        code: 'dispatch_failed',
        message: 'Failed to dispatch embed job for this file.',
      }
    }
  }

  /**
   * Enumerate the distinct `source` payload values in the content collection
   * via Qdrant's facet API (one call). The previous implementation scrolled
   * EVERY point in the collection, 100 per page, just to learn the unique
   * sources — on a fully-ingested NOMAD (millions of points) that took 50+
   * seconds per endpoint. `exact: true` so counts match an exhaustive walk.
   * Forward-port of upstream 97c65cc (perf(KB), #928).
   */
  private async facetDistinctSources(): Promise<Set<string>> {
    const sources = new Set<string>()
    const facetResult = await KbIndexGeneration.readVisible((visible) =>
      this.qdrant!.facet(RagService.CONTENT_COLLECTION_NAME, {
        filter: { must: [visible] },
        key: 'source',
        limit: RagService.FACET_SOURCE_LIMIT,
        exact: true,
      })
    )
    for (const hit of facetResult.hits) {
      if (typeof hit.value === 'string') sources.add(hit.value)
    }
    return sources
  }

  /** Preserve the old file's indexing choice when a downloaded ZIM replaces it. */
  public async reconcileReplacedContentFile(params: {
    oldFilePath: string
    newFilePath: string
    fileName: string
    oldFileWasIndexed?: boolean
  }): Promise<ReindexOutcome> {
    const { oldFilePath, newFilePath, fileName } = params
    const isReplacement = !!oldFilePath && oldFilePath !== newFilePath
    const qdrantInstalled = isReplacement
      ? !!(await this.dockerService.getServiceURL(SERVICE_NAMES.QDRANT))
      : false
    const oldState = isReplacement && qdrantInstalled
      ? await KbIngestState.query().where('file_path', oldFilePath).first()
      : null
    const oldFileWasIndexed = params.oldFileWasIndexed ?? oldState?.state === 'indexed'
    const qdrantRunning = oldFileWasIndexed ? await this.checkQdrantHealth() : false
    const outcome = decideContentReindex({
      isReplacement,
      qdrantInstalled,
      oldFileWasIndexed,
      qdrantRunning,
    })

    if (outcome === 'reindex') {
      await this.purgeIndexedSource(oldFilePath)
      // A retry can follow a finished embed job before the download job marks
      // completion. Keep the replacement's indexed vectors in that case.
      const newState = await KbIngestState.query().where('file_path', newFilePath).first()
      if (newState?.state === 'indexed') return 'already_indexed'
      const { EmbedFileJob } = await import('#jobs/embed_file_job')
      await EmbedFileJob.dispatch({ fileName, filePath: newFilePath })
    }
    return outcome
  }

  /** Remove a source's state and vectors without touching its file on disk. */
  public async purgeIndexedSource(source: string): Promise<void> {
    await withKbDispatchLock(async () => {
      await this._ensureCollection(
        RagService.CONTENT_COLLECTION_NAME,
        RagService.EMBEDDING_DIMENSION
      )
      await this.qdrant!.delete(RagService.CONTENT_COLLECTION_NAME, {
        wait: true,
        filter: { must: [{ key: 'source', match: { value: source } }] },
      })
      await KbIngestState.remove(source)
      await KbIndexGeneration.query().where('file_path', source).delete()
    })
  }

  /** Retire only the previous publication. A delayed delete cannot match a newer staged run. */
  public async finishReplacement(
    source: string,
    runId: string,
    previousRun?: string | null
  ): Promise<void> {
    await this._ensureCollection(RagService.CONTENT_COLLECTION_NAME)
    const priorGeneration =
      previousRun && previousRun !== runId
        ? [{ key: 'kb_generation', match: { value: previousRun } }]
        : []
    await this.qdrant!.delete(RagService.CONTENT_COLLECTION_NAME, {
      wait: true,
      filter: {
        must: [{ key: 'source', match: { value: sanitizeVectorText(source) } }],
        should: [{ is_empty: { key: 'kb_generation' } }, ...priorGeneration],
      },
    })
  }

  /** Remove only the abandoned run's staging. Other generations can share this source. */
  public async discardGeneration(source: string, runId: string): Promise<void> {
    await this._ensureCollection(RagService.CONTENT_COLLECTION_NAME)
    await this.qdrant!.delete(RagService.CONTENT_COLLECTION_NAME, {
      wait: true,
      filter: {
        must: [
          { key: 'source', match: { value: sanitizeVectorText(source) } },
          { key: 'kb_generation', match: { value: runId } },
        ],
      },
    })
  }

  /** Remove pre-upgrade random-ID points while retaining every stable-ID retry write. */
  public async purgeLegacyPointIds(source: string): Promise<void> {
    await this._ensureCollection(RagService.CONTENT_COLLECTION_NAME, RagService.EMBEDDING_DIMENSION)
    await this.qdrant!.delete(RagService.CONTENT_COLLECTION_NAME, {
      filter: {
        must: [{ key: 'source', match: { value: sanitizeVectorText(source) } }],
        must_not: [{ key: 'point_id_scheme', match: { value: STABLE_VECTOR_ID_SCHEME } }],
      },
    })
  }

  /**
   * Drop every point for a source whose file is already gone, and forget its
   * ingest state (caweis#50).
   *
   * Deliberately not `deleteFileBySource`. That one is the user-initiated
   * "remove this file from the knowledge base" path, and it also tries to
   * delete the file from disk — which for an orphan means logging a warning
   * about a file that does not exist. Here the disk side is already settled;
   * only the vector store and the state row are behind.
   *
   * Failures are logged and swallowed: an orphan that survives one sweep is
   * caught by the next, and it must not take down the whole storage scan.
   */
  public async purgeOrphanedSource(source: string): Promise<void> {
    await this.purgeOrphanedSources([source])
  }

  /** Purge an orphan batch with one state query and one Qdrant delete call. */
  public async purgeOrphanedSources(sources: string[]): Promise<number> {
    if (sources.length === 0) return 0
    try {
      await withKbDispatchLock(async () => {
        await this._ensureCollection(
          RagService.CONTENT_COLLECTION_NAME,
          RagService.EMBEDDING_DIMENSION
        )
        await KbIngestState.query().whereIn('file_path', sources).delete()
        // Retain publication pointers if the vector delete fails so the next orphan sweep can see them.
        await this.qdrant!.delete(RagService.CONTENT_COLLECTION_NAME, {
          wait: true,
          filter: { must: [{ key: 'source', match: { any: sources } }] },
        })
        await KbIndexGeneration.query().whereIn('file_path', sources).delete()
      })
      logger.info(`[RAG] Purged ${sources.length} orphaned source(s) with no file on disk`)
      return sources.length
    } catch {
      logger.error('[RAG] Failed to purge orphaned source batch')
      return 0
    }
  }

  public async deleteFileBySource(source: string): Promise<{ success: boolean; message: string }> {
    try {
      return await withKbDispatchLock(async () => {
        await this._ensureCollection(
          RagService.CONTENT_COLLECTION_NAME,
          RagService.EMBEDDING_DIMENSION
        )

        await this.qdrant!.delete(RagService.CONTENT_COLLECTION_NAME, {
          wait: true,
          filter: {
            must: [{ key: 'source', match: { value: source } }],
          },
        })

      logger.info('[RAG] Deleted all points for source')

      /** Delete the physical file only if it lives inside the uploads directory.
      * resolve() normalises path traversal sequences (e.g. "/../..") before the
      * check to prevent path traversal vulns
      * The trailing sep is to ensure a prefix like "kb_uploads_{something_incorrect}" can't slip through.
      */
      const uploadsAbsPath = join(process.cwd(), RagService.UPLOADS_STORAGE_PATH)
      const resolvedSource = resolve(source)
      if (resolvedSource.startsWith(uploadsAbsPath + sep)) {
        await deleteFileIfExists(resolvedSource)
        logger.info('[RAG] Deleted uploaded file from disk')
      } else {
        logger.warn(`[RAG] File was removed from knowledge base but doesn't live in Nomad's uploads directory, so it can't be safely removed. Skipping deletion of physical file...`)
      }

      // Drop the ingest state row last so the file disappears entirely. Without
      // this, the next scanAndSyncStorage would see `indexed + no chunks` for a
      // path that no longer exists in storage and try to re-embed nothing.
      await KbIngestState.remove(source)
        await KbIndexGeneration.query().where('file_path', source).delete()

        return { success: true, message: 'File removed from knowledge base.' }
      })
    } catch {
      logger.error('[RAG] Error deleting file from knowledge base')
      return { success: false, message: 'Error deleting file from knowledge base.' }
    }
  }

  private isBuiltinDoc(source: string): boolean {
    return (
      source === join(process.cwd(), 'README.md') ||
      source.startsWith(join(process.cwd(), 'docs') + sep)
    )
  }

  public async recoverIndex(
    mode: KbRecoveryMode,
    cancelled: AbortSignal
  ): Promise<KbRecoveryResult> {
    const { EmbedFileJob } = await import('#jobs/embed_file_job')
    const name = RagService.CONTENT_COLLECTION_NAME
    let queued = 0
    let resetStarted = false
    let cleared = false
    const stopped = (): KbRecoveryResult => ({
      status: 'cancelled',
      filesQueued: queued,
      message: `Recovery cancelled before resetting the index. Queued ${queued} files for re-embedding.`,
    })
    try {
      const result = await EmbedFileJob.withIdleQueue<KbRecoveryResult>(async (add, ownership) => {
        if (cancelled.aborted) return stopped()
        await this._ensureCollection(name)
        const indexed = await this.facetDistinctSources()
        const rows = await KbIngestState.query().select('file_path', 'state')
        const states = new Map(rows.map((row) => [row.file_path, row.state]))
        const manual = (await KVStore.getValue('rag.defaultIngestPolicy')) === 'Manual'
        const roots = [
          join(process.cwd(), RagService.UPLOADS_STORAGE_PATH),
          join(process.cwd(), ZIM_STORAGE_PATH),
          join(process.cwd(), 'docs'),
        ]
        const known = [
          ...new Set([
            ...indexed,
            ...rows.filter((row) => row.state === 'indexed').map((row) => row.file_path),
          ]),
        ]
        const files = await discoverRecoveryFiles(
          roots,
          join(process.cwd(), 'README.md'),
          known,
          mode === 'reset'
        )
        // A freshly downloaded browse-only video can have no ingest row at all.
        // Consult the cached catalog without requiring internet for a rebuild.
        const catalog = await new CollectionManifestService().getCachedSpec<ZimCategoriesSpec>(
          'zim_categories'
        )
        const browseIds = new Set(
          catalog?.categories.flatMap((category) =>
            category.tiers.flatMap((tier) =>
              tier.resources
                .filter((resource) => resource.skip_embedding)
                .flatMap((resource) => [resource.id, ...(resource.previous_ids ?? [])])
            )
          )
        )
        const installed = await InstalledResource.query()
          .where('resource_type', 'zim')
          .select('file_path', 'resource_id')
        const browsePaths = new Set(
          installed
            .filter((resource) => browseIds.has(resource.resource_id))
            .map((resource) => resource.file_path)
        )
        const eligible = files.filter(
          (file) =>
            (!browsePaths.has(file) || states.get(file) === 'indexed' || indexed.has(file)) &&
            shouldRecoverFile(states.get(file), indexed.has(file), manual, this.isBuiltinDoc(file))
        )
        let failures = 0
        for (const file of eligible) {
          if (cancelled.aborted) return stopped()
          ownership.throwIfAborted()
          try {
            const job = await add({
              filePath: file,
              fileName: file.split(sep).at(-1)!,
              replaceExisting: true,
            })
            if (job.created) queued++
            else failures++
          } catch (error) {
            failures++
            logger.error({ err: error }, '[RAG] Recovery could not enqueue a file')
          }
        }
        if (failures) {
          return {
            status: 'failed',
            filesQueued: queued,
            message: `Queued ${queued} files for re-embedding. ${failures} could not be queued. The index was not reset. Try again when indexing finishes.`,
          }
        }
        if (cancelled.aborted) return stopped()
        ownership.throwIfAborted()
        if (mode === 'reset') {
          // Workers for the staged jobs wait on this lock. If publishing the
          // plan failed, those jobs may still refresh their own files safely.
          resetStarted = true
          if (!(await this.qdrant!.deleteCollection(name)))
            throw new Error('Index reset was not acknowledged.')
          cleared = true
          await KbIndexGeneration.query()
            .whereNotNull('published_run')
            .update({ published_run: null })
          this.ensuredCollections.delete(name)
          await this._ensureCollection(name)
          // Keep active flags and collection assignments. Previously indexed
          // files that are absent on disk cannot be restored by the queued jobs.
          const present = new Set(files)
          const missing = rows.filter(
            (row) => row.state === 'indexed' && !present.has(row.file_path)
          )
          if (missing.length) {
            await KbIngestState.query()
              .whereIn(
                'file_path',
                missing.map((row) => row.file_path)
              )
              .where('state', 'indexed')
              .update({
                state: 'failed',
                chunks_embedded: 0,
                last_error: 'The original file was unavailable when the index was rebuilt.',
              })
          }
        }
        const prefix = cleared ? 'Search index reset. ' : ''
        return {
          status: 'queued',
          filesQueued: queued,
          message: `${prefix}Queued ${queued} files for indexing.`,
        }
      })
      return (
        result ?? {
          status: 'busy',
          filesQueued: 0,
          message: 'The indexing queue is busy or paused. Let it finish and try again.',
        }
      )
    } catch (error) {
      logger.error({ err: error }, '[RAG] Knowledge base recovery failed')
      const message =
        error instanceof KbRecoveryStorageError
          ? error.message
          : cleared
            ? 'The index was cleared. Recovery setup did not finish.'
            : resetStarted
              ? 'The search service did not confirm the reset. Check the index before trying again.'
              : 'Recovery stopped before resetting the index. Check storage and the indexing services.'
      return {
        status: 'failed',
        filesQueued: queued,
        message: `${message} Queued ${queued} files for indexing.`,
      }
    }
  }

  public async discoverNomadDocs(force?: boolean): Promise<{ success: boolean; message: string }> {
    try {
      const README_PATH = join(process.cwd(), 'README.md')
      const DOCS_DIR = join(process.cwd(), 'docs')

      const alreadyEmbeddedRaw = await KVStore.getValue('rag.docsEmbedded')
      if (alreadyEmbeddedRaw && !force) {
        logger.info('[RAG] Nomad docs have already been discovered and queued. Skipping.')
        return { success: true, message: 'Nomad docs have already been discovered and queued. Skipping.' }
      }

      const filesToEmbed: Array<{ path: string; source: string }> = []

      const readmeExists = await getFileStatsIfExists(README_PATH)
      if (readmeExists) {
        filesToEmbed.push({ path: README_PATH, source: 'README.md' })
      }

      const dirContents = await listDirectoryContentsRecursive(DOCS_DIR)
      for (const entry of dirContents) {
        if (entry.type === 'file') {
          filesToEmbed.push({ path: entry.key, source: join('docs', entry.name) })
        }
      }

      logger.info(`[RAG] Discovered ${filesToEmbed.length} Nomad doc files to embed`)

      // Import EmbedFileJob dynamically to avoid circular dependencies
      const { EmbedFileJob } = await import('#jobs/embed_file_job')

      // Dispatch an EmbedFileJob for each discovered file
      for (const fileInfo of filesToEmbed) {
        try {
          logger.info('[RAG] Dispatching embed job for Nomad doc')
          await EmbedFileJob.dispatch({
            filePath: fileInfo.path,
            fileName: fileInfo.source,
          })
          logger.info('[RAG] Successfully dispatched Nomad doc embed job')
        } catch (fileError) {
          logger.error(
            '[RAG] Error dispatching Nomad doc embed job:',
            fileError
          )
        }
      }

      // Update KV store to mark docs as discovered so we don't redo this unnecessarily
      await KVStore.setValue('rag.docsEmbedded', true)

      return { success: true, message: `Nomad docs discovery completed. Dispatched ${filesToEmbed.length} embedding jobs.` }
    } catch {
      logger.error('Error discovering Nomad docs')
      return { success: false, message: 'Error discovering Nomad docs.' }
    }
  }

  /**
   * Scans the knowledge base storage directories and syncs with Qdrant.
   * Identifies files that exist in storage but haven't been embedded yet,
   * and dispatches EmbedFileJob for each missing file.
   *
   * @returns Object containing success status, message, and counts of scanned/queued files
   */
  public async scanAndSyncStorage(): Promise<{
    success: boolean
    message: string
    filesScanned?: number
    filesQueued?: number
  }> {
    try {
      logger.info('[RAG] Starting knowledge base sync scan')

      const KB_UPLOADS_PATH = join(process.cwd(), RagService.UPLOADS_STORAGE_PATH)
      const ZIM_PATH = join(process.cwd(), ZIM_STORAGE_PATH)

      const filesInStorage: string[] = []
      // The roots actually listed on this pass. A missing root is skipped
      // below rather than fatal, and the orphan sweep must be able to tell
      // "walked and empty" from "not there" (see filterOrphanCandidates).
      const scannedRoots: string[] = []

      // Force resync of Nomad docs
      await this.discoverNomadDocs(true).catch(() => {
        logger.error('[RAG] Error during Nomad docs discovery in sync process')
      })

      // Scan kb_uploads directory
      try {
        const kbContents = await listDirectoryContentsRecursive(KB_UPLOADS_PATH)
        scannedRoots.push(KB_UPLOADS_PATH)
        kbContents.forEach((entry) => {
          if (entry.type === 'file') {
            filesInStorage.push(entry.key)
          }
        })
        logger.debug(`[RAG] Found ${kbContents.length} files in ${RagService.UPLOADS_STORAGE_PATH}`)
      } catch (error) {
        if (error.code === 'ENOENT') {
          logger.debug(`[RAG] ${RagService.UPLOADS_STORAGE_PATH} directory does not exist, skipping`)
        } else {
          throw error
        }
      }

      // Scan zim directory
      try {
        const zimContents = await listDirectoryContentsRecursive(ZIM_PATH)
        scannedRoots.push(ZIM_PATH)
        zimContents.forEach((entry) => {
          if (entry.type === 'file') {
            filesInStorage.push(entry.key)
          }
        })
        logger.debug(`[RAG] Found ${zimContents.length} files in ${ZIM_STORAGE_PATH}`)
      } catch (error) {
        if (error.code === 'ENOENT') {
          logger.debug(`[RAG] ${ZIM_STORAGE_PATH} directory does not exist, skipping`)
        } else {
          throw error
        }
      }

      logger.info(`[RAG] Found ${filesInStorage.length} total files in storage directories`)

      // Get all stored sources from Qdrant
      await this._ensureCollection(
        RagService.CONTENT_COLLECTION_NAME,
        RagService.EMBEDDING_DIMENSION
      )

      // One facet call instead of scrolling every point (see facetDistinctSources).
      const sourcesInQdrant = await this.facetDistinctSources()

      logger.info(`[RAG] Found ${sourcesInQdrant.size} unique sources in Qdrant`)

      // Per-file ingest state machine (RFC #883). The state row is the
      // authoritative answer; Qdrant chunk presence corroborates. Replaces the
      // old binary `!sourcesInQdrant.has(filePath)` check, which couldn't tell
      // a fully-indexed file from a stalled mid-batch ingestion and couldn't
      // honor a "browse only" choice.
      const stateRows = await KbIngestState.query().select('file_path', 'state')
      const stateByPath = new Map(stateRows.map((row) => [row.file_path, row]))

      // Non-embeddable files (e.g. Kiwix's generated kiwix-library.xml under
      // /storage/zim) would otherwise be dispatched to EmbedFileJob, fail with
      // "Unsupported file type", and retry on every sync, flooding the logs.
      const embeddableFiles = filesInStorage.filter(
        (filePath) => determineFileType(filePath) !== 'unknown'
      )

      // Reverse sweep (caweis#50). Everything above asks "is this file on disk
      // embedded?"; nothing asked "does this embedded source still have a file?".
      // ZimService.delete removes a file, its Kiwix entry and its DB row without
      // touching Qdrant, so a deleted ZIM stayed answerable in chat, and a
      // replaced file left its old points beside the new ones.
      //
      // Candidates are narrowed to roots this scan actually walked. A
      // present-but-empty ZIM directory can still mean its drive failed to
      // mount, so the decision also checks each root independently.
      //
      // Measured against filesInStorage rather than embeddableFiles on purpose.
      // The question is "does a file still exist on disk", not "would we choose
      // to embed it today" — if determineFileType ever stops recognising a type
      // it used to accept, the narrower set would call every already-embedded
      // file of that type an orphan and delete its vectors.
      const { orphans, withheld } = decideOrphans({
        sourcesInQdrant: [...sourcesInQdrant],
        filesOnDisk: filesInStorage,
        embeddableFiles,
        scannedRoots,
      })
      for (const entry of withheld) {
        logger.warn(
          `[RAG] Withheld purge of ${entry.count} indexed source(s) under ${entry.root} (${entry.reason}); check the storage mount`
        )
      }
      if (orphans.length > 0) {
        logger.info(`[RAG] Purging ${orphans.length} orphaned source(s) from the vector store`)
        const purged = await this.purgeOrphanedSources(orphans)
        logger.info(`[RAG] Purged ${purged}/${orphans.length} orphaned source(s)`)
      }

      const withheldNote = withheld
        .map((entry) => {
          const folder = relative(process.cwd(), entry.root)
          const reason =
            entry.reason === 'empty_root'
              ? 'that folder has no indexable files; check its mount'
              : 'the missing files would clear most of that folder; check its mount'
          return `; left ${entry.count} indexed source${entry.count === 1 ? '' : 's'} under ${folder} untouched because ${reason}`
        })
        .join('')

      // Global ingest policy. Unset is treated as 'Always' so existing installs
      // keep their behavior until the user opts into Manual from the KB panel.
      const policyRaw = await KVStore.getValue('rag.defaultIngestPolicy')
      const policy: IngestPolicy = policyRaw === 'Manual' ? 'Manual' : 'Always'

      const filesToEmbed: string[] = []
      let backfilled = 0
      let createdRows = 0
      let createdPending = 0
      let skipped = 0

      for (const filePath of embeddableFiles) {
        const stateRow = stateByPath.get(filePath) ?? null
        const action = decideScanAction(stateRow, sourcesInQdrant.has(filePath), policy)

        switch (action.kind) {
          case 'skip':
            skipped++
            break
          case 'backfill_indexed':
            // Pre-RFC install (or a fresh admin pointed at an existing Qdrant
            // volume): chunks already exist with no state row, so trust Qdrant
            // and record `indexed` without re-embedding. chunks_embedded stays 0
            // because we don't count points-per-source here.
            await KbIngestState.create({
              file_path: filePath,
              state: 'indexed',
              chunks_embedded: 0,
            })
            backfilled++
            break
          case 'create_pending':
            // Manual mode: record that we've seen the file but don't dispatch.
            // The KB panel surfaces a per-card "Index" affordance for these.
            await KbIngestState.create({
              file_path: filePath,
              state: 'pending_decision',
              chunks_embedded: 0,
            })
            createdPending++
            break
          case 'dispatch':
            if (action.createStateRow) {
              await KbIngestState.create({
                file_path: filePath,
                state: 'pending_decision',
                chunks_embedded: 0,
              })
              createdRows++
            }
            filesToEmbed.push(filePath)
            break
        }
      }

      logger.info(
        `[RAG] Scan results (policy=${policy}): ${filesToEmbed.length} to embed, ${backfilled} backfilled, ${createdRows} new pending, ${createdPending} waiting on user, ${skipped} skipped`
      )

      if (filesToEmbed.length === 0) {
        return {
          success: true,
          message: `Knowledge base is already in sync${withheldNote}`,
          filesScanned: filesInStorage.length,
          filesQueued: 0,
        }
      }

      // Import EmbedFileJob dynamically to avoid circular dependencies
      const { EmbedFileJob } = await import('#jobs/embed_file_job')

      // Dispatch jobs for files that need embedding
      let queuedCount = 0
      for (const filePath of filesToEmbed) {
        try {
          const fileName = filePath.split(/[/\\]/).pop() || filePath
          const stats = await getFileStatsIfExists(filePath)

          logger.info('[RAG] Dispatching embed job for stored file')
          const result = await EmbedFileJob.dispatch({
            filePath: filePath,
            fileName: fileName,
            fileSize: stats?.size,
          })
          // Only count jobs that actually entered the queue — skipped
          // in-flight dispatches (created:false) must not inflate the toast.
          if (result.created) {
            queuedCount++
            logger.debug('[RAG] Successfully dispatched stored-file embed job')
          } else {
            logger.debug('[RAG] Stored-file embed job already in-flight, not counted')
          }
        } catch (fileError) {
          logger.error('[RAG] Error dispatching stored-file embed job:', fileError)
        }
      }

      return {
        success: true,
        message: `Scanned ${filesInStorage.length} files, queued ${queuedCount} for embedding${withheldNote}`,
        filesScanned: filesInStorage.length,
        filesQueued: queuedCount,
      }
    } catch {
      logger.error('[RAG] Error scanning and syncing knowledge base')
      return {
        success: false,
        message: 'Error scanning and syncing knowledge base',
      }
    }
  }
}
